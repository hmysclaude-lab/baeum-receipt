import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Link2,
  PenLine,
  RefreshCw,
  Send,
  XCircle,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import type { ReconstructedChoice } from '../../types/domain.ts';
import type { FigureSpec } from '../../lib/figure/spec.ts';
import type { PublicItemIllustration } from '../../lib/illustration/types.ts';
import type { LiveItemKey } from '../../lib/live/protocol.ts';
import type { LiveSolutionApi } from '../../lib/live/useLiveSolution.ts';
import type { PadPaper } from '../../lib/sheet/usePadSheet.ts';
import { AtiApiError, openAtiForReceipt } from '../../lib/atiApi.ts';
import { FigureView } from '../../lib/figure/FigureView.tsx';
import { ExamChoices, ExamItem } from '../exam/ExamItem.tsx';
import type { ExamBox, ExamPoints } from '../../types/domain.ts';
import { AtiButton } from '../AtiButton.tsx';
import { VariantScratchpadCanvas } from '../hsteps/VariantScratchpadCanvas.tsx';
import { MathText } from '../MathText.tsx';
import { formatShortTime, liveItemLabel } from './liveStatus.ts';
import '../../styles/live.css';

export interface StudentSolutionPadProps {
  item: LiveItemKey;
  live: LiveSolutionApi;
  choices?: ReconstructedChoice[];
  /** Problem text pinned as a collapsible header while writing in the pad. */
  problemText?: string;
  /** Optional heading shown in the collapsible problem header. */
  problemHeading?: string;
  /** Optional figure displayed when the collapsible problem header is expanded. */
  problemFigure?: FigureSpec | null;
  /** Optional monochrome textbook illustration displayed when there is no figure. */
  problemIllustration?: PublicItemIllustration | null;
  /** Optional plain-text figure fallback displayed when expanded. */
  problemFigureText?: string;
  /** Label positions from the figure editor (FigureView `presentation`). */
  problemFigurePresentation?: unknown;
  /** (가)(나) conditions or a <보기>, part of the exam item. */
  problemBox?: ExamBox | null;
  /** 배점, shown as [3점]. */
  problemPoints?: ExamPoints | null;
  /** Optional hint displayed inside the expanded problem header. */
  problemHint?: string;
  /** Whether this note is shared with other stages of the same student case. */
  sharedNote?: boolean;
  /** Fix the answer & submit bar to the bottom of the viewport (single-pad receipts). */
  docked?: boolean;
  /** Reports the fixed bottom bar height so the page reserves scroll space beneath the receipt. */
  onDockHeightChange?: (heightPx: number) => void;
  /** Receipt token when ATIMATH 탐구 link is active for this item; omit when ATI link is off. */
  atiToken?: string;
  /** ATIMATH link status ('ready' | 'pending') for this item; omit when ATI link is off. */
  atiStatus?: 'ready' | 'pending';
  /** Called immediately before navigating to ATIMATH so the page can refresh on return. */
  onAtiNavigate?: () => void;
  /**
   * The paper of this slot as `useLivePadSheet` decided it (SHEET-CONTRACT 5.1, 5.10): the item printed on the
   * paper (`sheet`, `preparing`), a placeholder (`loading`), the refresh line (`reload`). Leave it out, or give
   * mode `blank`, for today's pad.
   */
  paper?: PadPaper;
  /**
   * Told before paint whether the pad body is on screen (false while 「여기서 간단히 풀기」 is folded), so the
   * page leaves the item out of the receipt only while the paper that prints it can be seen.
   */
  onBodyShownChange?: (shown: boolean) => void;
}

/** Texts of SHEET-CONTRACT 5.10 and 5.1, in one place for the screen and its tests. */
export const STUDENT_SHEET_TEXT = Object.freeze({
  loading: '풀이 종이를 준비하고 있어요',
  preparing: '문제지를 준비하고 있어요. 곧 쓸 수 있어요.',
  changed: '선생님이 문제를 고쳤어요. 아래 종이에는 처음 받은 문제가 인쇄되어 있어요.',
  changedShow: '고친 문제 보기',
  changedHide: '고친 문제 접기',
  reload: '새 문제지를 보려면 화면을 새로 고쳐 주세요.',
  reloadButton: '새로 고침',
  answerLabel: '답 고르기',
});

