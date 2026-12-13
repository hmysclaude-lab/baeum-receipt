import { runCaseAiJob, commitAiRevision, getAiJobIdForResult, listAiJobs, getAiJob } from '../../lib/aiJobClient.ts';
import { caseAiTarget, revisionReviewKey, type RecoveredRevision } from '../../lib/aiJobApply.ts';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { PenLine, Replace, Sparkles } from 'lucide-react';
import type { ReconstructedItem, StudentCase } from '../../types/domain.ts';
import type { FigureSpec } from '../../lib/figure/spec.ts';
import { PersonalKeyRequiredClientError } from '../../lib/api.ts';
export { revisedItemFor, applyItemRevision } from '../../lib/itemRevision.ts';
import { choiceMark, ExamItem } from '../exam/ExamItem.tsx';
import { MathText } from '../MathText.tsx';
import { AiProgressBanner } from './AiProgressBanner.tsx';
import '../../styles/item-revise.css';

/**
 * 「문항 수정하기」 (leaf 1.3, D): the teacher says in words how an R-stage item should change (wording, numbers,
 * box, choices, figure, anything), AI writes the whole item again that way (POST /api/ai/revise-item through
 * `callReviseItemAi`, with the figure checks and retries of a new item), the teacher compares the item and the
 * revision side by side, and 「바꾸기」 puts the revision in the item's place. Nothing changes before 「바꾸기」.
 *
 * The rules of the replacement are the pure functions below (`revisedItemFor`, `applyItemRevision`,
 * `workOnItem`), so they can be tested without a screen.
 */

/** What the server keeps of `teacherRequest` for a revision (POST /api/ai/revise-item cuts at 500 too). */
export const REVISE_REQUEST_MAX = 500;

/**
 * The one-press requests (「자주 쓰는 요청」): pressing one writes it into the field. Few on purpose. The two figure
 * ones (fit the stem; the situation drawn — a picture becomes a figure or words, see ILLUSTRATION_RULE in
 * worker/ai/prompts.ts) only show for an item with a figure, the choices one only for ①~⑤.
 */
export const REVISE_SUGGESTIONS = ['문장을 더 간결하게 다듬기', '그림을 발문에 맞게 고치기', '그림을 실생활 상황에 맞게 다시 그리기', '숫자를 더 쉽게', '선택지를 더 헷갈리게'] as const;

/** The warning before 「바꾸기」 drops what the teacher (or student) did on the item: the user's sentence. */
export const REVISE_WORK_WARNING = '이 문항의 풀이 기록과 연습장 필기는 지워져요.';

/** Said once in the dialog and again in the warning: an issued receipt is a copy and keeps the old item. */
export const REVISE_RECEIPT_NOTE = '이미 발급한 영수증은 바뀌지 않아요.';

/**
 * The teacher's words as the server reads them (worker/routes/ai.ts `cleanTeacherRequest`): control and
 * invisible characters out, spaces collapsed, at most 500 characters. Empty means nothing was asked.
 */
export function cleanReviseRequest(text: string | null | undefined): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, REVISE_REQUEST_MAX)
    .replace(/[\ud800-\udbff]$/, '')
    .trimEnd();
}

/** The one-press requests that make sense for this item: the figure ones when it has (or should have) a figure, the choices one for ①~⑤. */
export function reviseSuggestions(
  item: Pick<ReconstructedItem, 'responseKind' | 'figure' | 'figureRepair' | 'figureText'> & {
    illustration?: ReconstructedItem['illustration'];
  },
): string[] {
  const hasFigure = Boolean(item.figure || item.illustration || item.figureRepair || (item.figureText || '').trim());
  return REVISE_SUGGESTIONS.filter((s) => {
    if (s === '그림을 발문에 맞게 고치기' || s === '그림을 실생활 상황에 맞게 다시 그리기') return hasFigure;
    if (s === '선택지를 더 헷갈리게') return item.responseKind === 'multiple-choice';
    return true;
  });
}

/**
 * A one-press request added to what is already written: alone in an empty field, after a comma otherwise, never
 * twice, and never past the limit (then the field stays as it was).
 */
