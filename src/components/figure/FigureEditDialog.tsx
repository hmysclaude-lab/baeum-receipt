import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Plus, Redo2, Trash2, Undo2, X } from 'lucide-react';
import { editFigure, editableFigureLabels, isFigureDecoration, FIGURE_ITEM_NAMES, FIGURE_TEXT_SYMBOLS, type FigureEditCommand } from '../../lib/figure/edit.ts';
import { figureSelectionHandles, nearestFigureSelection, selectionKey, selectionLocked, moveFigureSelection, alignFigureSelection, type FigureAlignment, type FigureSelection as Selection } from '../../lib/figure/selection.ts';
import type { FigureItem } from '../../lib/figure/spec.ts';
import { gateFigure } from '../../lib/figure/gate.ts';
import { sceneSvg, svgDataUrl } from '../../lib/figure/render.ts';
import { cutNestedFills } from '../../lib/figure/baeumScene.ts';
import { figureRaster } from '../../lib/figure/raster.ts';
import { applyFigurePresentation, emptyFigurePresentation, readFigurePresentation, rebindFigurePresentation, type FigurePresentation } from '../../lib/figure/presentation.ts';
import './FigureEditDialog.css';
import { FigureValuesPanel } from './FigureValuesPanel.tsx';
import { setFigureValues, type FigureValueChanges } from '../../lib/figure/values.ts';

/**
 * Ported from ATIMATH (src/mini/editor/FigureEditDialog.tsx, 2026-12-10) so teachers edit figures the same way in
 * both apps: label text and position, added labels, decorations (length, equal-length ticks, angle, right
 * angle, parallel, dashed segment), undo/redo. Every change of the figure itself goes through the gate.
 * `url` is a PNG of the result (kept from ATIMATH; 배움잇다 draws from `figure` + `presentation`).
 */
export type EditedFigure = { figure?: unknown; presentation: FigurePresentation; url: string };

type Snapshot = { figure: unknown; presentation: FigurePresentation };
type Gesture = { pointerId: number; start: { x: number; y: number }; before: FigurePresentation; selected: Selection[] };
const same = (a: FigurePresentation, b: FigurePresentation) => JSON.stringify(a) === JSON.stringify(b);
const DECORATIONS = ['length', 'ticks', 'angle', 'right-angle', 'parallel', 'segment'] as const;
type Decoration = typeof DECORATIONS[number];
const round = (value: number) => String(Math.round(value * 10) / 10);
const objectParticle = (text: string) => (text.charCodeAt(text.length - 1) - 0xac00) % 28 ? '을' : '를';

