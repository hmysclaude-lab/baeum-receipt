import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Link2,
  PenLine,
  Send,
  XCircle,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import type { ReconstructedChoice } from '../../types/domain.ts';
import type { FigureSpec } from '../../lib/figure/spec.ts';
import type { LiveItemKey } from '../../lib/live/protocol.ts';
import type { LiveSolutionApi } from '../../lib/live/useLiveSolution.ts';
import { AtiApiError, openAtiForReceipt } from '../../lib/atiApi.ts';
import { FigureView } from '../../lib/figure/FigureView.tsx';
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
  /** Optional plain-text figure fallback displayed when expanded. */
  problemFigureText?: string;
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
}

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
  problemFigureText,
  problemHint,
  sharedNote = false,
  docked = false,
  onDockHeightChange,
  atiToken,
  atiStatus,
  onAtiNavigate,
}: StudentSolutionPadProps) {
  const itemState = live.itemOf(item);
  const strokes = live.strokesOf(item);
  const pages = live.pagesOf(item);
  const remoteCursors = live.cursors.filter((c) => c.item === item);
  const isClosed = live.status === 'closed' || live.status === 'disabled';
  const hasChoices = Boolean(choices && choices.length > 0);
  const isOptionalAnswer = item === 'problem';
  const trimmedProblem = problemText?.trim() ?? '';
  const hasProblemHeader = Boolean(trimmedProblem);
  const hasAti = Boolean(atiToken && atiStatus);

  const [draftText, setDraftText] = useState<string>(itemState.answer?.text ?? '');
  const [focused, setFocused] = useState(false);
  const [justSubmitted, setJustSubmitted] = useState(false);
  const [problemExpanded, setProblemExpanded] = useState(false);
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
  }, [docked, showPadBody, onDockHeightChange, hasChoices, choices?.length, kbState.keyboardOpen]);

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
    live.submit(item);
    setJustSubmitted(true);
    if (submittedTimerRef.current) clearTimeout(submittedTimerRef.current);
    submittedTimerRef.current = setTimeout(() => setJustSubmitted(false), 2600);
  };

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

  const padBody = (
    <>
      {hasProblemHeader && (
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
              <div className="sr-problem-full">
                <MathText text={trimmedProblem} />
              </div>
              {problemFigure && (
                <div className="sr-problem-figure">
                  <FigureView
                    figure={problemFigure}
                    fallbackUrl=""
                    caption={problemFigure.caption || ''}
                  />
                </div>
              )}
              {!problemFigure && problemFigureText && (
                <pre className="sr-problem-figure-text">{problemFigureText}</pre>
              )}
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
        disabled={isClosed}
        ariaLabel={`${liveItemLabel(item)} 풀이 메모장 캔버스`}
      />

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
            {justSubmitted && (
              <span className="sr-answer-sent-pill">제출 완료</span>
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

          {hasChoices && choices ? (
            <div className="live-choices sr-choices" role="radiogroup" aria-label="정답 선택">
              <div className="live-choice-grid sr-choice-grid">
                {choices.map((ch) => {
                  const picked = selectedChoiceId === ch.id;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      role="radio"
                      aria-checked={picked}
                      data-choice-id={ch.id}
                      className={`live-choice-btn sr-choice-btn${picked ? ' is-selected' : ''}`}
                      disabled={isClosed}
                      onClick={() => handleSelectChoice(ch.id)}
                    >
                      <span className="live-choice-num" aria-hidden="true">
                        {picked ? <Check size={14} /> : ch.id}
                      </span>
                      <span className="live-choice-text">
                        <MathText text={ch.text} />
                      </span>
                    </button>
                  );
                })}
              </div>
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

  if (!hasAti) {
    return (
      <section
        className="live-pad-section sr-pad-section"
        data-live-item={item}
        aria-label={`${liveItemLabel(item)} 풀이 메모장`}
      >
        {padBody}
      </section>
    );
  }

  return (
    <section
      className="live-pad-section sr-pad-section sr-has-ati"
      data-live-item={item}
      data-ati-mode={atiStatus}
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