export function withSuggestion(current: string, suggestion: string): string {
  const now = current.trim();
  if (!now) return suggestion;
  if (now.includes(suggestion)) return current;
  const next = `${now.replace(/[,，\s]+$/, '')}, ${suggestion}`;
  return next.length > REVISE_REQUEST_MAX ? current : next;
}

/**
 * Work on an item that 「바꾸기」 would drop: an answer picked, typed or graded (`answered`), and ink on the practice
 * pad (`ink`). The pad's printed sheet (if any) only exists with ink, so strokes are what count.
 */
export function workOnItem(item: Pick<ReconstructedItem, 'attempt'>): { answered: boolean; ink: boolean } {
  const a = item.attempt;
  if (!a) return { answered: false, ink: false };
  const answered = Boolean((a.value ?? '').trim()) || Boolean(a.selectedId) || a.checked === true || (a.selfVerdict ?? null) !== null;
  const ink = Array.isArray(a.strokes) && a.strokes.length > 0;
  return { answered, ink };
}

const json = (value: unknown) => JSON.stringify(value ?? null);

/** What a revision changed, in the teacher's words and in the order they read an item. */
export function revisionChanges(before: ReconstructedItem, after: ReconstructedItem): string[] {
  const words = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const choiceTexts = (it: ReconstructedItem) => (it.responseKind === 'multiple-choice' ? (it.choices ?? []).map((c) => words(c.text)) : []);
  const answerOf = (it: ReconstructedItem) => [it.answer?.choiceId || '', words(it.answer?.canonical), ...(it.answer?.acceptable ?? []).map(words)];
  const box = (it: ReconstructedItem) => (it.box && it.box.items.length ? it.box : null);
  const changed: string[] = [];
  if (before.responseKind !== after.responseKind) changed.push('문항 형식');
  if (words(before.prompt) !== words(after.prompt)) changed.push('발문');
  if (json(box(before)) !== json(box(after))) changed.push('조건·보기 상자');
  if (
    json(before.figure) !== json(after.figure) ||
    json(before.illustration ?? null) !== json(after.illustration ?? null) ||
    (!after.figure && !after.illustration && words(before.figureText) !== words(after.figureText))
  ) changed.push('그림');
  if (json(choiceTexts(before)) !== json(choiceTexts(after))) changed.push('선택지');
  if (json(answerOf(before)) !== json(answerOf(after))) changed.push('정답');
  if (words(before.explanation) !== words(after.explanation) || json(before.solutionSteps.map(words)) !== json(after.solutionSteps.map(words))) changed.push('해설');
  if (words(before.hint) !== words(after.hint)) changed.push('힌트');
  return changed;
}

/** 「③ 150.72」 for ①~⑤, the written answer otherwise. */
function answerText(item: ReconstructedItem): string {
  if (item.responseKind === 'multiple-choice') {
    const choices = item.choices ?? [];
    const index = choices.findIndex((c) => c.id === item.answer?.choiceId);
    if (index >= 0) return `${choiceMark(index)} ${choices[index].text}`;
  }
  return item.answer?.canonical || '-';
}