/** One local history for checked source edits and display edits; Apply is one author transaction. */
export function FigureEditDialog({ figure, presentation, name, dependencyNotice, onApply, onClose }: {
  figure: unknown; presentation?: unknown; name: string; dependencyNotice?: string;
  onApply: (result: EditedFigure) => void; onClose: () => void;
}) {
  const original = useMemo(() => gateFigure(figure), [figure]);
  const [source, setSource] = useState(figure), sourceRef = useRef(figure);
  const checked = useMemo(() => gateFigure(source), [source]);
  const scene = checked.ok ? checked.scene : null;
  const initial = useMemo(() => original.ok ? readFigurePresentation(presentation, figure, original.scene) : emptyFigurePresentation(figure), [figure, presentation, original]);
  const sourceLabels = useMemo(() => checked.ok ? editableFigureLabels(checked.spec) : [], [checked]);
  const [decoration, setDecoration] = useState<Decoration>('length');
  const [refs, setRefs] = useState(['', '', '']), [markText, setMarkText] = useState('x'), [count, setCount] = useState(1);
  const [picking, setPicking] = useState(false), [pickIndex, setPickIndex] = useState(0);
  const pointCount = decoration === 'angle' || decoration === 'right-angle' ? 3 : 2;
  const [draft, setDraft] = useState(initial), draftRef = useRef(initial);
  const [selection, setSelection] = useState<Selection[]>([]), selectionRef = useRef<Selection[]>([]);
  const selected = selection[selection.length - 1] ?? null;
  const selectMany = (items: Selection[]) => { selectionRef.current = items; setSelection(items); };
  const setSelected = (item: Selection | null) => selectMany(item ? [item] : []);
  const toggleSelected = (item: Selection, before = selectionRef.current) => selectMany(before.some(value => selectionKey(value) === selectionKey(item))
    ? before.filter(value => selectionKey(value) !== selectionKey(item)) : [...before, item]);
  const [busy, setBusy] = useState(false), busyRef = useRef(false);
  const [error, setError] = useState(''), [status, setStatus] = useState('');
  const [space, setSpace] = useState({ width: 600, height: 460 });
  const [fields, setFields] = useState({ x: '', y: '', size: '', text: '' });
  const textInput = useRef<HTMLInputElement>(null), caret = useRef({ start: 0, end: 0 });
  const markInput = useRef<HTMLInputElement>(null), markCaret = useRef({ start: 0, end: 0 });
  const dialog = useRef<HTMLDialogElement>(null), area = useRef<HTMLDivElement>(null), stage = useRef<HTMLDivElement>(null);
  const alive = useRef(false), generation = useRef(0), gesture = useRef<Gesture | null>(null);
  const past = useRef<Snapshot[]>([]), future = useRef<Snapshot[]>([]);
  const display = useMemo(() => scene ? applyFigurePresentation(scene, draft) : null, [scene, draft]);
  // Same picture as the item card: a filled shape inside another filled shape is drawn as a hole (baeumScene.ts).
  const preview = useMemo(() => display ? svgDataUrl(sceneSvg(cutNestedFills(display))) : '', [display]);
  const handles = useMemo(() => scene ? figureSelectionHandles(scene, draft) : [], [scene, draft]);
  const tabStop = handles.find(item => selected && selectionKey(item.selection) === selectionKey(selected))?.selection ?? handles[0]?.selection;
  const label = selected?.kind === 'label' ? scene?.labels.find(item => item.id === selected.id) : undefined;
  const sourceLabel = selected?.kind === 'label' ? sourceLabels.find(item => item.id === selected.id) : undefined;
  const annotation = selected?.kind === 'annotation' ? draft.annotations.find(item => item.id === selected.id) : undefined;
  const renderedSize = annotation ? display?.labels.find(item => item.id === `annotation:${annotation.id}`)?.size : undefined;
  const sizeNotice = annotation && renderedSize !== undefined && renderedSize < annotation.size - .01
    ? `그림 안에 맞추어 줄였습니다. 요청 크기 ${round(annotation.size)}, 표시 크기 ${round(renderedSize)}.` : '';
  const locked = selected?.kind === 'label' ? draft.lockedLabels.includes(selected.id) : annotation?.locked;
  const isLocked = selectionLocked;
  const movable = selection.filter(item => !isLocked(draft, item) && handles.some(handle => selectionKey(handle.selection) === selectionKey(item)));
  const positionTarget = movable[movable.length - 1] ?? selected;
  const positionLabel = positionTarget?.kind === 'label' ? scene?.labels.find(item => item.id === positionTarget.id) : undefined;
  const positionAnnotation = positionTarget?.kind === 'annotation' ? draft.annotations.find(item => item.id === positionTarget.id) : undefined;
  const positionX = positionLabel ? draft.labelOffsets[positionLabel.id]?.dx ?? 0 : positionAnnotation?.x;
  const positionY = positionLabel ? draft.labelOffsets[positionLabel.id]?.dy ?? 0 : positionAnnotation?.y;
  const selectedBox = selected ? handles.find(item => selectionKey(item.selection) === selectionKey(selected))?.box : undefined;
  const scale = scene ? Math.min(Math.max(1, space.width - 32) / scene.width, Math.max(1, space.height - 32) / scene.height) : 1;
  const updateSource = (next: unknown) => { sourceRef.current = next; setSource(next); };
  const update = (next: FigurePresentation) => { draftRef.current = next; setDraft(next); };
  const normalise = (next: FigurePresentation) => scene ? readFigurePresentation(next, source, scene) : next;
  const remember = (before: FigurePresentation) => { past.current.push({ figure: sourceRef.current, presentation: before }); if (past.current.length > 40) past.current.shift(); future.current = []; };
  const commit = (proposal: FigurePresentation) => {
    const next = normalise(proposal), before = draftRef.current;
    if (same(before, next)) { update(next); return; }
    remember(before); update(next); setError(''); setStatus('');
  };
  const undo = (redo = false) => {
    if (busyRef.current || gesture.current) return;
    const from = redo ? future.current : past.current, to = redo ? past.current : future.current, next = from.pop();
    if (!next) return;
    to.push({ figure: sourceRef.current, presentation: draftRef.current }); updateSource(next.figure); update(next.presentation); setError(''); setStatus(redo ? '편집을 다시 실행했습니다.' : '편집을 되돌렸습니다.');
  };
  useEffect(() => {
    alive.current = true;
    if (!dialog.current?.open) dialog.current?.showModal();
    return () => { alive.current = false; generation.current += 1; };
  }, []);
  useEffect(() => {
    generation.current += 1; gesture.current = null; busyRef.current = false; setBusy(false);
    past.current = []; future.current = []; updateSource(figure); update(initial); setSelected(null); setError('');
  }, [initial]);
  useEffect(() => {
    const element = area.current; if (!element) return;
    const measure = () => setSpace({ width: element.clientWidth, height: element.clientHeight });
    const observer = new ResizeObserver(measure); observer.observe(element); measure();
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const positionFields = { x: positionX === undefined ? '' : round(positionX), y: positionY === undefined ? '' : round(positionY) };
    if (label) {
      setFields({ ...positionFields, size: round(label.size), text: sourceLabel?.text ?? label.runs.map(run => run.text).join('') });
    } else if (sourceLabel) setFields({ ...positionFields, size: '', text: sourceLabel.text });
    else if (annotation) setFields({ ...positionFields, size: round(annotation.size), text: annotation.text });
    else { setFields({ x: '', y: '', size: '', text: '' }); if (selected) setSelected(null); }
  }, [label, sourceLabel, annotation, draft, selected, positionX, positionY]);
  const position = (before: FigurePresentation, items: Selection[], dx: number, dy: number) => scene ? normalise(moveFigureSelection(scene, before, items, dx, dy)) : before;
  const point = (event: PointerEvent<HTMLButtonElement>) => {
    const rect = stage.current!.getBoundingClientRect(), box = scene!.viewBox;
    return { x: box.x + (event.clientX - rect.left) * box.w / rect.width, y: box.y + (event.clientY - rect.top) * box.h / rect.height };
  };
  const down = (event: PointerEvent<HTMLButtonElement>, item: Selection) => {
    if (!scene || busyRef.current || gesture.current || event.button !== 0) return;
    event.preventDefault(); event.stopPropagation();
    const before = selectionRef.current;
    const candidates = Array.from(stage.current!.querySelectorAll<HTMLButtonElement>('.mini-figure-edit-hit')).filter(button => !button.disabled).map(button => {
      const rect = button.getBoundingClientRect();
      const selection: Selection = button.dataset.figureAnnotation ? { kind: 'annotation', id: button.dataset.figureAnnotation } : { kind: 'label', id: button.dataset.figureLabel! };
      return { button, selection, box: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } };
    });
    item = nearestFigureSelection(candidates, { x: event.clientX, y: event.clientY }) ?? item;
    candidates.find(candidate => selectionKey(candidate.selection) === selectionKey(item))?.button.focus();
    if (event.shiftKey) { toggleSelected(item, before); return; }
    const group = before.some(value => selectionKey(value) === selectionKey(item)) ? before : [item];
    selectMany(group);
    const movable = group.filter(value => !isLocked(draftRef.current, value));
    if (!movable.length) return;
    gesture.current = { pointerId: event.pointerId, start: point(event), before: draftRef.current, selected: movable };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent<HTMLButtonElement>) => {
    const current = gesture.current; if (!current || current.pointerId !== event.pointerId) return;
    event.preventDefault(); const at = point(event);
    update(position(current.before, current.selected, at.x - current.start.x, at.y - current.start.y));
  };
  const end = (event: PointerEvent<HTMLButtonElement>, cancel = false) => {
    const current = gesture.current; if (!current || current.pointerId !== event.pointerId) return;
    gesture.current = null;
    if (cancel) update(current.before);
    else if (!same(current.before, draftRef.current)) { remember(current.before); setDraft({ ...draftRef.current }); setError(''); }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const nudge = (dx: number, dy: number, item = selected) => {
    if (item && !busyRef.current && !gesture.current) commit(position(draftRef.current, selectionRef.current.some(value => selectionKey(value) === selectionKey(item)) ? selectionRef.current : [item], dx, dy));
  };
  const keys = (event: KeyboardEvent<HTMLButtonElement>, item: Selection) => {
    if (event.shiftKey && (event.key === ' ' || event.key === 'Enter')) { event.preventDefault(); toggleSelected(item); return; }
    const steps: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const delta = steps[event.key]; if (!delta) return;
    event.preventDefault(); event.stopPropagation(); nudge(delta[0] * (event.shiftKey ? 10 : 1), delta[1] * (event.shiftKey ? 10 : 1), item);
  };
  const add = () => {
    if (!scene || busyRef.current || draftRef.current.annotations.length >= 24) return;
    const id = crypto.randomUUID(), box = scene.viewBox;
    commit({ ...draftRef.current, annotations: [...draftRef.current.annotations, { id, text: '설명', x: box.x + box.w / 2, y: box.y + box.h / 2, size: 16, notation: 'math', bold: false, color: 'ink', background: false, locked: false }] });
    setSelected({ kind: 'annotation', id }); setStatus('설명 글자를 추가했습니다. 오른쪽 입력칸에서 글자를 바꿀 수 있습니다.');
  };
  const saveField = (key: keyof typeof fields) => {
    if (!selected || busyRef.current) return;
    const before = draftRef.current;
    if (key === 'x' || key === 'y') {
      const current = key === 'x' ? positionX : positionY, value = Number(fields[key]);
      if (!movable.length || current === undefined) return;
      if (!fields[key].trim() || !Number.isFinite(value)) { setFields(previous => ({ ...previous, [key]: round(current) })); return; }
      nudge(key === 'x' ? value - current : 0, key === 'y' ? value - current : 0);
      return;
    }
    if (selected.kind === 'annotation') {
      const current = before.annotations.find(item => item.id === selected.id); if (!current) return;
      if (key === 'text') {
        if (!fields.text.trim()) { setFields(value => ({ ...value, text: current.text })); return; }
        commit({ ...before, annotations: before.annotations.map(item => item.id === selected.id ? { ...item, text: fields.text } : item) });
      } else {
        const value = Number(fields[key]);
        if (!fields[key].trim() || !Number.isFinite(value)) { setFields(previous => ({ ...previous, [key]: round(current[key]) })); return; }
        commit({ ...before, annotations: before.annotations.map(item => item.id === selected.id ? { ...item, [key]: value } : item) });
      }
    } else if (key === 'text' && sourceLabel) {
      if (!editSource({ type: 'label', id: sourceLabel.id, text: fields.text })) setFields(previous => ({ ...previous, text: sourceLabel.text }));
    }
  };
  // 배움잇다: 「수치 바꾸기」 — numbers and labels together, checked as one figure (FigureValuesPanel).
  const [valuesOpen, setValuesOpen] = useState(false);
  const applyValues = (changes: FigureValueChanges) => {
    if (busyRef.current || gesture.current || !scene) return false;
    const result = setFigureValues(sourceRef.current, changes);
    if (!result.ok) { setError(result.errors.join('\n')); setStatus('그림 검사를 통과하지 못했습니다.'); return false; }
    const next = rebindFigurePresentation(draftRef.current, result.spec, result.scene, result.labelMap);
    remember(draftRef.current); updateSource(result.spec); update(next); setError(''); setStatus('바꾼 수치로 그림 검사를 통과했습니다.');
    return true;
  };
  const editSource = (command: FigureEditCommand) => {
    if (busyRef.current || gesture.current || !scene) return false;
    const result = editFigure(sourceRef.current, command);
    if (!result.ok) { setError(result.errors.join('\n')); setStatus('그림 검사를 통과하지 못했습니다.'); return false; }
    const next = rebindFigurePresentation(draftRef.current, result.spec, result.scene, result.labelMap);
    if (JSON.stringify(result.spec) === JSON.stringify(sourceRef.current) && same(next, draftRef.current)) return true;
    remember(draftRef.current); updateSource(result.spec); update(next); setError(''); setStatus('그림 검사를 통과했습니다.');
    selectMany(selectionRef.current.flatMap(item => item.kind === 'annotation' ? [item] : result.labelMap[item.id] ? [{ ...item, id: result.labelMap[item.id] }] : []));
    return true;
  };
  const addDecoration = () => {
    if (editSource({ type: 'add', item: { type: decoration, refs: refs.slice(0, pointCount),
      text: decoration === 'length' || decoration === 'angle' ? markText : '',
      values: ['ticks', 'angle', 'parallel'].includes(decoration) ? [count] : [], style: decoration === 'segment' ? 'dashed' : 'solid' } })) {
      const name = FIGURE_ITEM_NAMES[decoration];
      setPicking(false); setStatus(`${name}${objectParticle(name)} 추가했습니다.`);
    }
  };
  const pickPoint = (name: string) => {
    setRefs(values => values.map((value, i) => i === pickIndex ? name : value));
    if (pickIndex + 1 >= pointCount) { setPicking(false); setPickIndex(0); setStatus('점을 골랐습니다. 꾸미기 추가를 누르면 검사합니다.'); }
    else { setPickIndex(pickIndex + 1); setStatus(`${pickIndex + 2}번째 점을 고르세요.`); }
  };
  const styleAnnotation = (change: Partial<FigurePresentation['annotations'][number]>) => {
    if (!annotation || busyRef.current) return;
    commit({ ...draftRef.current, annotations: draftRef.current.annotations.map(item => item.id === annotation.id ? { ...item, ...change } : item) });
  };
  const insertSymbol = (symbol: string, decorationText = false) => {
    if (busyRef.current || (!decorationText && !annotation && !sourceLabel)) return;
    const cursor = decorationText ? markCaret : caret, input = decorationText ? markInput : textInput;
    const { start, end } = cursor.current, current = decorationText ? markText : fields.text;
    const text = (current.slice(0, start) + symbol + current.slice(end)).slice(0, !decorationText && annotation ? 120 : 24);
    if (decorationText) setMarkText(text);
    else {
      if (annotation) styleAnnotation({ text });
      else if (sourceLabel && !editSource({ type: 'label', id: sourceLabel.id, text })) return;
      setFields(value => ({ ...value, text }));
    }
    const at = Math.min(start + symbol.length, text.length);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(at, at); cursor.current = { start: at, end: at }; });
  };
  const symbolPalette = (decorationText = false) => <div className="mini-figure-edit-symbols" role="group" aria-label={decorationText ? '꾸미기 기호' : annotation ? '수식 기호' : '기존 라벨 기호'}>{FIGURE_TEXT_SYMBOLS.map(symbol =>
    <button key={symbol} type="button" aria-label={`${decorationText ? '꾸미기 ' : ''}${symbol} 넣기`} disabled={busy} onPointerDown={event => event.preventDefault()} onClick={() => insertSymbol(symbol, decorationText)}>{symbol}</button>)}</div>;
  const toggleLock = () => {
    if (annotation) styleAnnotation({ locked: !annotation.locked });
    else if (selected?.kind === 'label') commit({ ...draftRef.current, lockedLabels: locked ? draftRef.current.lockedLabels.filter(id => id !== selected.id) : [...draftRef.current.lockedLabels, selected.id] });
  };
  const resetLabel = () => {
    if (!label || locked) return;
    const { [label.id]: _removed, ...offsets } = draftRef.current.labelOffsets;
    commit({ ...draftRef.current, labelOffsets: offsets });
  };
  const remove = () => {
    if (!annotation) return;
    commit({ ...draftRef.current, annotations: draftRef.current.annotations.filter(item => item.id !== annotation.id) }); setSelected(null); setStatus('추가한 글자를 삭제했습니다.');
  };
  const close = () => { if (!busyRef.current) onClose(); };
  const apply = async () => {
    if (!scene || gesture.current || busyRef.current) return;
    busyRef.current = true; setBusy(true); setError('');
    const version = ++generation.current, saved = normalise(draftRef.current);
    try {
      const url = await figureRaster(sourceRef.current, 2, saved);
      if (!alive.current || version !== generation.current) return;
      onApply({ figure: sourceRef.current, presentation: saved, url });
    } catch (cause) {
      if (alive.current && version === generation.current) setError(cause instanceof Error ? cause.message : '편집한 그림을 적용하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      if (alive.current && version === generation.current) { busyRef.current = false; setBusy(false); }
    }
  };
  return <dialog ref={dialog} className="mini-figure-edit-dialog" aria-labelledby="mini-figure-edit-title" aria-describedby="mini-figure-edit-help" aria-modal="true"
    onCancel={event => { event.preventDefault(); if (gesture.current) { update(gesture.current.before); gesture.current = null; } else close(); }}
    onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !(event.target as Element).closest('input,textarea,select')) { event.preventDefault(); event.stopPropagation(); undo(event.shiftKey); }
    }}>
    <header><div><h2 id="mini-figure-edit-title">그림 표시 편집</h2><p>{name || '수학 그림'} · 라벨과 꾸미기는 그림 검사 후 적용됩니다.</p></div><button type="button" aria-label="그림 표시 편집 닫기" disabled={busy} onClick={close}><X size={20}/></button></header>
    <div className="mini-figure-edit-toolbar" aria-label="그림 편집 도구">
      <button type="button" disabled={!scene || busy || draft.annotations.length >= 24} onClick={add}><Plus size={18}/>글자 추가</button>
      <button type="button" aria-pressed={valuesOpen} disabled={!scene || busy} onClick={() => setValuesOpen(open => !open)}>{valuesOpen ? '글자 편집으로' : '수치 바꾸기'}</button>
      <button type="button" aria-label="그림 편집 실행 취소" disabled={!past.current.length || busy} onClick={() => undo()}><Undo2 size={18}/></button>
      <button type="button" aria-label="그림 편집 다시 실행" disabled={!future.current.length || busy} onClick={() => undo(true)}><Redo2 size={18}/></button>
      <button type="button" disabled={!scene || busy || !Object.keys(draft.labelOffsets).length} onClick={() => commit({ ...draftRef.current, labelOffsets: Object.fromEntries(Object.entries(draftRef.current.labelOffsets).filter(([id]) => draftRef.current.lockedLabels.includes(id))) })}>라벨 위치 초기화</button>
      <button type="button" disabled={!scene || busy || (same(draft, emptyFigurePresentation(figure)) && source === figure)} onClick={() => { remember(draftRef.current); updateSource(figure); update(emptyFigurePresentation(figure)); setSelected(null); }}>모두 초기화</button>
    </div>
    <p className="mini-figure-edit-help" id="mini-figure-edit-help">추가한 글자의 수는 그림 검사 대상이 아닙니다. 수식 표기는 x^2, a_1, √2처럼 입력하세요.<br/>수식 표기에서는 -가 −로, '가 ′로 바뀝니다. 그대로 쓰려면 평문을 고르세요.</p>
    <div className="mini-figure-edit-body">
      <div className="mini-figure-edit-area" ref={area}>
        {scene && display ? <div ref={stage} className="mini-figure-edit-stage" data-figure-editor-stage style={{ width: scene.width * scale, height: scene.height * scale }}>
          <img src={preview} alt={`${name || '수학 그림'} 편집 미리보기`} draggable={false}/>
          {picking && Object.entries(scene.points).map(([name, at]) => <button type="button" key={name} className="mini-figure-edit-point" data-figure-point={name} aria-label={`점 ${name} 선택`} disabled={busy}
            style={{ left: `${(at.x - scene.viewBox.x) / scene.viewBox.w * 100}%`, top: `${(at.y - scene.viewBox.y) / scene.viewBox.h * 100}%` }} onClick={() => pickPoint(name)}>{name}</button>)}
          {handles.map(item => {
            const selection = item.selection, own = selection.kind === 'annotation';
            const active = selectionRef.current.some(value => selectionKey(value) === selectionKey(selection)), box = scene.viewBox;
            return <button key={selectionKey(selection)} type="button" className="mini-figure-edit-hit" data-figure-label={own ? undefined : selection.id} data-figure-annotation={own ? selection.id : undefined}
              aria-label={`${own ? '추가 글자' : '기존 라벨'} ${item.text} 위치 이동`} aria-pressed={Boolean(active)} disabled={busy || picking} tabIndex={tabStop && selectionKey(tabStop) === selectionKey(selection) ? 0 : -1}
              style={{ left: `${(item.box.x + item.box.w / 2 - box.x) / box.w * 100}%`, top: `${(item.box.y + item.box.h / 2 - box.y) / box.h * 100}%`, width: `${item.box.w / box.w * 100}%`, height: `${item.box.h / box.h * 100}%` }}
              onFocus={() => { if (!selectionRef.current.some(value => selectionKey(value) === selectionKey(selection))) setSelected(selection); }} onClick={event => { if (event.detail === 0 && !event.shiftKey) setSelected(selection); }} onKeyDown={event => keys(event, selection)}
              onPointerDown={event => down(event, selection)} onPointerMove={move} onPointerUp={event => end(event)} onPointerCancel={event => end(event, true)} onLostPointerCapture={event => end(event, true)}/>
          })}
        </div> : <p role="alert">{!checked.ok ? checked.errors[0] : '그림을 열 수 없습니다.'}</p>}
      </div>
      {valuesOpen && checked.ok ? <FigureValuesPanel spec={checked.spec} busy={busy} onApply={applyValues}/> :
      <aside className="mini-figure-edit-settings" aria-label="선택한 글자 설정">
        <label>편집할 글자<select aria-label="편집할 글자" disabled={!scene || busy} value={selected ? selectionKey(selected) : ''} onChange={event => {
          const value = event.target.value; setSelected(value ? { kind: value.startsWith('label:') ? 'label' : 'annotation', id: value.slice(value.indexOf(':') + 1) } : null);
        }}><option value="">그림에서 선택하세요</option>
          <optgroup label="기존 라벨">{sourceLabels.map(item => <option key={item.id} value={`label:${item.id}`}>{item.name}: {item.text || '(숨김)'}</option>)}{scene?.labels.filter(item => !sourceLabels.some(source => source.id === item.id)).map(item => <option key={item.id} value={`label:${item.id}`}>{item.runs.map(run => run.text).join('')} · 위치만</option>)}</optgroup>
          {!!draft.annotations.length && <optgroup label="추가한 설명 글자">{draft.annotations.map(item => <option key={item.id} value={`annotation:${item.id}`}>{item.text}</option>)}</optgroup>}
        </select></label>
        {selection.length > 1 && <div className="mini-figure-edit-align" role="group" aria-label="선택한 글자 정렬"><span>{selection.length}개 선택</span>{([['left', '왼쪽'], ['center', '가운데'], ['right', '오른쪽'], ['top', '위'], ['middle', '중간'], ['bottom', '아래']] as const).map(([value, name]) => <button type="button" key={value} disabled={busy} onClick={() => scene && commit(alignFigureSelection(scene, draftRef.current, selectionRef.current, value as FigureAlignment))}>{name} 맞춤</button>)}</div>}
        {selected ? <>
          <label>{annotation ? '설명 글자' : sourceLabel ? '기존 라벨' : '기존 라벨 · 내용 고정'}<input ref={textInput} onSelect={event => { caret.current = { start: event.currentTarget.selectionStart ?? 0, end: event.currentTarget.selectionEnd ?? 0 }; }} type="text" aria-label={annotation ? '추가 글자 내용' : '기존 라벨 내용'} value={fields.text} readOnly={!annotation && !sourceLabel} disabled={busy} maxLength={annotation ? 120 : 24}
            onChange={event => setFields(value => ({ ...value, text: event.target.value }))} onBlur={() => saveField('text')} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/></label>
          {sourceLabel && <button type="button" disabled={busy || !sourceLabel.text} onClick={() => editSource({ type: 'label', id: sourceLabel.id, text: '' })}>{sourceLabel.id.startsWith('length:') ? '길이 글자 삭제' : '라벨 숨기기'}</button>}
          {(annotation || sourceLabel) && symbolPalette()}
          {annotation && <>
            <label>표기<select aria-label="추가 글자 표기" value={annotation.notation} disabled={busy} onChange={event => styleAnnotation({ notation: event.target.value as 'math' | 'plain' })}><option value="math">수식 표기</option><option value="plain">평문</option></select></label>
            <label>색<select aria-label="추가 글자 색" value={annotation.color} disabled={busy} onChange={event => styleAnnotation({ color: event.target.value as typeof annotation.color })}><option value="ink">검정</option><option value="red">빨강</option><option value="blue">파랑</option><option value="green">초록</option></select></label>
            <label className="mini-figure-edit-check"><input type="checkbox" checked={annotation.bold} disabled={busy} onChange={() => styleAnnotation({ bold: !annotation.bold })}/>굵게</label>
            <label className="mini-figure-edit-check"><input type="checkbox" checked={annotation.background} disabled={busy} onChange={() => styleAnnotation({ background: !annotation.background })}/>글자 뒤 흰 바탕</label>
          </>}
          {label?.kind === 'length' && <label className="mini-figure-edit-check"><input type="checkbox" checked={draft.lengthArcs.includes(label.id)} disabled={busy} onChange={() => commit({ ...draftRef.current, lengthArcs: draftRef.current.lengthArcs.includes(label.id) ? draftRef.current.lengthArcs.filter(id => id !== label.id) : [...draftRef.current.lengthArcs, label.id] })}/>설명선으로 표시</label>}
          <label className="mini-figure-edit-check"><input type="checkbox" checked={Boolean(locked)} disabled={busy} onChange={toggleLock}/>위치 잠금</label>
          <div className="mini-figure-edit-numbers">{(['x', 'y'] as const).map(key => <label key={key}>{key.toUpperCase()}{positionLabel ? ' 이동량' : ' 위치'}<input type="number" aria-label={`${key.toUpperCase()} ${positionLabel ? '이동량' : '위치'}`} disabled={busy || !movable.length} step={1} value={fields[key]} onChange={event => setFields(value => ({ ...value, [key]: event.target.value }))} onBlur={() => saveField(key)} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/></label>)}</div>
          {selection.length > 1 && !!movable.length && <small>X·Y는 잠기지 않은 글자 중 마지막으로 고른 글자를 기준으로 함께 이동합니다.</small>}
          {annotation && <label>글자 크기<input type="number" aria-label="추가 글자 크기" aria-describedby={sizeNotice ? 'mini-figure-edit-size-note' : undefined} min={10} max={32} step={1} disabled={busy} value={fields.size} onChange={event => setFields(value => ({ ...value, size: event.target.value }))} onBlur={() => saveField('size')} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/></label>}
          {sizeNotice && <small id="mini-figure-edit-size-note">{sizeNotice}</small>}
          <div className="mini-figure-edit-arrows" aria-label="선택한 글자 이동">{([['왼쪽', -1, 0, ArrowLeft], ['위쪽', 0, -1, ArrowUp], ['아래쪽', 0, 1, ArrowDown], ['오른쪽', 1, 0, ArrowRight]] as const).map(([name, dx, dy, Icon]) => <button type="button" key={name} aria-label={`${name}으로 이동`} disabled={busy || !movable.length} onClick={() => nudge(dx, dy)}><Icon size={18}/></button>)}</div>
          {label && <button type="button" disabled={busy || locked || !draft.labelOffsets[label.id]} onClick={resetLabel}>이 라벨 위치 되돌리기</button>}
          {annotation && <button type="button" disabled={busy} onClick={remove}><Trash2 size={16}/>추가 글자 삭제</button>}
          <small>Shift+누르기(키보드: Shift+Enter)로 여러 글자를 고릅니다. 선택한 글자를 함께 끌거나 방향키로 이동합니다. Shift+방향키는 10칸씩 이동합니다. X는 오른쪽, Y는 아래쪽이 양수입니다.</small>
        </> : <p>그림의 글자를 누르거나 위 목록에서 선택하세요. 작은 라벨도 목록에서 고를 수 있습니다.</p>}
        <fieldset className="mini-figure-edit-decorations" disabled={busy || !scene}><legend>꾸미기</legend>
          <label>도구<select aria-label="꾸미기 종류" value={decoration} onChange={event => { setDecoration(event.target.value as Decoration); setPicking(false); setPickIndex(0); }}>{DECORATIONS.map(value => <option key={value} value={value}>{FIGURE_ITEM_NAMES[value]}</option>)}</select></label>
          {Array.from({ length: pointCount }, (_, i) => <label key={i}>{pointCount === 3 ? ['변 위의 점', '꼭짓점', '변 위의 점'][i] : `${i + 1}번째 점`}<select aria-label={`꾸미기 점 ${i + 1}`} value={refs[i]} onChange={event => setRefs(values => values.map((value, index) => index === i ? event.target.value : value))}><option value="">점 선택</option>{checked.ok && checked.spec.points.map(point => <option key={point.name}>{point.name}</option>)}</select></label>)}
          <button type="button" aria-pressed={picking} onClick={() => { setPicking(!picking); setPickIndex(0); setRefs(['', '', '']); }}>{picking ? '그림에서 점 고르기 취소' : '그림에서 점 고르기'}</button>
          {picking && <small>{pickIndex + 1}번째 점{pointCount === 3 && pickIndex === 1 ? '(꼭짓점)' : ''}을 그림에서 누르세요.</small>}
          {(decoration === 'length' || decoration === 'angle') && <><label>글자<input ref={markInput} aria-label="꾸미기 글자" value={markText} maxLength={24} onSelect={event => { markCaret.current = { start: event.currentTarget.selectionStart ?? 0, end: event.currentTarget.selectionEnd ?? 0 }; }} onChange={event => setMarkText(event.target.value)}/></label>{symbolPalette(true)}</>}
          {['ticks', 'parallel', 'angle'].includes(decoration) && <label>표시 개수<select aria-label="꾸미기 표시 개수" value={count} onChange={event => setCount(Number(event.target.value))}>{[1, 2, 3].map(n => <option key={n}>{n}</option>)}</select></label>}
          <button type="button" disabled={busy || refs.slice(0, pointCount).some(ref => !ref)} onClick={addDecoration}>꾸미기 추가</button>
          <ul aria-label="현재 꾸미기 요소">{checked.ok && checked.spec.items.map((item: FigureItem, index) => isFigureDecoration(item) && <li key={`${item.type}:${index}`}><span>{FIGURE_ITEM_NAMES[item.type as keyof typeof FIGURE_ITEM_NAMES]} {item.refs.join('·')} {item.text}</span><button type="button" aria-label={`${FIGURE_ITEM_NAMES[item.type as keyof typeof FIGURE_ITEM_NAMES]} ${item.refs.join('·')} 삭제`} onClick={() => editSource({ type: 'remove', index })}><Trash2 size={16}/></button></li>)}</ul>
        </fieldset>
        <p className="mini-figure-edit-note">글자가 겹치거나 도형을 가리지 않는지 확인하세요. 적용 전까지 변경은 이 창에만 보관됩니다.</p>
      </aside>}
    </div>
    {dependencyNotice && <p className="mini-figure-edit-warning">{dependencyNotice}</p>}
    {error && <p role="alert" className="mini-figure-edit-error">{error}</p>}
    <p className="mini-figure-edit-status" role="status" aria-live="polite">{[status, sizeNotice].filter(Boolean).join(' ')}</p>
    <footer><output>{scene ? `추가 글자 ${draft.annotations.length}/24${selectedBox ? ' · 글자 선택됨' : ''}` : '그림 확인 필요'}</output><button type="button" disabled={busy} onClick={close}>취소</button><button type="button" className="mini-primary" disabled={!scene || busy} onClick={() => void apply()}>{busy ? '편집본 만드는 중…' : '편집본 적용'}</button></footer>
  </dialog>;
}