/** The pad shows the paper of a sheet (the item printed on it), or keeps its place while that paper is decided. */
export function isSheetLayoutMode(mode: PadPaper['mode']): boolean {
  return mode === 'sheet' || mode === 'preparing' || mode === 'loading';
}

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const ATI_SLOW_MS = 8_000;

function simplePadStorageKey(token: string, item: LiveItemKey): string {
  return `baeum:ati-simple-open:${token.toUpperCase()}:${item}`;
}

function readSimplePadOpen(token: string | undefined, item: LiveItemKey): boolean {
  if (!token || typeof window === 'undefined') return false;
  try {
    return window.sessionStorage.getItem(simplePadStorageKey(token, item)) === '1';
  } catch {
    return false;
  }
}

function writeSimplePadOpen(token: string | undefined, item: LiveItemKey, open: boolean): void {
  if (!token || typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(simplePadStorageKey(token, item), open ? '1' : '0');
  } catch {
    /* sessionStorage unavailable */
  }
}

function computeScratchpadHeight(vw: number, vh: number): number {
  if (vh <= 500) {
    return Math.max(240, Math.min(340, Math.round(vh - 150)));
  }
  if (vw >= 720) {
    return Math.max(460, Math.min(620, Math.round(vh * 0.56)));
  }
  return Math.max(360, Math.min(480, Math.round(vh * 0.52)));
}

function toCompactPreviewText(text: string): string {
  return text.replace(/\$\$/g, '$').replace(/\s+/g, ' ').trim();
}

function readViewportKeyboardState(): { bottomInset: number; keyboardOpen: boolean } {
  if (typeof window === 'undefined') return { bottomInset: 0, keyboardOpen: false };
  const vv = window.visualViewport;
  if (!vv) return { bottomInset: 0, keyboardOpen: false };
  const layoutH = window.innerHeight || document.documentElement.clientHeight || 0;
  if (!layoutH) return { bottomInset: 0, keyboardOpen: false };
  const rawInset = Math.max(0, Math.round(layoutH - (vv.height + vv.offsetTop)));
  const maxSafeInset = Math.max(0, layoutH - 110);
  const bottomInset = rawInset > 4 ? Math.min(rawInset, maxSafeInset) : 0;
  return { bottomInset, keyboardOpen: rawInset > 48 };
}