function ItemSide({
  item,
  number,
  side,
  showExplanation,
  showHint = false,
  changed,
}: {
  item: ReconstructedItem;
  number: number;
  side: 'current' | 'revision';
  showExplanation: boolean;
  /** Both sides show the hint when the revision changed it. */
  showHint?: boolean;
  changed?: string[];
}) {
  const headingId = useId();
  const title = side === 'current' ? '지금 문항' : '수정안';
  const marks = side === 'revision' ? (changed ?? []) : [];
  return (
    <section className={`item-revise-side${side === 'revision' ? ' is-revision' : ''}`} data-revise-side={side} aria-labelledby={headingId}>
      <h3 id={headingId} className="item-revise-side-title">
        {title}
      </h3>
      <ExamItem
        className="item-revise-exam"
        number={number}
        points={item.points}
        stem={item.prompt}
        box={item.box}
        figure={item.figure}
        figurePresentation={item.figurePresentation}
        illustration={item.illustration}
        figureText={item.figureText}
        choices={item.responseKind === 'multiple-choice' ? item.choices : undefined}
        choiceMode="print"
        label={title}
      />
      <dl className="item-revise-key">
        <div className={marks.includes('정답') ? 'is-changed' : undefined}>
          <dt>정답{marks.includes('정답') && <span className="item-revise-changed-tag"> · 바뀜</span>}</dt>
          <dd>
            <MathText text={answerText(item)} />
          </dd>
        </div>
        {showExplanation && (
          <div className={marks.includes('해설') ? 'is-changed' : undefined}>
            <dt>해설{marks.includes('해설') && <span className="item-revise-changed-tag"> · 바뀜</span>}</dt>
            <dd>
              {item.explanation ? <MathText text={item.explanation} /> : null}
              {item.solutionSteps.filter((s) => s.trim()).length > 0 && (
                <ol className="item-revise-steps">
                  {item.solutionSteps
                    .filter((s) => s.trim())
                    .map((s, i) => (
                      <li key={i}>
                        <MathText text={s} />
                      </li>
                    ))}
                </ol>
              )}
              {!item.explanation && !item.solutionSteps.some((s) => s.trim()) && <span className="hint">해설 없음</span>}
            </dd>
          </div>
        )}
        {showHint && (
          <div className={marks.includes('힌트') ? 'is-changed' : undefined}>
            <dt>힌트{marks.includes('힌트') && <span className="item-revise-changed-tag"> · 바뀜</span>}</dt>
            <dd>{item.hint ? <MathText text={item.hint} /> : <span className="hint">힌트 없음</span>}</dd>
          </div>
        )}
      </dl>
    </section>
  );
}

type Draft = { item: ReconstructedItem; figureNote?: string; base: string; request: string; jobId?: string };

/**
 * The dialog. Mounted for one item (ReflectPanel keys it by the item's id) and kept while closed, so a revision
 * survives 「닫기」 and is shown again on reopening, with a warning and a comparison if the item was changed meanwhile.
 *
 * Accessibility: on a wide screen focus starts in the request field (on a phone the title, so the keyboard does
 * not cover the dialog at once); Escape and 「닫기」 close it and focus goes back to 「문항 수정하기」 (Astryx
 * Dialog); the work in progress is announced (AiProgressBanner is a live region, the button says it is busy);
 * a missing request and a failed call are said in words, linked to the field or as an alert.
 */
