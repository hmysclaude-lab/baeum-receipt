import { useId, useRef, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Image as ImageIcon, MessageSquarePlus, PenLine, RefreshCw, Shapes, Sparkles, Trash2 } from 'lucide-react';
import type { ReconstructedItem, StudentCase } from '../../types/domain.ts';
import type { FigureSpec } from '../../lib/figure/spec.ts';
import type { ItemIllustration, VisualDrawMode } from '../../lib/illustration/types.ts';
import type { CroppedImageResult } from '../ImageCropModal.tsx';
import { runCaseAiJob } from '../../lib/aiJobClient.ts';
import type { AiJobInputs } from '../../lib/aiJobExecute.ts';
import { caseAiTarget } from '../../lib/aiJobApply.ts';
import { PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { checkedFigure, resolveCoreProblem } from '../../lib/coreProblem.ts';
import { needsFigure } from '../../lib/figure/needsFigure.ts';
import { figureRevealsAnswer } from '../../lib/figure/variantFigureGuard.ts';
import { ExamItem } from '../exam/ExamItem.tsx';
import { FigureEditDialog } from '../figure/FigureEditDialog.tsx';
import { AiProgressBanner } from './AiProgressBanner.tsx';
import { ProblemPhoto } from './StageProblemCard.tsx';

/** The teacher's words for the next drawing: what the server keeps of `teacherRequest` (it cuts at 200 too). */
const REQUEST_MAX = 200;

/** What a drawing that did not pass left behind, sent with the next try so AI fixes exactly that. */
type FailedTry = { errors: string[]; failed?: unknown };

/** Control characters out, spaces collapsed, at most 200 characters; empty means "no request" (draw as before). */
function cleanRequest(text: string | undefined): string {
  return (text ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, REQUEST_MAX);
}

/** Does the problem need a drawing? A reading that throws never hides the tools: it only makes the button quieter. */
function figureWanted(input: Parameters<typeof needsFigure>[0]): boolean {
  try {
    return needsFigure(input);
  } catch {
    return false;
  }
}

function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

/**
 * One AI drawing (「그림 만들기」 or 「그림 다시 그리기」): the last try's failed figure and reasons go with it, and
 * what did not pass comes back as the next try's `FailedTry` (AI's note, then the checker's reasons).
 */
async function drawOnce(
  c: StudentCase,
  targetId: string,
  params: Omit<AiJobInputs['redraw-figure'], 'teacherRequest' | 'failed' | 'errors'>,
  request: string,
  previous: FailedTry | null | undefined,
): Promise<{ figure: FigureSpec | null; illustration: ItemIllustration | null; note: string; next: FailedTry | null }> {
  const res = await runCaseAiJob(caseAiTarget(c, 'reflect', 'redraw-figure', targetId), {
    ...params,
    ...(request ? { teacherRequest: request } : {}),
    ...(previous?.failed != null ? { failed: previous.failed } : {}),
    ...(previous?.errors?.length ? { errors: previous.errors } : {}),
  });
  if (res.figure) return { figure: res.figure, illustration: null, note: '', next: null };
  if (res.illustration) return { figure: null, illustration: res.illustration, note: '', next: null };
  // As the automatic retries keep it (src/lib/api.ts): the note first (it is what the warning shows), then the
  // checker's reasons; a try that wrote no figure keeps the one that failed before.
  const reasons = Array.isArray(res.errors) ? res.errors.map((e) => String(e)).filter(Boolean) : [];
  const errors = [res.note, ...reasons.filter((e) => e !== res.note)].filter(Boolean).slice(0, 8);
  const failed = res.failed != null && typeof res.failed === 'object' ? res.failed : previous?.failed;
  return { figure: null, illustration: null, note: res.note, next: { errors, ...(failed != null ? { failed } : {}) } };
}

function aiErrorText(err: unknown, fallback: string): string {
  if (err instanceof PersonalKeyRequiredClientError) return err.message;
  return err instanceof Error && err.message ? err.message : fallback;
}

/**
 * The teacher's request for the drawing, in their own words (optional; empty draws as before).
 * A real label, the limit told to screen readers in the hint, the count shown on screen.
 */
function FigureRequestField({
  id,
  value,
  onChange,
  inputRef,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  inputRef?: (el: HTMLTextAreaElement | null) => void;
}) {
  const hintId = `${id}-hint`;
  return (
    <div className="figure-request" data-figure-request>
      <label htmlFor={id} className="field-label">
        그림 요청 <span className="hint">(선택)</span>
      </label>
      <textarea
        id={id}
        ref={inputRef}
        name="teacherRequest"
        className="figure-request-input"
        rows={2}
        maxLength={REQUEST_MAX}
        value={value}
        placeholder="예: 작은 원은 흰색으로 비우고 나머지만 색칠 / 반지름 표시를 왼쪽으로 / 두 학생이 반대 방향으로 출발하는 상황 일러스트로"
        aria-describedby={hintId}
        onChange={(e) => onChange(e.target.value)}
      />
      <p id={hintId} className="hint figure-request-hint">
        <span>비워 두면 문항에 맞는 도형이나 맥락 이해용 교과서 흑백 선화 일러스트를 그려요(단순 장식·정답 노출 제외). 발문의 조건과 어긋나는 요청은 따르지 않아요. 200자까지 적을 수 있어요.</span>
        <span className="figure-request-count" aria-hidden="true">
          {value.length}/{REQUEST_MAX}
        </span>
      </p>
    </div>
  );
}

/**
 * What a teacher can do about a variant's figure:
 * - 「그림 다시 그리기」: AI draws it again, told what the checker found last time and what the teacher asked.
 * - 「그림 만들기」: an item with no figure (and no failed one) gets one; the main button when the problem needs it.
 * - 「그림 편집」: labels, marks and 「수치 바꾸기」 on the figure it has (ATIMATH's figure editor).
 * - 「원본 그림으로 그리기」: start from the original problem's figure and change its numbers to this variant's.
 * The request field (「그림 요청」, sent as `teacherRequest`) sits with the AI button. A figure that was expected but
 * did not pass the check (`figureRepair`) is said plainly, never hidden; a redraw of a drawn figure that does not
 * pass keeps the figure it had, and its reasons go with the next press.
 */
export function VariantFigureTools({
  studentCase,
  item,
  originalFigure,
  unitLabel,
  caseId,
  onChange,
  onToast,
}: {
  studentCase?: StudentCase;
  item: ReconstructedItem;
  originalFigure: FigureSpec | null;
  unitLabel: string;
  caseId: string;
  onChange: (patch: Partial<ReconstructedItem>) => void;
  onToast: (msg: string) => void;
}) {
  const fieldId = useId();
  const [editing, setEditing] = useState<null | 'own' | 'original'>(null);
  // Kept per item id: the R card shows one item at a time through the same tools.
  type BusyKind = 'make' | 'redraw' | 'make-illus' | 'redraw-illus' | 'to-figure' | 'to-illus';
  const [busy, setBusy] = useState<Record<string, BusyKind>>({});
  const [requests, setRequests] = useState<Record<string, string>>({});
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  /** A redraw of a drawn figure/illustration that did not pass: the current visual stays, reasons go with the next try. */
  const [lastTry, setLastTry] = useState<Record<string, FailedTry>>({});
  const focusField = useRef(false);

  const hasFigure = Boolean(item.figure);
  const hasIllustration = !hasFigure && Boolean(item.illustration);
  const missing = !hasFigure && !hasIllustration && Boolean(item.figureRepair);
  const wanted = figureWanted({ stem: item.prompt, box: item.box, figureText: item.figureText, hasOriginalFigure: Boolean(originalFigure) });
  const action: 'make' | 'redraw' = hasFigure || missing ? 'redraw' : 'make';
  const running = busy[item.id];
  const request = requests[item.id] ?? '';
  const failedRedraw = hasFigure || hasIllustration ? lastTry[item.id] : undefined;
  // The request field is out whenever a visual matters; for a problem with nothing to draw it opens on 「요청 적기」.
  const showField = hasFigure || hasIllustration || missing || wanted || Boolean(opened[item.id]) || Boolean(request);

  const keep = (figure: unknown, presentation?: unknown) => {
    const kept = checkedFigure(figure);
    if (!kept) {
      onToast('그림 검사를 통과하지 못해 적용하지 않았습니다.');
      return false;
    }
    const leak = figureRevealsAnswer(kept, {
      prompt: item.prompt,
      box: item.box ?? null,
      choices: item.choices ?? [],
      answer: { choiceId: item.answer.choiceId || '', canonical: item.answer.canonical, acceptable: item.answer.acceptable ?? [] },
    });
    onChange({
      figure: kept,
      illustration: null,
      figurePresentation: presentation,
      figureRepair: null,
      figureGuardWarning: leak ? `그림에 정답이 드러날 수 있어요: ${leak}` : null,
    });
    return true;
  };

  const draw = async (mode: VisualDrawMode, kind: BusyKind) => {
    const id = item.id;
    if (busy[id]) return;
    if (!studentCase) { onToast('사례를 연 뒤 그림을 요청해 주세요.'); return; }
    const hadVisual = hasFigure || hasIllustration;
    const hadIllustration = hasIllustration;
    setBusy((b) => ({ ...b, [id]: kind }));
    try {
      const previous = mode === 'illustration' ? undefined : hadVisual ? lastTry[id] : item.figureRepair;
      const { prompt, box, choices, answer, figureText, difficulty, responseKind, figureRepair } = item;
      const drawingSource = {
        prompt,
        box,
        choices,
        answer,
        figureText,
        difficulty,
        responseKind,
        figureRepair,
        figure: item.figure,
        illustration: item.illustration,
      };
      const { figure, illustration, note, next } = await drawOnce(
        studentCase,
        id,
        {
          caseId,
          unitLabel,
          item: drawingSource,
          originalFigure,
          ...(mode !== 'auto' ? { drawMode: mode } : {}),
        },
        cleanRequest(requests[id]),
        previous,
      );
      if (figure || illustration) {
        setLastTry((t) => without(t, id));
      } else if (hadVisual) {
        // The figure/illustration the teacher has stays; what went wrong is carried into the next press.
        if (next) setLastTry((t) => ({ ...t, [id]: next }));
        onToast(`${hadIllustration ? '지금 일러스트는 그대로 두었어요.' : '지금 그림은 그대로 두었어요.'} ${note}`);
      } else {
        onToast(note);
      }
    } catch (err) {
      const fallback =
        mode === 'illustration'
          ? '일러스트를 만들지 못했습니다.'
          : kind === 'make'
            ? '그림을 만들지 못했습니다.'
            : '그림을 다시 그리지 못했습니다.';
      onToast(aiErrorText(err, fallback));
    } finally {
      setBusy((b) => without(b, id));
    }
  };

  const drawLabel =
    running === 'make'
      ? '그림 만드는 중…'
      : running === 'redraw'
        ? '그림 다시 그리는 중…'
        : action === 'make'
          ? '그림 만들기'
          : '그림 다시 그리기';
  const runningIllustration = running === 'make-illus' || running === 'redraw-illus' || running === 'to-illus';

  return (
    <div
      className="variant-figure-tools"
      data-figure-state={hasFigure ? 'drawn' : hasIllustration ? 'illustration' : missing ? 'missing' : 'none'}
      data-figure-wanted={wanted ? 'true' : undefined}
    >
      {missing && (
        <Banner
          status="warning"
          title="그림이 검사를 통과하지 못했어요"
          description={`${item.figureRepair?.errors[0] || '문항의 수치와 그림이 맞지 않았습니다.'} 다시 그리거나${originalFigure ? ' 원본 그림에서 수치를 바꿔' : ''} 직접 맞춰 주세요.`}
        />
      )}
      {failedRedraw && !running && (
        <Banner
          status="warning"
          title="다시 그린 그림은 쓰지 않았어요"
          description={`${failedRedraw.errors[0] || '검사를 통과하지 못했습니다.'} 지금 ${hasIllustration ? '일러스트는' : '그림은'} 그대로예요. 다시 누르면 이 사유를 고쳐 그립니다.`}
        />
      )}
      {hasFigure && item.figureGuardWarning && <Banner status="warning" title="그림 확인" description={item.figureGuardWarning} />}
      {!hasFigure && !hasIllustration && !missing && item.figureGuardWarning && <Banner status="warning" title="도형 정답 노출 차단" description={item.figureGuardWarning} />}
      {!hasFigure && !hasIllustration && !missing && wanted && (
        <p className="hint figure-make-hint">이 문항은 그림이 있어야 풀기 쉬워요. 「그림 만들기」나 「일러스트 만들기」로 그림을 넣을 수 있어요.</p>
      )}
      {showField && (
        <FigureRequestField
          id={fieldId}
          value={request}
          onChange={(next) => setRequests((r) => ({ ...r, [item.id]: next }))}
          inputRef={(el) => {
            if (el && focusField.current) {
              focusField.current = false;
              el.focus();
            }
          }}
        />
      )}
      <div className="row variant-figure-actions">
        {hasIllustration ? (
          <>
            <Button
              label={running === 'redraw-illus' ? '일러스트 다시 그리는 중…' : '일러스트 다시 그리기'}
              variant="secondary"
              size="lg"
              icon={<RefreshCw size={15} />}
              isLoading={running === 'redraw-illus'}
              isDisabled={Boolean(running && running !== 'redraw-illus')}
              onClick={() => void draw('illustration', 'redraw-illus')}
            />
            <Button
              label={running === 'to-figure' ? '도형으로 바꾸는 중…' : '도형으로 바꾸기'}
              variant="secondary"
              size="lg"
              icon={<Shapes size={15} />}
              isLoading={running === 'to-figure'}
              isDisabled={Boolean(running && running !== 'to-figure')}
              onClick={() => void draw('figure', 'to-figure')}
            />
            <Button
              label="일러스트 빼기"
              variant="ghost"
              size="lg"
              icon={<Trash2 size={15} />}
              isDisabled={Boolean(running)}
              onClick={() => {
                onChange({ illustration: null, figureRepair: null });
                setLastTry((t) => without(t, item.id));
                onToast('일러스트를 뺐습니다.');
              }}
            />
          </>
        ) : (
          <>
            <Button
              label={drawLabel}
              variant={missing || (action === 'make' && wanted) ? 'primary' : action === 'make' ? 'ghost' : 'secondary'}
              size="lg"
              icon={action === 'make' ? <Sparkles size={15} /> : <RefreshCw size={15} />}
              isLoading={running === 'make' || running === 'redraw'}
              isDisabled={Boolean(running && running !== 'make' && running !== 'redraw')}
              onClick={() => void draw('auto', action)}
            />
            {hasFigure ? (
              <>
                {/* Hand edits wait while AI draws, so the drawing that comes back cannot overwrite them. */}
                <Button
                  label="그림 편집"
                  variant="secondary"
                  size="lg"
                  icon={<PenLine size={15} />}
                  isDisabled={Boolean(running)}
                  onClick={() => setEditing('own')}
                />
                <Button
                  label={running === 'to-illus' ? '일러스트로 바꾸는 중…' : '일러스트로 바꾸기'}
                  variant="ghost"
                  size="lg"
                  icon={<ImageIcon size={15} />}
                  isLoading={running === 'to-illus'}
                  isDisabled={Boolean(running && running !== 'to-illus')}
                  onClick={() => void draw('illustration', 'to-illus')}
                />
              </>
            ) : (
              <>
                <Button
                  label={running === 'make-illus' ? '일러스트 만드는 중…' : '일러스트 만들기'}
                  variant="ghost"
                  size="lg"
                  icon={<ImageIcon size={15} />}
                  isLoading={running === 'make-illus'}
                  isDisabled={Boolean(running && running !== 'make-illus')}
                  onClick={() => void draw('illustration', 'make-illus')}
                />
                {!showField && (
                  <Button
                    label="요청 적기"
                    variant="ghost"
                    size="lg"
                    icon={<MessageSquarePlus size={15} />}
                    onClick={() => {
                      focusField.current = true;
                      setOpened((o) => ({ ...o, [item.id]: true }));
                    }}
                  />
                )}
                {originalFigure && (
                  <Button
                    label="원본 그림으로 그리기"
                    variant="secondary"
                    size="lg"
                    icon={<Shapes size={15} />}
                    isDisabled={Boolean(running)}
                    onClick={() => setEditing('original')}
                  />
                )}
              </>
            )}
          </>
        )}
      </div>
      <AiProgressBanner
        active={Boolean(running)}
        feature="reconstruct"
        title={
          runningIllustration
            ? running === 'redraw-illus'
              ? 'AI가 일러스트를 다시 그리고 있어요'
              : 'AI가 교과서 흑백 선화 일러스트를 만들고 있어요'
            : running === 'to-figure'
              ? 'AI가 수학 도판으로 바꾸고 있어요'
              : running === 'make'
                ? 'AI가 그림을 만들고 있어요'
                : 'AI가 그림을 다시 그리고 있어요'
        }
        subtitle={cleanRequest(request) ? `요청: ${cleanRequest(request)}` : undefined}
        stageHint={
          runningIllustration
            ? '교과서 흑백 선화로 문제 맥락과 조건을 그리고, 단순 장식 여부와 미지수·정답 노출을 검수하고 있어요.'
            : '문항의 수치와 조건에 맞게 그리고, 길이·각도·좌표가 맞는지 검사하고 있어요. 통과하지 못하면 그 사유를 알려 드려요.'
        }
      />
      {editing && (editing === 'own' ? item.figure : originalFigure) && (
        <FigureEditDialog
          figure={editing === 'own' ? item.figure : originalFigure}
          presentation={editing === 'own' ? item.figurePresentation : undefined}
          name={editing === 'own' ? '재구성 문항 그림' : '원본 그림에서 시작 — 「수치 바꾸기」로 이 문항의 숫자에 맞추세요'}
          onClose={() => setEditing(null)}
          onApply={({ figure, presentation }) => {
            if (keep(figure, presentation)) {
              setEditing(null);
              setLastTry((t) => without(t, item.id));
              onToast('문항 그림을 적용했습니다.');
            }
          }}
        />
      )}
    </div>
  );
}

const sameText = (a: string | undefined, b: string | undefined) => (a ?? '').replace(/\s+/g, ' ').trim() === (b ?? '').replace(/\s+/g, ' ').trim();

/**
 * Under the original-problem field in R: the photo the teacher uploaded first, as it is (press to see it large),
 * then the original as an exam item under 「AI가 읽은 내용」 (later stages build on it, so it stays), and its figure
 * (edit / remove, or 「그림 만들기」 when the words are there but the figure is not). Without a photo (none, expired
 * or deleted) it is the reading alone, as before. Teacher screens only: the photo is never part of a receipt.
 */
export function OriginalProblemPreview({
  studentCase,
  onUpdateCase,
  onToast,
  photo,
  unitLabel = '',
}: {
  studentCase: StudentCase;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => void;
  onToast: (msg: string) => void;
  /**
   * The photo the original problem came from, while the browser still has it: the store's `CroppedImageResult`
   * (`useCaseStore`: `scanPhoto`, else `expressPhoto`, which ReflectPanel holds as `fallbackPhoto`). Null or left
   * out: no photo, the reading alone.
   */
  photo?: CroppedImageResult | null;
  /** The case's unit (e.g. 「중1 원과 부채꼴」), told to AI by 「그림 만들기」. */
  unitLabel?: string;
}) {
  const fieldId = useId();
  const [editing, setEditing] = useState(false);
  /** The case whose original AI is drawing now (another case opened meanwhile is not shown as busy). */
  const [makingFor, setMakingFor] = useState<string | null>(null);
  const [request, setRequest] = useState('');
  const [opened, setOpened] = useState(false);
  const [lastTry, setLastTry] = useState<FailedTry | null>(null);
  // The request and the last failure belong to one case's original: another case starts clean.
  const [stateFor, setStateFor] = useState(studentCase.id);
  if (stateFor !== studentCase.id) {
    setStateFor(studentCase.id);
    setRequest('');
    setOpened(false);
    setLastTry(null);
  }
  const focusField = useRef(false);
  const making = makingFor === studentCase.id;
  const core = resolveCoreProblem(studentCase, 'reflect');
  const hasProblem = Boolean(core.text || core.figure || core.figureText);
  if (!hasProblem && !photo) return null;
  const from = core.source === 'reflect' ? '' : core.source === 'express' ? 'E 단계의 문제' : 'S 단계의 핵심 문제';
  // Editing the figure makes it R's own copy (with the words it belongs to, the figure's description included).
  const setFigure = (figure: FigureSpec | null, presentation?: unknown) =>
    onUpdateCase((prev) => {
      const ownText = prev.reflect.originalProblem.trim();
      const reflect = {
        ...prev.reflect,
        originalProblem: ownText ? prev.reflect.originalProblem : core.text,
        originalFigure: figure,
        ...(!ownText && !(prev.reflect.originalFigureText || '').trim() && core.figureText ? { originalFigureText: core.figureText } : {}),
      };
      if (figure && presentation !== undefined) reflect.originalFigurePresentation = presentation;
      else delete reflect.originalFigurePresentation;
      return { ...prev, reflect };
    }, studentCase.id);

  // What sits under the photo is AI's reading unless the teacher wrote it: R copies the words when items are made,
  // so a copy is AI's when the stage it came from was read by AI, or when no stage has it (read from the photo then).
  const stagesWithIt = core.text ? [studentCase.scan, studentCase.express].filter((s) => sameText(s.problem, core.text)) : [];
  const readByAi =
    Boolean(photo) &&
    (core.origin === 'ai' || stagesWithIt.some((s) => s.problemOrigin === 'ai') || (core.source === 'reflect' && stagesWithIt.length === 0));
  const unconfirmed = core.origin === 'ai' && !core.confirmed;

  const canMake = Boolean(core.text) && !core.figure;
  const wanted = canMake && figureWanted({ stem: core.text, figureText: core.figureText });
  const showField = canMake && (wanted || opened || Boolean(request));

  const make = async () => {
    if (makingFor || !core.text) return;
    setMakingFor(studentCase.id);
    try {
      const { figure, note, next } = await drawOnce(studentCase, 'original',
        {
          caseId: studentCase.id,
          unitLabel,
          // The original has no answer to hide and no choices of its own: the figure follows its words.
          item: { prompt: core.text, box: null, choices: [], answer: { canonical: '' }, figureText: core.figureText, difficulty: 'same', responseKind: 'text-input' },
          originalFigure: null,
        },
        cleanRequest(request),
        lastTry,
      );
      const kept = figure ? checkedFigure(figure) : null;
      if (kept) {
        setLastTry(null);
      } else {
        setLastTry(next ?? { errors: [note || '그림 검사를 통과하지 못했습니다.'] });
        onToast(note || '그림 검사를 통과하지 못해 적용하지 않았습니다.');
      }
    } catch (err) {
      onToast(aiErrorText(err, '그림을 만들지 못했습니다.'));
    } finally {
      setMakingFor(null);
    }
  };

  // Beside the photo the words are what AI read (or, when the teacher wrote them, the problem as an item).
  const headTitle = `${photo ? (readByAi ? 'AI가 읽은 내용' : '문항으로 보기') : '원본 문항'}${from ? ` · ${from}` : ''}`;
  return (
    <div className="stage-problem-card" data-stage-problem="reflect" data-has-photo={photo ? 'true' : undefined}>
      {photo && <ProblemPhoto photo={photo} alt="원본 문제 사진" title="원본 문항 · 처음 올린 사진" />}
      {!hasProblem ? (
        <p className="hint original-photo-only">아직 글로 옮기지 않았어요. 재구성 문항을 만들 때 AI가 이 사진에서 문제를 읽습니다.</p>
      ) : (
        <>
          <div className="stage-problem-head">
            <span className="stage-problem-title">{headTitle}</span>
            {unconfirmed && <span className="stage-problem-badge is-ai">{readByAi ? '확인 전' : 'AI가 사진에서 읽음 · 확인 전'}</span>}
            <div className="stage-problem-actions">
              {core.figure && (
                <>
                  <Button label="그림 편집" variant="secondary" size="lg" icon={<PenLine size={15} />} onClick={() => setEditing(true)} />
                  <Button
                    label="그림 빼기"
                    variant="ghost"
                    size="lg"
                    onClick={() => {
                      setFigure(null);
                      onToast('원본 그림을 뺐습니다. 재구성 문항은 그림 없이 만들어집니다.');
                    }}
                  />
                </>
              )}
            </div>
          </div>
          <ExamItem stem={core.text || '(문제 글 없음)'} figure={core.figure} figurePresentation={core.figurePresentation} figureText={core.figureText} label="원본 문항" />
          {canMake && (
            <div className="variant-figure-tools original-figure-tools" data-figure-state="none" data-figure-wanted={wanted ? 'true' : undefined}>
              {lastTry && !making && (
                <Banner
                  status="warning"
                  title="그림이 검사를 통과하지 못했어요"
                  description={`${lastTry.errors[0] || '문제의 수치와 그림이 맞지 않았습니다.'} 다시 누르면 이 사유를 고쳐 그립니다.`}
                />
              )}
              {wanted && !lastTry && <p className="hint figure-make-hint">원본 문항에 그림이 없어요. 그림을 넣으면 재구성 문항도 그 그림을 따라 그려요.</p>}
              {showField && (
                <FigureRequestField
                  id={fieldId}
                  value={request}
                  onChange={setRequest}
                  inputRef={(el) => {
                    if (el && focusField.current) {
                      focusField.current = false;
                      el.focus();
                    }
                  }}
                />
              )}
              <div className="row variant-figure-actions">
                <Button
                  label={making ? '그림 만드는 중…' : '그림 만들기'}
                  variant={wanted || lastTry ? 'primary' : 'ghost'}
                  size="lg"
                  icon={<Sparkles size={15} />}
                  isLoading={making}
                  onClick={() => void make()}
                />
                {!showField && (
                  <Button
                    label="요청 적기"
                    variant="ghost"
                    size="lg"
                    icon={<MessageSquarePlus size={15} />}
                    onClick={() => {
                      focusField.current = true;
                      setOpened(true);
                    }}
                  />
                )}
              </div>
              <AiProgressBanner
                active={making}
                feature="reconstruct"
                title="AI가 원본 문항의 그림을 만들고 있어요"
                subtitle={cleanRequest(request) ? `요청: ${cleanRequest(request)}` : undefined}
                stageHint="문제에 적힌 수치와 조건에 맞게 그리고, 길이·각도·좌표가 맞는지 검사하고 있어요."
              />
            </div>
          )}
        </>
      )}
      {editing && core.figure && (
        <FigureEditDialog
          figure={core.figure}
          presentation={core.figurePresentation}
          name="원본 문항 그림"
          onClose={() => setEditing(false)}
          onApply={({ figure, presentation }) => {
            const kept = checkedFigure(figure);
            if (!kept) {
              onToast('그림 검사를 통과하지 못해 적용하지 않았습니다.');
              return;
            }
            setFigure(kept, presentation);
            setEditing(false);
            onToast('원본 그림을 고쳤습니다.');
          }}
        />
      )}
    </div>
  );
}