export function StudentSolutionPad({
  item,
  live,
  choices,
  problemText,
  problemHeading,
  problemFigure,
  problemIllustration,
  problemFigureText,
  problemFigurePresentation,
  problemBox,
  problemPoints,
  problemHint,
  sharedNote = false,
  docked = false,
  onDockHeightChange,
  atiToken,
  atiStatus,
  onAtiNavigate,
  paper,
  onBodyShownChange,
}: StudentSolutionPadProps) {
  const itemState = live.itemOf(item);
  const strokes = live.strokesOf(item);
  const pages = live.pagesOf(item);
  const remoteCursors = live.cursors.filter((c) => c.item === item);
  const isClosed = live.status === 'closed' || live.status === 'disabled';
  // The paper (SHEET-CONTRACT 5.1): without `paper`, or on blank paper, everything below is today's pad.
  const paperMode = paper?.mode ?? 'blank';
  const canWrite = paper ? paper.canWrite : true;
  const onSheet = paperMode === 'sheet' || paperMode === 'preparing';
  const drawnSheet = onSheet ? paper?.sheet ?? null : null;
  // The sheet prints ①~⑤ with their texts; the answer is then chosen with marks only (5.5), from the printed list.
  const printedChoices = drawnSheet?.item.choices ?? [];
  const marksOnly = printedChoices.length > 0;
  const answerChoices = marksOnly ? printedChoices : choices;
  const hasChoices = Boolean(answerChoices && answerChoices.length > 0);
  const isOptionalAnswer = item === 'problem';
  const trimmedProblem = problemText?.trim() ?? '';
  const hasProblemHeader = Boolean(trimmedProblem);
  // The sticky 「문제 보기」 header belongs to blank paper only: a sheet prints the item, and while the paper is
  // being decided (or cannot be drawn) the receipt shows it.
  const showProblemDock = hasProblemHeader && paperMode === 'blank';
  const hasAti = Boolean(atiToken && atiStatus);

  const [draftText, setDraftText] = useState<string>(itemState.answer?.text ?? '');
  const [focused, setFocused] = useState(false);
  const [justSubmitted, setJustSubmitted] = useState(false);
  /** 「제출」을 눌렀을 때의 제출 횟수(아직 모르면 null). 서버의 횟수가 이보다 늘면 제출이 도착한 것이다. */
  const [awaiting, setAwaiting] = useState<{ from: number | null } | null>(null);
  const [problemExpanded, setProblemExpanded] = useState(false);
  const [changedExpanded, setChangedExpanded] = useState(false);
  const [simplePadOpen, setSimplePadOpenState] = useState<boolean>(() =>
    hasAti ? readSimplePadOpen(atiToken, item) : true,
  );
  const [atiPhase, setAtiPhase] = useState<'idle' | 'opening' | 'slow'>('idle');
  const [atiError, setAtiError] = useState<{ message: string; guidance: string } | null>(null);
  const [padHeight, setPadHeight] = useState<number>(() =>
    typeof window === 'undefined' ? 420 : computeScratchpadHeight(window.innerWidth, window.innerHeight),
  );
  const [kbState, setKbState] = useState<{ bottomInset: number; keyboardOpen: boolean }>(readViewportKeyboardState);

  const answerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submittedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const atiSlowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);

  const showPadBody = !hasAti || simplePadOpen;

  // Before paint, so the receipt never shows the item and the sheet together, or neither.
  useIsoLayoutEffect(() => {
    onBodyShownChange?.(showPadBody);
  }, [showPadBody, onBodyShownChange]);

  const setSimplePadOpen = useCallback(
    (next: boolean) => {
      setSimplePadOpenState(next);
      if (hasAti) writeSimplePadOpen(atiToken, item, next);
    },
    [hasAti, atiToken, item],
  );

  // Sync per-receipt/tab expand preference if receipt token or ATI availability changes
  useEffect(() => {
    if (!hasAti) {
      setSimplePadOpenState(true);
      setAtiPhase('idle');
      setAtiError(null);
      return;
    }
    setSimplePadOpenState(readSimplePadOpen(atiToken, item));
  }, [hasAti, atiToken, item]);

  // Reset ATI loading state when returning from ATIMATH via Back button (bfcache pageshow)
  useEffect(() => {
    if (!hasAti || typeof window === 'undefined') return;
    const onPageShow = () => {
      if (atiSlowTimerRef.current) {
        clearTimeout(atiSlowTimerRef.current);
        atiSlowTimerRef.current = null;
      }
      setAtiPhase('idle');
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [hasAti]);

  // Sync incoming server answer into local draft only when the student isn't actively typing
  useEffect(() => {
    if (focused) return;
    setDraftText(itemState.answer?.text ?? '');
  }, [itemState.answer?.text, focused]);

  useEffect(() => {
    return () => {
      if (answerTimerRef.current) clearTimeout(answerTimerRef.current);
      if (submittedTimerRef.current) clearTimeout(submittedTimerRef.current);
      if (atiSlowTimerRef.current) clearTimeout(atiSlowTimerRef.current);
    };
  }, []);

  // Recompute comfortable scratchpad height on viewport resize / orientation change
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncHeight = () => {
      setPadHeight(computeScratchpadHeight(window.innerWidth, window.innerHeight));
    };
    syncHeight();
    window.addEventListener('resize', syncHeight);
    window.addEventListener('orientationchange', syncHeight);
    return () => {
      window.removeEventListener('resize', syncHeight);
      window.removeEventListener('orientationchange', syncHeight);
    };
  }, []);

  // Keep the bottom answer/submit bar above the on-screen keyboard on iOS & Android
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const updateKb = () => {
      const next = readViewportKeyboardState();
      setKbState((prev) =>
        prev.bottomInset === next.bottomInset && prev.keyboardOpen === next.keyboardOpen ? prev : next,
      );
    };
    updateKb();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', updateKb);
    vv?.addEventListener('scroll', updateKb);
    window.addEventListener('resize', updateKb);
    window.addEventListener('orientationchange', updateKb);
    return () => {
      vv?.removeEventListener('resize', updateKb);
      vv?.removeEventListener('scroll', updateKb);
      window.removeEventListener('resize', updateKb);
      window.removeEventListener('orientationchange', updateKb);
    };
  }, []);

  // Measure the fixed bottom dock height so the receipt page reserves clear space beneath it
  useEffect(() => {
    if (!onDockHeightChange) return;
    if (!docked || !showPadBody) {
      onDockHeightChange(0);
      return;
    }
    const el = dockRef.current;
    if (!el) return;
    const report = () => {
      onDockHeightChange(Math.ceil(el.getBoundingClientRect().height));
    };
    report();
    if (typeof ResizeObserver === 'undefined') {
      return () => onDockHeightChange(0);
    }
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => {
      ro.disconnect();
      onDockHeightChange(0);
    };
  }, [docked, showPadBody, onDockHeightChange, hasChoices, answerChoices?.length, marksOnly, paperMode, kbState.keyboardOpen]);

  const selectedChoiceId = itemState.answer?.choiceId ?? '';

  const handleSelectChoice = (choiceId: string) => {
    if (isClosed) return;
    live.setAnswer(item, { choiceId });
  };

  const handleTextChange = (nextText: string) => {
    setDraftText(nextText);
    if (answerTimerRef.current) clearTimeout(answerTimerRef.current);
    answerTimerRef.current = setTimeout(() => {
      live.setAnswer(item, { text: nextText });
    }, 220);
  };

  const flushAnswerNow = () => {
    if (answerTimerRef.current) {
      clearTimeout(answerTimerRef.current);
      answerTimerRef.current = null;
    }
    if (!hasChoices && draftText !== (itemState.answer?.text ?? '')) {
      live.setAnswer(item, { text: draftText });
    }
  };

  const handleSubmit = () => {
    if (isClosed) return;
    flushAnswerNow();
    setJustSubmitted(false);
    setAwaiting((prev) => prev ?? { from: live.state ? itemState.submitCount : null });
    live.submit(item);
  };

  const submitPending = !isClosed && live.isSubmitPending(item);
  const stateKnown = live.state !== null;
  useEffect(() => {
    if (!awaiting) return;
    if (awaiting.from === null && stateKnown && submitPending) setAwaiting({ from: itemState.submitCount });
    if (submitPending) return;
    setAwaiting(null);
    // 거절된 제출도 기다림이 끝나지만 횟수는 늘지 않는다. 이유는 화면 위쪽 안내에 나온다.
    if (itemState.submitCount <= (awaiting.from ?? 0)) return;
    setJustSubmitted(true);
    if (submittedTimerRef.current) clearTimeout(submittedTimerRef.current);
    submittedTimerRef.current = setTimeout(() => setJustSubmitted(false), 2600);
  }, [awaiting, submitPending, stateKnown, itemState.submitCount]);

  const handleOpenAti = async () => {
    if (!atiToken || atiPhase !== 'idle' || isClosed) return;
    setAtiError(null);
    setAtiPhase('opening');
    if (atiSlowTimerRef.current) clearTimeout(atiSlowTimerRef.current);
    atiSlowTimerRef.current = setTimeout(() => {
      setAtiPhase('slow');
    }, ATI_SLOW_MS);

    try {
      const targetUrl = await openAtiForReceipt(atiToken, item);
      if (atiSlowTimerRef.current) {
        clearTimeout(atiSlowTimerRef.current);
        atiSlowTimerRef.current = null;
      }
      if (typeof targetUrl !== 'string' || !/^https?:\/\//i.test(targetUrl)) {
        throw new AtiApiError('ATIMATH 주소를 불러오지 못했어요.', 502);
      }
      // Never log, display, or store targetUrl — it carries the student's entry token after `#`.
      onAtiNavigate?.();
      window.location.assign(targetUrl);
    } catch (err) {
      if (atiSlowTimerRef.current) {
        clearTimeout(atiSlowTimerRef.current);
        atiSlowTimerRef.current = null;
      }
      setAtiPhase('idle');
      if (err instanceof AtiApiError) {
        const guidance =
          err.status === 503 || err.status === 0
            ? '잠시 뒤 다시 눌러 보거나 아래 메모장에서 바로 풀어 주세요.'
            : '선생님께 알려 주시거나 아래 메모장에서 바로 풀어 주세요.';
        setAtiError({ message: err.message, guidance });
      } else {
        setAtiError({
          message: 'ATIMATH를 열지 못했어요.',
          guidance: '잠시 뒤 다시 눌러 보거나 아래 메모장에서 바로 풀어 주세요.',
        });
      }
      // Automatically reveal the built-in memo pad so the student is never blocked
      setSimplePadOpen(true);
    }
  };

  const revealAnswers = Boolean(live.state?.revealAnswers);
  const showResult = revealAnswers && Boolean(itemState.result || itemState.teacherVerdict);

  const autosaveText =
    live.status === 'connecting'
      ? '불러오는 중...'
      : live.status === 'reconnecting'
        ? '재연결 후 자동 저장'
        : live.status === 'fallback'
          ? '저속 모드 자동 저장'
          : '자동 저장됨';

  const submitStatusText = `${autosaveText} · 제출 ${itemState.submitCount}회${
    itemState.submittedAt ? ` (${formatShortTime(itemState.submittedAt)})` : ''
  }`;
  const submitButtonLabel = itemState.submitCount > 0 ? `다시 제출 (${itemState.submitCount}회)` : '제출';
  const dockStyle = { '--sr-kb-offset': `${kbState.bottomInset}px` } as CSSProperties;
  const previewText = hasProblemHeader ? toCompactPreviewText(trimmedProblem) : '';

  const atiButtonLabel =
    atiPhase === 'opening'
      ? 'ATIMATH를 여는 중…'
      : atiPhase === 'slow'
        ? '조금 더 걸리고 있어요'
        : itemState.submitCount > 0
          ? 'ati에서 이어서 보기'
          : 'ati에서 풀기';
  const atiButtonAriaLabel =
    atiPhase === 'opening'
      ? 'ATIMATH 탐구를 여는 중입니다'
      : atiPhase === 'slow'
        ? 'ATIMATH 탐구 연결이 조금 더 걸리고 있습니다'
        : itemState.submitCount > 0
          ? 'ATIMATH 탐구에서 이어서 보기'
          : 'ATIMATH 탐구에서 풀기';

  const simplePadSummary = (() => {
    if (live.status === 'connecting' && !live.state) return '불러오는 중...';
    const parts: string[] = [];
    if (strokes.length > 0) parts.push(`필기 ${strokes.length}획`);
    if (itemState.submitCount > 0) {
      parts.push('제출됨');
    } else if (strokes.length === 0 && (itemState.answer?.text?.trim() || itemState.answer?.choiceId)) {
      parts.push('답 입력됨');
    }
    return parts.length > 0 ? parts.join(' · ') : '작성 전';
  })();

  const resultCard = showResult ? (
    <div
      className={`live-result-card ${
        itemState.teacherVerdict === 'correct' ||
        (itemState.teacherVerdict === null && itemState.result?.correct === true)
          ? 'is-correct'
          : itemState.teacherVerdict === 'wrong' ||
              (itemState.teacherVerdict === null && itemState.result?.correct === false)
            ? 'is-wrong'
            : 'is-neutral'
      }`}
      role="status"
      aria-live="polite"
    >
      <div className="live-result-badges">
        {itemState.result?.correct === true && (
          <span className="live-grade-pill is-correct">
            <CheckCircle2 size={16} aria-hidden="true" />
            자동 채점 ○ 정답이에요
          </span>
        )}
        {itemState.result?.correct === false && (
          <span className="live-grade-pill is-wrong">
            <XCircle size={16} aria-hidden="true" />
            자동 채점 ✕ 다시 확인해 볼까요
          </span>
        )}
        {itemState.teacherVerdict === 'correct' && (
          <span className="live-grade-pill is-correct">
            <CheckCircle2 size={16} aria-hidden="true" />
            선생님 판정 ○ 맞았어요
          </span>
        )}
        {itemState.teacherVerdict === 'wrong' && (
          <span className="live-grade-pill is-wrong">
            <XCircle size={16} aria-hidden="true" />
            선생님 판정 ✕ 다시 살펴봐요
          </span>
        )}
      </div>
      {itemState.result?.expected && (
        <div className="live-result-expected">
          <strong>정답:</strong> <MathText text={itemState.result.expected} />
        </div>
      )}
    </div>
  ) : null;

  const padAriaLabel = `${liveItemLabel(item)} 풀이 메모장 캔버스`;

  /** Today's pad on blank paper: the same element, the same props. */
  const blankCanvas = (
    <VariantScratchpadCanvas
      liveMode
      height={padHeight}
      strokes={strokes}
      onChange={(next) => live.commitStrokes(item, next)}
      isStrokeEditable={live.isEditable}
      pages={pages}
      onAddPage={() => live.addPage(item)}
      remoteCursors={remoteCursors}
      onCursorMove={(x, y) => live.moveCursor(item, x, y)}
      onCursorLeave={live.hideCursor}
      disabled={isClosed || !canWrite}
      ariaLabel={padAriaLabel}
    />
  );

  /** A paper-coloured stand-in of the sheet's size, edge to edge like the pad that replaces it (5.10). */
  const placeholder = (text: string | null) => (
    <div className="sr-sheet-pad" data-sheet-slot={item}>
      <div className="sr-paper-placeholder" data-paper-placeholder={item}>
        <div
          className="sr-paper-placeholder-sheet"
          {...(text ? { role: 'status', 'aria-live': 'polite' as const } : { 'aria-hidden': true })}
        >
          {text}
        </div>
      </div>
    </div>
  );

  const changedNotice =
    paperMode === 'sheet' && paper?.changed ? (
      <div className="sr-sheet-note sr-sheet-changed" data-sheet-changed={item}>
        <p className="sr-sheet-note-text">{STUDENT_SHEET_TEXT.changed}</p>
        {hasProblemHeader && (
          <>
            <button
              type="button"
              className="sr-sheet-changed-toggle"
              aria-expanded={changedExpanded}
              aria-controls={`sr-sheet-changed-body-${item}`}
              onClick={() => setChangedExpanded((prev) => !prev)}
            >
              <span>{changedExpanded ? STUDENT_SHEET_TEXT.changedHide : STUDENT_SHEET_TEXT.changedShow}</span>
              {changedExpanded ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
            </button>
            {changedExpanded && (
              <div id={`sr-sheet-changed-body-${item}`} className="sr-sheet-changed-body">
                {/* The receipt's item as it is now; the paper keeps the one the ink was written on. */}
                <ExamItem
                  compact
                  className="sr-problem-exam"
                  stem={trimmedProblem}
                  points={problemPoints}
                  box={problemBox}
                  figure={problemFigure}
                  figurePresentation={problemFigurePresentation}
                  illustration={problemIllustration}
                  figureText={problemFigureText}
                  choices={choices}
                  label={`고친 ${problemHeading || liveItemLabel(item)}`}
                />
              </div>
            )}
          </>
        )}
      </div>
    ) : null;

  const paperArea = (() => {
    switch (paperMode) {
      case 'loading':
        return placeholder(STUDENT_SHEET_TEXT.loading);
      case 'reload':
        return (
          <div className="sr-sheet-note sr-sheet-reload" role="status" data-sheet-reload={item}>
            <p className="sr-sheet-note-text">{STUDENT_SHEET_TEXT.reload}</p>
            <Button
              label={STUDENT_SHEET_TEXT.reloadButton}
              variant="secondary"
              size="md"
              icon={<RefreshCw size={15} />}
              onClick={() => window.location.reload()}
            />
          </div>
        );
      case 'sheet':
      case 'preparing':
        return (
          <>
            {paperMode === 'preparing' && (
              <p className="sr-sheet-note sr-sheet-preparing" role="status" aria-live="polite" data-sheet-preparing={item}>
                {STUDENT_SHEET_TEXT.preparing}
              </p>
            )}
            {changedNotice}
            {drawnSheet ? (
              <div className="sr-sheet-pad" data-sheet-slot={item}>
                <VariantScratchpadCanvas
                  key={`sheet-${drawnSheet.hash}`}
                  liveMode
                  sheet={drawnSheet}
                  exportName={`${liveItemLabel(item)} 풀이`}
                  strokes={strokes}
                  onChange={(next) => live.commitStrokes(item, next)}
                  isStrokeEditable={live.isEditable}
                  pages={pages}
                  onAddPage={() => live.addPage(item)}
                  remoteCursors={remoteCursors}
                  onCursorMove={(x, y) => live.moveCursor(item, x, y)}
                  onCursorLeave={live.hideCursor}
                  disabled={isClosed || !canWrite}
                  ariaLabel={padAriaLabel}
                />
              </div>
            ) : (
              placeholder(null)
            )}
          </>
        );
      default:
        return blankCanvas;
    }
  })();

  const padBody = (
    <>
      {showProblemDock && (
        <div
          className={`sr-problem-dock${problemExpanded ? ' is-expanded' : ''}`}
          data-problem-dock={item}
          data-expanded={problemExpanded ? 'true' : 'false'}
        >
          <button
            type="button"
            className="sr-problem-toggle"
            data-problem-toggle={item}
            aria-expanded={problemExpanded}
            aria-controls={`sr-problem-body-${item}`}
            onClick={() => setProblemExpanded((prev) => !prev)}
          >
            <span className="sr-problem-tag">{problemHeading || liveItemLabel(item)}</span>
            {!problemExpanded ? (
              <span className="sr-problem-preview">
                <MathText text={previewText} />
              </span>
            ) : (
              <span className="sr-problem-expanded-spacer" aria-hidden="true" />
            )}
            <span className="sr-problem-toggle-cue">
              <span>{problemExpanded ? '접기' : '문제 보기'}</span>
              {problemExpanded ? (
                <ChevronUp size={16} aria-hidden="true" />
              ) : (
                <ChevronDown size={16} aria-hidden="true" />
              )}
            </span>
          </button>

          {problemExpanded && (
            <div
              id={`sr-problem-body-${item}`}
              className="sr-problem-body"
              data-problem-body={item}
            >
              {/* The problem as one exam item (수능 style): stem, box and figure together. */}
              <ExamItem
                compact
                className="sr-problem-exam"
                stem={trimmedProblem}
                points={problemPoints}
                box={problemBox}
                figure={problemFigure}
                figurePresentation={problemFigurePresentation}
                illustration={problemIllustration}
                figureText={problemFigureText}
                choiceMode="none"
                label={problemHeading || liveItemLabel(item)}
              />
              {problemHint && (
                <div className="sr-problem-hint">
                  <strong>실마리:</strong> <MathText text={problemHint} />
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="live-pad-header">
        <div className="live-pad-title-group">
          <strong className="live-pad-title">풀이 메모장</strong>
          {sharedNote && (
            <span className="sr-shared-note-pill" data-shared-note="true">
              <Link2 size={13} aria-hidden="true" />
              <span>다른 단계와 이어 쓰는 노트</span>
            </span>
          )}
          <span className="live-pad-autosave" aria-live="polite">
            <Cloud size={14} aria-hidden="true" />
            {autosaveText}
          </span>
        </div>
        {itemState.submitCount > 0 && (
          <Badge
            label={`제출 ${itemState.submitCount}회${itemState.submittedAt ? ` · ${formatShortTime(itemState.submittedAt)}` : ''}`}
            variant="info"
          />
        )}
      </div>

      {paperArea}

      {!hasAti && resultCard}

      <div
        ref={dockRef}
        className={`live-answer-box sr-answer-bar ${docked ? 'is-fixed-dock' : 'is-sticky-dock'}${
          hasChoices ? ' has-choices' : ''
        }${kbState.keyboardOpen ? ' is-keyboard-open' : ''}`}
        style={dockStyle}
        data-answer-dock={docked ? 'fixed' : 'sticky'}
        data-keyboard-open={kbState.keyboardOpen ? 'true' : 'false'}
      >
        <div className="sr-answer-inner">
          <div className="sr-answer-status-row">
            <span className="sr-answer-status" role="status" aria-live="polite" data-save-status="true">
              <Cloud size={14} aria-hidden="true" />
              <span>{submitStatusText}</span>
            </span>
            {(justSubmitted || submitPending) && (
              <span className={`sr-answer-sent-pill${justSubmitted ? '' : ' is-waiting'}`}>{justSubmitted ? '제출 완료' : '제출을 보내는 중'}</span>
            )}
            {hasChoices && (
              <div className="sr-answer-submit-btn">
                <Button
                  label={submitButtonLabel}
                  variant="primary"
                  size="lg"
                  icon={<Send size={15} />}
                  isDisabled={isClosed}
                  onClick={handleSubmit}
                />
              </div>
            )}
          </div>

          {hasChoices && answerChoices && marksOnly ? (
            <div className="sr-choices sr-marks" data-answer-marks={item}>
              <ExamChoices
                marksOnly
                label={STUDENT_SHEET_TEXT.answerLabel}
                choices={answerChoices}
                selectedId={selectedChoiceId}
                disabled={isClosed}
                onSelect={handleSelectChoice}
              />
            </div>
          ) : hasChoices && answerChoices ? (
            <div className="live-choices sr-choices exam-item is-compact">
              <ExamChoices label="정답 선택" choices={answerChoices} selectedId={selectedChoiceId} disabled={isClosed} onSelect={handleSelectChoice} />
            </div>
          ) : (
            <div className="sr-answer-input-row">
              <div className="live-answer-input-wrap sr-answer-field">
                <label htmlFor={`live-answer-${item}`} className="sr-visually-hidden">
                  {isOptionalAnswer ? '답 입력 (선택)' : '답 입력'}
                </label>
                <input
                  id={`live-answer-${item}`}
                  className="sr-answer-input"
                  type="text"
                  value={draftText}
                  disabled={isClosed}
                  maxLength={300}
                  enterKeyHint="send"
                  placeholder={isOptionalAnswer ? '답 입력 (비워 두고 풀이만 제출 가능)' : '답을 입력해 주세요'}
                  onFocus={() => {
                    setFocused(true);
                    requestAnimationFrame(() => setKbState(readViewportKeyboardState()));
                  }}
                  onBlur={() => {
                    setFocused(false);
                    flushAnswerNow();
                    requestAnimationFrame(() => setKbState(readViewportKeyboardState()));
                  }}
                  onChange={(e) => handleTextChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      handleSubmit();
                    }
                  }}
                />
              </div>
              <div className="sr-answer-submit-btn">
                <Button
                  label={submitButtonLabel}
                  variant="primary"
                  size="lg"
                  icon={<Send size={15} />}
                  isDisabled={isClosed}
                  onClick={handleSubmit}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );

  // Only a pad that prints (or is about to print) the item gets these, so blank paper keeps today's markup.
  const sheetClass = isSheetLayoutMode(paperMode) ? ' has-sheet-pad' : '';
  const paperAttr = paperMode === 'blank' ? undefined : paperMode;

  if (!hasAti) {
    return (
      <section
        className={`live-pad-section sr-pad-section${sheetClass}`}
        data-live-item={item}
        data-paper={paperAttr}
        aria-label={`${liveItemLabel(item)} 풀이 메모장`}
      >
        {padBody}
      </section>
    );
  }

  return (
    <section
      className={`live-pad-section sr-pad-section sr-has-ati${sheetClass}`}
      data-live-item={item}
      data-ati-mode={atiStatus}
      data-paper={paperAttr}
      aria-label={`${liveItemLabel(item)} 풀이 영역`}
    >
      <div className="sr-ati-card" data-ati-card={item}>
        <AtiButton
          label={atiButtonLabel}
          size="primary"
          ariaLabel={atiButtonAriaLabel}
          loading={atiPhase !== 'idle'}
          disabled={isClosed}
          dataItem={item}
          onClick={() => void handleOpenAti()}
        />
        <p className="sr-ati-caption">
          ATIMATH에서 쓴 풀이와 제출은 이 영수증에 자동으로 저장돼요.
        </p>
        {atiError && (
          <div className="sr-ati-error" role="alert" data-ati-error="true">
            <AlertCircle size={16} aria-hidden="true" />
            <span>
              <strong>{atiError.message}</strong> {atiError.guidance}
            </span>
          </div>
        )}
      </div>

      {resultCard}

      <div className="sr-simple-pad-wrap" data-simple-pad-open={simplePadOpen ? 'true' : 'false'}>
        <button
          type="button"
          className="sr-simple-pad-toggle"
          data-simple-pad-toggle={item}
          aria-expanded={simplePadOpen}
          aria-controls={`sr-simple-pad-body-${item}`}
          onClick={() => setSimplePadOpen(!simplePadOpen)}
        >
          <span className="sr-simple-pad-left">
            <PenLine size={16} aria-hidden="true" />
            <span>여기서 간단히 풀기</span>
          </span>
          <span className="sr-simple-pad-right">
            <span className="sr-simple-pad-summary" data-simple-pad-summary={item}>
              {simplePadSummary}
            </span>
            <span className="sr-simple-pad-cue">
              {simplePadOpen ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
            </span>
          </span>
        </button>

        {simplePadOpen && (
          <div id={`sr-simple-pad-body-${item}`} className="sr-simple-pad-body">
            {padBody}
          </div>
        )}
      </div>
    </section>
  );
}