export function ItemReviseDialog({
  isOpen,
  onOpenChange,
  item,
  number,
  caseId,
  studentCase,
  recovered,
  unitLabel,
  original,
  onReplace,
  onEditByHand,
  onPersonalKeyRequired,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  /** The item on the card, as the case holds it now. */
  item: ReconstructedItem;
  /** Its number in the list (1-based), as on the card. */
  number: number;
  caseId: string;
  studentCase: StudentCase;
  recovered?: RecoveredRevision | null;
  unitLabel: string;
  /** The original problem (words, figure, figure in words), sent so a revision keeps to what was asked first. */
  original: { text: string; figure: FigureSpec | null; figureText: string };
  /** 「바꾸기」: put this revision in the item's place (see `applyItemRevision`). The dialog closes itself. */
  onReplace: (revision: ReconstructedItem, saved?: boolean) => void;
  /** 「직접 고치기」: open the 「문항 편집 · 저작」 tab. The dialog closes itself. */
  onEditByHand: () => void;
  onPersonalKeyRequired: (tiers: string[], msg: string) => void;
}) {
  const isPhone = useMediaQuery('(max-width: 599px)');
  const fieldId = useId();
  const hintId = useId();
  const errorId = useId();
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const [request, setRequest] = useState('');
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The request being worked on (the field may be edited meanwhile; the progress line names what was sent). */
  const [pending, setPending] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const reviewedKey = useRef('');
  /** Tracks the request shown in this dialog. Earlier results remain in the teacher’s AI notifications. */
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, []);

  const target = caseAiTarget(studentCase, 'reflect', 'revise-item', item.id);
  const live = draft;
  const sourceChanged = Boolean(live && live.base !== target.sourceKey);
  useEffect(() => {
    if (!recovered || recovered.job.targetId !== item.id || recovered.job.caseId !== caseId) return;
    ++generation.current;
    setBusy(false);
    setError(null);
    setConfirming(false);
    setRequest(recovered.result.request || '');
    setDraft({ item: recovered.result.item, figureNote: recovered.result.figureNote,
      request: recovered.result.request || '', base: recovered.job.sourceKey, jobId: recovered.job.id });
  }, [recovered, caseId, item.id]);
  useEffect(() => {
    if (!isOpen || recovered) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const ticket = generation.current;
    async function restore() {
      if (cancelled || ticket !== generation.current) return;
      try {
        const jobs = (await listAiJobs()).filter(j => j.kind === 'revise-item' && j.caseId === caseId && j.targetId === item.id && !j.applied && !((studentCase.reflect as { appliedAiJobs?: string[] }).appliedAiJobs || []).includes(j.id));
        const latest = jobs.filter(j => j.status === 'completed').sort((a,b) => b.createdAt - a.createdAt)[0];
        if (latest) {
          const detail = await getAiJob(latest.id);
          if (cancelled || ticket !== generation.current) return;
          const out = detail.result as RecoveredRevision['result'] | undefined;
          if (!detail.job.applied && out?.item) {
            setDraft({ item: out.item, figureNote: out.figureNote, request: out.request || '', base: latest.sourceKey, jobId: latest.id });
            setRequest(typed => typed || out.request || '');
          }
        }
        if (!cancelled && ticket === generation.current && jobs.some(j => j.status === 'running' || j.status === 'queued')) {
          timer = setTimeout(restore,2500);
        }
      } catch { /* The bell can retry when the browser reconnects. The request field stays usable. */ }
    }
    void restore();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [isOpen, recovered, caseId, item.id]);
  const changes = live ? revisionChanges(item, live.item) : [];
  const explanationShown = changes.includes('해설') || changes.includes('정답');
  const work = workOnItem(item);
  const suggestions = reviseSuggestions(item);
  const cleaned = cleanReviseRequest(request);

  const close = () => {
    setConfirming(false);
    onOpenChange(false);
  };

  const run = async () => {
    if (busy) return;
    const text = cleanReviseRequest(request);
    if (!text) {
      setMissing(true);
      fieldRef.current?.focus();
      return;
    }
    const ticket = ++generation.current;
    setMissing(false);
    setError(null);
    setPending(text);
    setBusy(true);
    const asked = target.sourceKey;
    try {
      const { attempt: _practiceRecord, ...question } = item;
      const res = await runCaseAiJob(target, {
        caseId,
        unitLabel,
        item: question,
        teacherRequest: text,
        originalProblem: original.text || undefined,
        originalFigure: original.figure,
        originalFigureText: original.figureText || undefined,
      });
      if (!mounted.current || ticket !== generation.current) return;
      setDraft({ item: res.item, ...(res.figureNote ? { figureNote: res.figureNote } : {}), base: asked, request: text, jobId: getAiJobIdForResult(res) ?? undefined });
    } catch (err) {
      if (!mounted.current || ticket !== generation.current) return;
      if (err instanceof PersonalKeyRequiredClientError) {
        // The app's own dialog explains the key; two dialogs are never open at once.
        close();
        onPersonalKeyRequired(err.tiersAttempted, err.message);
        return;
      }
      setError(err instanceof Error && err.message ? err.message : '수정안을 만들지 못했어요. 잠시 뒤 다시 시도해 주세요.');
    } finally {
      if (mounted.current && ticket === generation.current) setBusy(false);
    }
  };

  const commit = async () => {
    if (!live || saving) return;
    setSaving(true);
    setConfirming(false);
    setError(null);
    try {
      if (live.jobId) {
        const state = await commitAiRevision(live.jobId, reviewedKey.current);
        if (!mounted.current) return;
        if (state !== 'applied') {
          setError(state === 'changed'
            ? '다른 편집이 저장되어 현재 문항을 다시 불러왔어요. 수정안과 비교한 뒤 바꾸기를 눌러 주세요.'
            : '대상 문항이 삭제되어 수정안을 적용할 수 없습니다.');
          return;
        }
      }
      onReplace(live.item, Boolean(live.jobId));
      setDraft(null);
      setRequest('');
      onOpenChange(false);
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '수정안을 저장하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const replace = () => {
    if (!live || busy || saving) return;
    reviewedKey.current = revisionReviewKey(studentCase, item.id);
    if (sourceChanged || work.answered || work.ink) setConfirming(true);
    else commit();
  };

  const onFieldKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const native = e.nativeEvent as globalThis.KeyboardEvent & { keyCode?: number };
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !native.isComposing && native.keyCode !== 229) {
      e.preventDefault();
      void run();
    }
  };

  const workWords = work.answered && work.ink ? '고른 답·채점 기록과 연습장 필기가' : work.ink ? '연습장 필기가' : '고른 답·채점 기록이';
  const runLabel = busy ? '수정안 만드는 중…' : live ? '다시 요청' : '수정안 만들기';
  const describedBy = [hintId, missing && !cleaned ? errorId : ''].filter(Boolean).join(' ');

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={(open) => (open ? onOpenChange(true) : close())}
      variant={isPhone ? 'fullscreen' : 'standard'}
      width={isPhone ? '100%' : 1080}
      maxHeight={isPhone ? '100dvh' : '92dvh'}
      padding={0}
      purpose="form"
      className="item-revise-dialog"
      data-item-revise-dialog=""
    >
      <DialogHeader
        title="문항 수정하기"
        subtitle="어떻게 고칠지 적으면 AI가 문항 전체를 고친 수정안을 만들어요. 「바꾸기」를 누르기 전에는 카드의 문항이 그대로예요."
      />
      <div className="dialog-sheet-body item-revise-body" aria-busy={busy || undefined}>
        <div className="item-revise-ask">
          <label htmlFor={fieldId} className="field-label">
            어떻게 고칠까요? <span className="item-revise-required">(필수)</span>
          </label>
          <textarea
            id={fieldId}
            ref={fieldRef}
            name="reviseRequest"
            className="item-revise-input"
            rows={3}
            maxLength={REVISE_REQUEST_MAX}
            value={request}
            required
            aria-required="true"
            aria-invalid={missing && !cleaned ? true : undefined}
            aria-describedby={describedBy}
            placeholder="예: 반지름을 6 cm로 바꾸고 문장은 더 간결하게 / 작은 원은 흰색으로 비우고 나머지만 색칠"
            onChange={(e) => {
              setRequest(e.target.value);
              if (missing && cleanReviseRequest(e.target.value)) setMissing(false);
            }}
            onKeyDown={onFieldKey}
            {...(!isPhone && !live ? { 'data-autofocus': '' } : {})}
          />
          <p id={hintId} className="hint item-revise-hint">
            <span>
              바꾸라고 한 것만 고치고 나머지는 그대로 둬요. 난이도 종류와 배점은 바뀌지 않아요. 그림도 같은 검사를 거쳐요.
            </span>
            <span className="item-revise-count" aria-hidden="true">
              {request.length}/{REVISE_REQUEST_MAX}
            </span>
          </p>
          {missing && !cleaned && (
            <p id={errorId} className="item-revise-field-error" role="alert">
              어떻게 고칠지 적어 주세요.
            </p>
          )}
          <div className="item-revise-actions">
            <div className="item-revise-suggestions" role="group" aria-label="자주 쓰는 요청 (누르면 칸에 적혀요)">
              {suggestions.map((s) => (
                <Button
                  key={s}
                  label={s}
                  variant="secondary"
                  size="sm"
                  isDisabled={busy || saving}
                  onClick={() => {
                    setRequest((now) => withSuggestion(now, s));
                    setMissing(false);
                    // On a phone the keyboard would cover the dialog: the field is filled, focus stays on the button.
                    if (!isPhone) fieldRef.current?.focus();
                  }}
                />
              ))}
            </div>
            <div className="item-revise-run">
              <Button
                label={runLabel}
                variant={live ? 'secondary' : 'primary'}
                size="lg"
                icon={<Sparkles size={15} />}
                isLoading={busy}
                isDisabled={saving}
                onClick={() => void run()}
              />
            </div>
          </div>
        </div>

        <AiProgressBanner
          active={busy}
          feature="reconstruct"
          title="AI가 수정안을 만들고 있어요"
          subtitle={pending ? `요청: ${pending}` : undefined}
          stageHint="요청대로 문항 전체를 고치고, 정답 검산과 그림 검사까지 하고 있어요. (보통 25~60초)"
        />

        {error && (
          <div role="alert" className="item-revise-error">
            <Banner status="error" title="수정안을 만들지 못했어요" description={error} />
          </div>
        )}

        {sourceChanged && (
          <Banner status="warning" title="요청 후 원본 문항이 바뀌었어요" description="현재 문항과 이전 원본으로 만든 수정안을 비교한 뒤 바꿀 수 있어요." />
        )}

        <p className="sr-only" role="status" aria-live="polite">
          {live ? `수정안이 나왔어요. ${changes.length ? `바뀐 곳: ${changes.join(', ')}.` : '눈에 띄게 바뀐 곳은 없어요.'}` : ''}
        </p>

        {live ? (
          <>
            <div className="item-revise-changes" data-revise-changes={changes.join(',')}>
              <strong>바뀐 곳</strong>
              {changes.length ? (
                <ul>
                  {changes.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              ) : (
                <span className="hint">눈에 띄게 바뀐 곳이 없어요. 요청을 바꿔 「다시 요청」해 보세요.</span>
              )}
              <span className="hint item-revise-asked">요청: {live.request}</span>
            </div>
            {live.figureNote && <Banner status="warning" title="그림 확인" description={live.figureNote} />}
            {live.item.figureGuardWarning && !live.figureNote && <Banner status="warning" title="그림 확인" description={live.item.figureGuardWarning} />}
            {live.item.checkWarning && <Banner status="warning" title="검산 경고" description={live.item.checkWarning} />}
            <div className="item-revise-compare" data-item-revise-compare="">
              <ItemSide item={item} number={number} side="current" showExplanation={explanationShown} showHint={changes.includes('힌트')} />
              <ItemSide
                item={live.item}
                number={number}
                side="revision"
                showExplanation={explanationShown}
                showHint={changes.includes('힌트')}
                changed={changes}
              />
            </div>
          </>
        ) : (
          <div className="item-revise-compare is-single">
            <ItemSide item={item} number={number} side="current" showExplanation={false} />
          </div>
        )}
      </div>
      <div className="dialog-sheet-foot item-revise-foot">
        <p className="hint item-revise-receipt-note">
          「바꾸기」는 이 카드의 문항만 바꿔요. {REVISE_RECEIPT_NOTE}
        </p>
        <div className="item-revise-foot-actions">
          <Button label="닫기" variant="ghost" size="lg" onClick={close} />
          <Button
            label="직접 고치기"
            variant="secondary"
            size="lg"
            icon={<PenLine size={15} />}
            onClick={() => {
              close();
              onEditByHand();
            }}
          />
          <Button
            label="바꾸기"
            variant="primary"
            size="lg"
            icon={<Replace size={15} />}
            isDisabled={!live || busy || saving}
            onClick={replace}
          />
        </div>
      </div>
      <AlertDialog
        isOpen={confirming}
        onOpenChange={(open) => {
          if (!open) setConfirming(false);
        }}
        title="수정안으로 바꿀까요?"
        description={[
          sourceChanged ? '요청 뒤에 편집한 현재 문항을 이 수정안으로 바꿉니다.' : '',
          work.answered || work.ink ? `지금 이 문항에 ${workWords} 있어요. ${REVISE_WORK_WARNING}` : '',
          REVISE_RECEIPT_NOTE,
        ].filter(Boolean).join(' ')}
        actionLabel={work.answered || work.ink ? '지우고 바꾸기' : '현재 문항 바꾸기'}
        cancelLabel="취소"
        onAction={commit}
      />
    </Dialog>
  );
}
