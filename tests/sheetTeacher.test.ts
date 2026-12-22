/**
 * The sheet on the teacher's screens (SHEET-CONTRACT 4.5, 5.2, 5.3, 5.6, 7.1): the R practice pad, the live view
 * and the replay draw the same printed item as the student, a pad with ink from before stays blank paper, and
 * 「학생 답」 names the chosen choice by its mark and text. Rendered with renderToStaticMarkup (no browser): the real
 * pad renders, and its props are remembered so a test can write on it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PRACTICE_SHEET_TEXT, practiceSheetHeading, ReflectPanel } from '../src/components/hsteps/ReflectPanel.tsx';
import { ReplayPlayer } from '../src/components/live/ReplayPlayer.tsx';
import {
  studentAnswerText,
  TEACHER_SHEET_TEXT,
  TeacherLiveItem,
  teacherSheetExportName,
  type TeacherLiveItemProps,
} from '../src/components/live/TeacherLiveView.tsx';
import { MARKS_ONLY_HELP } from '../src/components/exam/ExamItem.tsx';
import { emptyItemState, type LiveItemKey, type LiveItemState, type LiveLogEntry, type LiveRoomState, type LiveStroke } from '../src/lib/live/protocol.ts';
import type { LiveSolutionApi } from '../src/lib/live/useLiveSolution.ts';
import type { LiveWorkspace } from '../src/lib/liveApi.ts';
import { sheetItemFromVariant, sheetItemHash } from '../src/lib/sheet/item.ts';
import { SHEET_VERSION, type SheetItem, type SheetLayout, type SheetNote } from '../src/lib/sheet/types.ts';
import { resolvePracticePaper, usePracticeSheet, type PracticePaper } from '../src/lib/sheet/usePadSheet.ts';
import {
  breakSheetLines,
  sanitizeSheetNote,
  sheetChoiceCols,
  sheetHeight,
  sheetRuns,
  sheetStartPages,
  sheetUnits,
  toSheetLine,
  type SheetUnit,
} from '../src/lib/sheet/v1.ts';
import { createBlankCase } from '../src/lib/offlineHsteps.ts';
import { emptyAttempt } from '../src/lib/variant.ts';
import type { CurriculumCoreData, ReconstructedItem, ReflectState, StudentCase, VariantAttemptState, VariantStroke } from '../src/types/domain.ts';

/** Every pad rendered (its props), and the Astryx buttons by label, so a test can write on a pad or press a button. */
const seen = vi.hoisted(() => ({
  pads: [] as Array<Record<string, unknown>>,
  buttons: new Map<string, Record<string, unknown>>(),
}));
vi.mock('../src/components/hsteps/VariantScratchpadCanvas.tsx', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const { createElement: h } = await import('react');
  const Real = real.VariantScratchpadCanvas as (props: Record<string, unknown>) => null;
  return { ...real, VariantScratchpadCanvas: (props: Record<string, unknown>) => (seen.pads.push(props), h(Real, props)) };
});
vi.mock('@astryxdesign/core/Button', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const { createElement: h } = await import('react');
  const Real = real.Button as (props: Record<string, unknown>) => null;
  return { ...real, Button: (props: Record<string, unknown>) => (seen.buttons.set(String(props.label), props), h(Real, props)) };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ─────────────────────────────────────────────────────────────────────────── fixtures ── */

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const CHOICE_WORDS = ['첫째보기', '둘째보기', '셋째보기', '넷째보기', '다섯째보기'];
const STEM = '사다리꼴의 넓이를 구하시오.';
const SECRETS = ['해설비밀', '전략비밀', '실수비밀', '단계비밀', '밑변을모아'];

/** A stand-in for the browser's measuring (as tests/sheet.test.ts): widths from the text, lines by breakSheetLines. */
function propose(item: SheetItem): SheetLayout {
  const widthOf = (unit: SheetUnit): number =>
    unit.kind === 'display' ? 310.25 : unit.kind === 'br' ? 0 : unit.parts.reduce((w, p) => w + ('math' in p ? 17.3 * p.math.length : 31.7 * p.text.length), 0);
  const lineWidth = (units: SheetUnit[]) => units.reduce((w, u) => w + widthOf(u), 0) + 11 * Math.max(0, units.length - 1);
  const oneLine = (text: string) => lineWidth(sheetUnits(text).filter((u) => u.kind !== 'br'));
  const cols = item.choices?.length ? sheetChoiceCols(Math.max(...item.choices.map((c) => oneLine(c.text)))) : undefined;
  const runs = sheetRuns(item, cols ?? 1).map((run) => {
    const units = sheetUnits(run.text);
    const starts = breakSheetLines(units, units.map(widthOf), run.width);
    return starts.map((start, k) => {
      const drawn = units.slice(start, starts[k + 1] ?? units.length).filter((u) => u.kind !== 'br');
      return toSheetLine(start, lineWidth(drawn), 57.6, run.width);
    });
  });
  const rest = { runs, ...(cols ? { cols } : {}) };
  return { h: sheetHeight(item, rest), ...rest };
}

function noteOf(item: SheetItem): SheetNote {
  const note = sanitizeSheetNote({ v: SHEET_VERSION, hash: sheetItemHash(item), item, layout: propose(item) });
  if (!note) throw new Error('fixture is not a note');
  return note;
}

const pen = (id: string, y = 900): VariantStroke => ({ id, tool: 'pen', color: '#1d56b8', width: 3, points: [{ x: 100, y }, { x: 140, y: y + 20 }] });

/* ─────────────────────────────────────────────────────────────── the R practice pad ── */

const UNIT = { id: 'unit-m1-area', schoolLevel: 'middle', gradeCode: 'm1', gradeLabel: '중1', shortGrade: '중1', semester: '2', name: '평면도형', aliases: [], standardIds: [], prereqUnitIds: [], rootQuestion: '' };
const CORE = {
  version: 't', counts: { courses: 0, standards: 0, contentElements: 0, units: 1, standardLinks: 0, typesTotal: 0, verifiedLinksTotal: 0 },
  courses: [], standards: [], contentElements: [], units: [UNIT], standardLinks: [], bank: {},
} as unknown as CurriculumCoreData;

const variant = (over: Partial<ReconstructedItem> = {}): ReconstructedItem => ({
  id: 'item-1', title: '사다리꼴 넓이', conceptTag: '평면도형', difficulty: 'numbers', responseKind: 'multiple-choice', originalProblem: '원본 문제',
  prompt: STEM, choices: CHOICE_WORDS.map((text, i) => ({ id: String(i + 1), text })), points: 3,
  answer: { choiceId: '3', canonical: '셋째보기', acceptable: [] }, hint: '밑변을모아 보세요', explanation: '해설비밀',
  analysis: { strategy: '전략비밀', commonMistake: '실수비밀' }, solutionSteps: ['단계비밀'], ...over,
});

/** The item as the R pad prints it: heading by difficulty, number by place in the list. */
const practiceItem = (item: ReconstructedItem, number: number | string = 1) =>
  sheetItemFromVariant(item, { heading: practiceSheetHeading(item.difficulty), number })!;

/** The R screen as the server renders it (solve mode, practice pad open), with what its pads and buttons would do. */
function reflectScreen(items: ReconstructedItem[], selectedItemId = items[0]?.id ?? null) {
  const blank = createBlankCase(UNIT.id);
  const reflect: ReflectState = { ...blank.reflect, originalProblem: '원본 문제', items, selectedItemId };
  const state: { case: StudentCase } = { case: { ...blank, reflect } };
  seen.pads.length = 0;
  seen.buttons.clear();
  const noop = () => undefined;
  const html = renderToStaticMarkup(
    createElement(ReflectPanel, {
      core: CORE, studentCase: state.case, fallbackPhoto: null, onSelectUnit: noop, onOpenUnitPicker: noop,
      onUpdateCase: (updater) => { state.case = updater(state.case); },
      onIssueReceipt: () => false, onPersonalKeyRequired: noop, onToast: noop,
    }),
  );
  const pad = seen.pads[0] as (Record<string, unknown> & { onChange: (next: VariantStroke[]) => void; onAddPage?: () => void }) | undefined;
  const attempt = () => state.case.reflect.items.find((it) => it.id === selectedItemId)?.attempt as VariantAttemptState;
  const press = (label: string) => (seen.buttons.get(label) as { onClick: () => unknown }).onClick();
  return { html, pad, pads: [...seen.pads], attempt, press, state };
}

const withAttempt = (item: ReconstructedItem, attempt: Partial<VariantAttemptState>): ReconstructedItem => ({ ...item, attempt: { ...emptyAttempt(), ...attempt } });

describe('usePracticeSheet: what the R pad stores (4.5)', () => {
  const printed = noteOf(practiceItem(variant()));

  /** The hook as a screen calls it, rendered once. */
  function practiceOf(source: SheetItem | null, attempt: Pick<VariantAttemptState, 'strokes' | 'sheet' | 'pages'>): PracticePaper {
    let paper: PracticePaper | null = null;
    const Probe = () => {
      paper = usePracticeSheet(source, attempt);
      return null;
    };
    renderToStaticMarkup(createElement(Probe));
    return paper!;
  }

  it('freezes the draft with the first stroke, with the pages of a new paper, in one update', () => {
    const draft = resolvePracticePaper({ sourceHash: printed.hash, frozen: null, hasInk: false, pages: undefined, draft: printed });
    expect(draft.mode).toBe('sheet');
    expect(draft.sheet).toBe(printed);
    const start = sheetStartPages(printed.layout.h);
    expect(draft.pages).toBe(start);
    const s = pen('s1');
    expect(draft.commit([s])).toEqual({ strokes: [s], sheet: printed, pages: start });
    // Nothing written: no record yet.
    expect(draft.commit([])).toEqual({ strokes: [] });
  });

  it('drops the record when a printed pad is emptied, and keeps it while ink remains', () => {
    const s = pen('s1');
    const paper = practiceOf(practiceItem(variant()), { strokes: [s], sheet: printed, pages: 5 });
    expect(paper.mode).toBe('sheet');
    expect(paper.sheet?.hash).toBe(printed.hash);
    expect(paper.changed).toBe(false);
    expect(paper.pages).toBe(5);
    const emptied = paper.commit([]);
    expect(emptied).toEqual({ strokes: [], sheet: undefined, pages: undefined });
    expect('sheet' in emptied && 'pages' in emptied).toBe(true);
    expect(paper.commit([s, pen('s2')])).toEqual({ strokes: [s, pen('s2')] });
    expect(paper.addPage()).toEqual({ pages: 6 });
  });

  it('keeps ink written before on blank paper: no record, no pages, no 「종이 추가」', () => {
    const s = pen('old', 120);
    const paper = practiceOf(practiceItem(variant()), { strokes: [s] });
    expect(paper.mode).toBe('blank');
    expect(paper.sheet).toBeNull();
    expect(paper.pages).toBeUndefined();
    expect(paper.canWrite).toBe(true);
    expect(paper.commit([s, pen('more', 200)])).toEqual({ strokes: [s, pen('more', 200)] });
    expect(paper.addPage()).toEqual({});
  });
});

describe('the R card (ReflectPanel, 5.6)', () => {
  const item = variant();
  const printed = noteOf(practiceItem(item));

  it('with a printed paper shows the item once, on the paper, and never the hint or the solution', () => {
    const { html, pad } = reflectScreen([withAttempt(item, { strokes: [pen('s1')], sheet: printed, pages: 3 })]);
    expect(count(html, '사다리꼴의')).toBe(1);
    expect(html).not.toContain('variant-exam-item');
    expect(html).toContain('data-sheet="1"');
    expect(html).toContain('문제지: 숫자만 바꾸기 · 재구성 문항');
    for (const secret of SECRETS) expect(html).not.toContain(secret);
    expect((pad!.sheet as SheetNote).hash).toBe(printed.hash);
    expect(pad!.exportName).toBe('사다리꼴 넓이 풀이');
    expect(pad!.pages).toBe(Math.max(3, sheetStartPages(printed.layout.h)));
    expect(pad!.disabled).toBe(false);
    expect(typeof pad!.onAddPage).toBe('function');
  });

  it('puts the answer box under the paper with marks only: ①~⑤ named 「1번」…, the help line, no choice text', () => {
    const { html } = reflectScreen([withAttempt(item, { strokes: [pen('s1')], sheet: printed })]);
    for (const word of CHOICE_WORDS) expect(count(html, word)).toBe(1); // printed on the paper only
    for (const n of [1, 2, 3, 4, 5]) expect(html).toContain(`aria-label="${n}번"`);
    expect(html).toContain(MARKS_ONLY_HELP);
    expect(html).toContain('답 고르기');
    expect(html).not.toContain('객관식 보기');
    // Top to bottom: figure tools, the pad with the paper, the answer box, then hint and solution buttons.
    const at = (needle: string) => html.indexOf(needle);
    expect(at('variant-figure-tools')).toBeGreaterThan(-1);
    expect(at('variant-figure-tools')).toBeLessThan(at('atx-pad-canvas'));
    expect(at('atx-pad-canvas')).toBeLessThan(at('variant-solve-box'));
    expect(at('variant-solve-box')).toBeLessThan(at('교사용 정답·단계별 풀이 보기'));
    expect(at('필기 연습장 접기')).toBeGreaterThan(at('atx-pad-canvas'));
  });

  it('with ink from before and no record shows today’s card: item card, full choices, blank pad last', () => {
    const { html, pad } = reflectScreen([withAttempt(item, { strokes: [pen('old', 120)] })]);
    expect(html).toContain('variant-exam-item');
    expect(count(html, '사다리꼴의')).toBe(1); // in the item card
    expect(html).toContain('[3점]'); // 배점 kept on the card
    expect(html).toContain('객관식 보기');
    for (const word of CHOICE_WORDS) expect(count(html, word)).toBe(1); // on the full-text buttons
    expect(html).not.toContain('data-sheet=');
    expect(html).not.toContain(MARKS_ONLY_HELP);
    expect(html.indexOf('variant-solve-box')).toBeLessThan(html.indexOf('atx-pad-canvas'));
    expect(pad!.sheet).toBeUndefined();
    expect(pad!.pages).toBeUndefined();
    expect(pad!.onAddPage).toBeUndefined();
    expect(pad!.exportName).toBeUndefined();
    expect(pad!.disabled).toBeUndefined();
  });

  it('writing on blank paper with old ink stores only the strokes', () => {
    const screen = reflectScreen([withAttempt(item, { strokes: [pen('old', 120)] })]);
    screen.pad!.onChange([pen('old', 120), pen('new', 300)]);
    const after = screen.attempt();
    expect(after.strokes.map((s) => s.id)).toEqual(['old', 'new']);
    expect(after.sheet).toBeUndefined();
    expect('pages' in after).toBe(false);
  });

  it('while a new paper is laid out shows the item card and the waiting line where the pad will be', () => {
    const { html, pads } = reflectScreen([withAttempt(item, {})]);
    expect(html).toContain('variant-exam-item');
    expect(count(html, '사다리꼴의')).toBe(1);
    expect(html).toContain('[3점]');
    expect(html).toContain(PRACTICE_SHEET_TEXT.preparing);
    expect(html).toMatch(/role="status"[^>]*>문제지를 준비하고 있어요/);
    expect(pads).toHaveLength(0);
    expect(html.indexOf(PRACTICE_SHEET_TEXT.preparing)).toBeLessThan(html.indexOf('variant-solve-box'));
  });

  it('keeps the record while ink is written on the paper and drops it when the paper is emptied', () => {
    const screen = reflectScreen([withAttempt(item, { strokes: [pen('s1')], sheet: printed, pages: 3 })]);
    screen.pad!.onChange([pen('s1'), pen('s2')]);
    expect(screen.attempt().strokes.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(screen.attempt().sheet).toBe(printed);
    screen.pad!.onAddPage!();
    expect(screen.attempt().pages).toBe(Math.max(3, sheetStartPages(printed.layout.h)) + 1);
    screen.pad!.onChange([]);
    expect(screen.attempt().strokes).toEqual([]);
    expect(screen.attempt().sheet).toBeUndefined();
    expect(screen.attempt().pages).toBeUndefined();
  });

  it('after the item was edited keeps the old item on the paper and offers 「새 종이로 바꾸기」, which asks first', () => {
    const edited = variant({ prompt: '평행사변형의 둘레를 구하시오.' });
    const screen = reflectScreen([withAttempt(edited, { strokes: [pen('s1')], sheet: printed, pages: 4 })]);
    expect(screen.html).toContain(PRACTICE_SHEET_TEXT.changed);
    expect(count(screen.html, '사다리꼴의')).toBe(1); // the paper keeps what the ink was written on
    expect(screen.html).not.toContain('평행사변형의');
    const confirm = vi.fn(() => false);
    vi.stubGlobal('window', { confirm });
    screen.press(PRACTICE_SHEET_TEXT.renew);
    expect(confirm).toHaveBeenCalledWith(PRACTICE_SHEET_TEXT.renewConfirm);
    expect(screen.attempt().strokes).toHaveLength(1);
    confirm.mockReturnValue(true);
    screen.press(PRACTICE_SHEET_TEXT.renew);
    expect(screen.attempt().strokes).toEqual([]);
    expect(screen.attempt().sheet).toBeUndefined();
    expect(screen.attempt().pages).toBeUndefined();
  });

  it('does not take a move in the list for an edit: the paper keeps its number and no notice is shown', () => {
    const other = variant({ id: 'item-0', title: '다른 문항', prompt: '삼각형의 넓이는?' });
    const screen = reflectScreen([other, withAttempt(item, { strokes: [pen('s1')], sheet: printed })], item.id);
    expect(screen.html).not.toContain(PRACTICE_SHEET_TEXT.changed);
    expect((screen.pad!.sheet as SheetNote).item.number).toBe('1');
    // A new paper of the same item, drawn now, gets its place in the list.
    expect(practiceItem(item, 2).number).toBe('2');
  });

  it('prints 「<난이도 이름> · 재구성 문항」 as the heading', () => {
    expect(practiceSheetHeading('numbers')).toBe('숫자만 바꾸기 · 재구성 문항');
    expect(practiceSheetHeading('harder')).toBe('조금 어렵게 · 재구성 문항');
    expect(practiceSheetHeading('nonsense')).toBe('재구성 문항');
    expect(practiceSheetHeading(undefined)).toBe('재구성 문항');
  });

  it('keeps the short-answer field under a printed paper of an item without choices', () => {
    const short = variant({ responseKind: 'math-input', choices: [] });
    const paper = noteOf(practiceItem(short));
    expect(paper.item.choices).toBeUndefined();
    const { html, pad } = reflectScreen([withAttempt(short, { strokes: [pen('s1')], sheet: paper })]);
    expect(html).toContain('id="variant-short-answer"');
    expect(html).not.toContain(MARKS_ONLY_HELP);
    expect(html).not.toContain('variant-exam-item');
    expect(count(html, '사다리꼴의')).toBe(1);
    expect((pad!.sheet as SheetNote).hash).toBe(paper.hash);
  });

  it('a paper printed by a newer version: the refresh line, no pad, and the item card', () => {
    const newer = { ...printed, v: 3 };
    const { html, pads } = reflectScreen([withAttempt(item, { strokes: [pen('s1')], sheet: newer as SheetNote })]);
    expect(html).toContain(PRACTICE_SHEET_TEXT.reload);
    expect(html).toContain(PRACTICE_SHEET_TEXT.reloadButton);
    expect(pads).toHaveLength(0);
    expect(html).toContain('variant-exam-item');
  });
});

/* ──────────────────────────────────────────────────────────────── the teacher's inbox ── */

const RECEIPT_ITEM: SheetItem = { heading: '숫자만 바꾸기 · 재구성 문항', stem: STEM, choices: CHOICE_WORDS.map((text, i) => ({ id: String(i + 1), text })) };
const ROOM_SHEET = noteOf(RECEIPT_ITEM);

const studentStroke = (id: string, t0: number): LiveStroke => ({ ...pen(id, 700), author: 'student', t0, t1: t0 + 400 });

function itemState(patch: Partial<LiveItemState> = {}): LiveItemState {
  return { ...emptyItemState(), ...patch };
}

/** A teacher socket as useLiveSolution would expose it, for one room state. */
function fakeLive(state: LiveRoomState | null, patch: Partial<LiveSolutionApi> = {}): LiveSolutionApi {
  return {
    role: 'teacher',
    status: state ? 'live' : 'connecting',
    state,
    presence: { teachers: 1, students: 0 },
    cursors: [],
    lastError: null,
    strokesOf: (k) => state?.items[k]?.strokes ?? [],
    pagesOf: (k) => state?.items[k]?.pages ?? 1,
    itemOf: (k) => state?.items[k] ?? emptyItemState(),
    commitStrokes: vi.fn(),
    addPage: vi.fn(),
    isEditable: () => true,
    moveCursor: vi.fn(),
    hideCursor: vi.fn(),
    setAnswer: vi.fn(),
    submit: vi.fn(),
    isSubmitPending: () => false,
    setVerdict: vi.fn(),
    setReveal: vi.fn(),
    sheetOf: (k) => state?.sheets?.[k] ?? null,
    sheetStateOf: (k) => (!state ? 'unknown' : state.sheets?.[k] ? 'sheet' : state.sheetOpen?.includes(k) ? 'open' : 'blank'),
    proposeSheet: vi.fn(),
    sheetRefusalOf: () => null,
    ...patch,
  } as LiveSolutionApi;
}

function workspaceOf(state: LiveRoomState, patch: Partial<LiveWorkspace> = {}): LiveWorkspace {
  return {
    receiptId: 'r1', serialNo: 'R-7', studentLabel: '7번', unitLabel: '중1 평면도형', items: ['reconstructed'], state, log: [],
    sheetItems: { reconstructed: RECEIPT_ITEM }, ...patch,
  };
}

function teacherItem(props: Partial<TeacherLiveItemProps> & { live: LiveSolutionApi }) {
  seen.pads.length = 0;
  seen.buttons.clear();
  const html = renderToStaticMarkup(
    createElement(TeacherLiveItem, {
      itemKey: 'reconstructed', workspace: null, mode: 'live', nowTick: 0, studentLabel: '7번', sharedNoteLabel: null,
      wsLoading: false, onRefresh: () => undefined, onAtiClick: () => undefined, ...props,
    }),
  );
  return { html, pads: [...seen.pads] };
}

/** The 「학생 답」 field's text, as rendered. */
const answerField = (html: string) => /학생 답<\/span><div class="teacher-answer-val">(.*?)<\/div>/s.exec(html)?.[1] ?? '';

describe('the teacher live view (TeacherLiveView, 5.2)', () => {
  const sheetRoom = (patch: Partial<LiveItemState> = {}): LiveRoomState => ({
    items: { reconstructed: itemState({ strokes: [studentStroke('a', 1000)], pages: 3, answer: { choiceId: '3' }, ...patch }) },
    revealAnswers: false,
    sheets: { reconstructed: ROOM_SHEET },
  });

  it('draws the room’s sheet under the ink, writable, named for the export, with the item once', () => {
    const state = sheetRoom();
    const { html, pads } = teacherItem({ live: fakeLive(state), workspace: workspaceOf(state) });
    expect(html).toContain('data-live-item="reconstructed"');
    expect(html).toContain('data-sheet="1"');
    expect(count(html, '사다리꼴의')).toBe(1);
    expect(pads).toHaveLength(1);
    expect((pads[0].sheet as SheetNote).hash).toBe(ROOM_SHEET.hash);
    expect(pads[0].liveMode).toBe(true);
    expect(pads[0].disabled).toBe(false);
    expect(pads[0].exportName).toBe('7번 재구성 문항 풀이');
    expect((pads[0].strokes as LiveStroke[]).map((s) => s.id)).toEqual(['a']);
    expect(html).not.toContain(TEACHER_SHEET_TEXT.changed);
  });

  it('「학생 답」 shows the mark and the text of the chosen choice', () => {
    const state = sheetRoom({ answer: { choiceId: '3' } });
    const { html } = teacherItem({ live: fakeLive(state), workspace: workspaceOf(state) });
    expect(answerField(html)).toContain('③ 셋째보기');
    expect(answerField(html)).not.toContain('선택지 (3)');
  });

  it('names a choice from the paper first, then from the receipt’s item, else by its id as before', () => {
    const paper = [{ id: '1', text: '가' }, { id: '2', text: '$\\frac{1}{2}$' }];
    const receipt = [{ id: '1', text: '다른 가' }, { id: '2', text: '다른 나' }, { id: '7', text: '일곱' }];
    expect(studentAnswerText({ choiceId: '2' }, paper, receipt)).toBe('② $\\frac{1}{2}$');
    expect(studentAnswerText({ choiceId: '7' }, paper, receipt)).toBe('③ 일곱');
    expect(studentAnswerText({ choiceId: '9' }, paper, receipt)).toBe('선택지 (9)');
    expect(studentAnswerText({ choiceId: '2' }, undefined, null)).toBe('선택지 (2)');
    expect(studentAnswerText({ choiceId: '1', text: ' 12 ' }, paper)).toBe('① 가 · 12');
    expect(studentAnswerText({ text: '$x=3$' }, paper)).toBe('$x=3$');
    expect(studentAnswerText(null, paper)).toBe('');
    expect(teacherSheetExportName('', 'problem')).toBe('학생 핵심 문제 풀이');
  });

  it('keeps a blank note as today’s pad: no sheet, no export name, the answer by id when no choices are known', () => {
    const state: LiveRoomState = { items: { reconstructed: itemState({ strokes: [studentStroke('old', 10)], answer: { choiceId: '3' } }) }, revealAnswers: false };
    const { html, pads } = teacherItem({ live: fakeLive(state), workspace: workspaceOf(state, { sheetItems: undefined }) });
    expect(html).not.toContain('data-sheet=');
    expect(pads).toHaveLength(1);
    expect(pads[0].sheet).toBeUndefined();
    expect(pads[0].exportName).toBeUndefined();
    expect(pads[0].disabled).toBe(false);
    expect(html).toContain('교사 기본 펜은 빨간색입니다.');
    expect(answerField(html)).toContain('선택지 (3)');
    expect(count(html, '사다리꼴의')).toBe(0); // no item, as today
  });

  it('shows a paper-coloured placeholder before anything is known, and no pad', () => {
    const { html, pads } = teacherItem({ live: fakeLive(null), workspace: null });
    expect(html).toContain(TEACHER_SHEET_TEXT.loading);
    expect(html).toMatch(/role="status"[^>]*>풀이 종이를 준비하고 있어요/);
    expect(pads).toHaveLength(0);
  });

  it('while the note is open shows the waiting line and takes no ink', () => {
    const state: LiveRoomState = { items: {}, revealAnswers: false, sheetOpen: ['reconstructed'] };
    const { html, pads } = teacherItem({ live: fakeLive(state), workspace: workspaceOf(state) });
    expect(html).toContain(TEACHER_SHEET_TEXT.preparing);
    // Not measured without a browser: the paper-coloured stand-in, and no pad to write on.
    expect(html).toContain('data-paper-placeholder="reconstructed"');
    expect(pads).toHaveLength(0);
    expect(html).not.toContain('data-sheet="1"');
  });

  it('says so when the receipt’s item differs from the printed one', () => {
    const state = sheetRoom();
    const { html } = teacherItem({
      live: fakeLive(state),
      workspace: workspaceOf(state, { sheetItems: { reconstructed: { ...RECEIPT_ITEM, stem: '평행사변형의 둘레를 구하시오.' } } }),
    });
    expect(html).toContain(TEACHER_SHEET_TEXT.changed);
    expect(count(html, '사다리꼴의')).toBe(1);
    expect(html).not.toContain('평행사변형의');
  });

  it('reads the sheet from the workspace for a closed receipt and draws it without ink', () => {
    const state = sheetRoom();
    const { html, pads } = teacherItem({ live: fakeLive(null, { status: 'closed' }), workspace: workspaceOf(state) });
    expect(html).toContain('data-sheet="1"');
    expect((pads[0].sheet as SheetNote).hash).toBe(ROOM_SHEET.hash);
    expect(pads[0].disabled).toBe(true);
  });

  it('shows the refresh line and no pad for a sheet this build cannot draw, live and in the replay', () => {
    const state: LiveRoomState = { ...sheetRoom(), sheets: { reconstructed: { ...ROOM_SHEET, v: 3 } } };
    for (const mode of ['live', 'replay'] as const) {
      const { html, pads } = teacherItem({ live: fakeLive(state), workspace: workspaceOf(state), mode });
      expect(html).toContain(TEACHER_SHEET_TEXT.reload);
      expect(html).toContain(TEACHER_SHEET_TEXT.reloadButton);
      expect(pads).toHaveLength(0);
    }
  });
});

describe('the replay (ReplayPlayer, 5.3)', () => {
  const log: LiveLogEntry[] = [
    { ts: 1000, by: 'student', op: { kind: 'add', item: 'reconstructed', stroke: studentStroke('a', 1000) } },
    { ts: 2000, by: 'teacher', op: { kind: 'add', item: 'reconstructed', stroke: { ...studentStroke('b', 2000), author: 'teacher' } } },
  ];
  const replay = (props: { log: LiveLogEntry[]; sheet?: SheetNote | null; exportName?: string }) => {
    seen.pads.length = 0;
    const html = renderToStaticMarkup(createElement(ReplayPlayer, { item: 'reconstructed' as LiveItemKey, pages: 3, ...props }));
    return { html, pads: [...seen.pads] };
  };

  it('passes the sheet to the read-only pad: the strokes replay on the item', () => {
    const { html, pads } = replay({ log, sheet: ROOM_SHEET, exportName: '7번 재구성 문항 풀이' });
    expect(html).toContain('data-replay-item="reconstructed"');
    expect(html).toContain('data-sheet="1"');
    expect(count(html, '사다리꼴의')).toBe(1);
    expect(pads).toHaveLength(1);
    expect(pads[0].sheet).toBe(ROOM_SHEET);
    expect(pads[0].readOnly).toBe(true);
    expect(pads[0].exportName).toBe('7번 재구성 문항 풀이');
    // The first frame without a browser (the jump to the end is an effect): the student's stroke as it starts.
    expect((pads[0].strokes as LiveStroke[]).map((s) => s.id)).toEqual(['a']);
    expect((pads[0].strokes as LiveStroke[])[0].color).toBe('#1d56b8');
  });

  it('keeps blank paper without a sheet, and the empty state without ink (no sheet shown)', () => {
    const blank = replay({ log });
    expect(blank.html).not.toContain('data-sheet=');
    expect(blank.pads[0].sheet).toBeUndefined();
    const empty = replay({ log: [], sheet: ROOM_SHEET });
    expect(empty.html).toContain('아직 리플레이할 필기 기록이 없습니다');
    expect(empty.html).not.toContain('data-sheet=');
    expect(empty.pads).toHaveLength(0);
  });

  it('gets the sheet from the live view in replay mode', () => {
    const state: LiveRoomState = {
      items: { reconstructed: itemState({ strokes: [studentStroke('a', 1000)], pages: 3 }) },
      revealAnswers: false,
      sheets: { reconstructed: ROOM_SHEET },
    };
    const { html, pads } = teacherItem({ live: fakeLive(state), workspace: workspaceOf(state, { log }), mode: 'replay' });
    expect(html).toContain('data-replay-item="reconstructed"');
    expect(html).toContain('data-sheet="1"');
    expect(pads).toHaveLength(1);
    expect((pads[0].sheet as SheetNote).hash).toBe(ROOM_SHEET.hash);
    expect(pads[0].readOnly).toBe(true);
    expect(pads[0].exportName).toBe('7번 재구성 문항 풀이');
  });
});
