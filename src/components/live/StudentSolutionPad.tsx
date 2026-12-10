import { useEffect, useRef, useState } from 'react';
import { Check, CheckCircle2, Cloud, Send, XCircle } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import type { ReconstructedChoice } from '../../types/domain.ts';
import type { LiveItemKey } from '../../lib/live/protocol.ts';
import type { LiveSolutionApi } from '../../lib/live/useLiveSolution.ts';
import { VariantScratchpadCanvas } from '../hsteps/VariantScratchpadCanvas.tsx';
import { MathText } from '../MathText.tsx';
import { formatShortTime, liveItemLabel } from './liveStatus.ts';
import '../../styles/live.css';

export interface StudentSolutionPadProps {
  item: LiveItemKey;
  live: LiveSolutionApi;
  choices?: ReconstructedChoice[];
}

export function StudentSolutionPad({ item, live, choices }: StudentSolutionPadProps) {
  const itemState = live.itemOf(item);
  const strokes = live.strokesOf(item);
  const pages = live.pagesOf(item);
  const remoteCursors = live.cursors.filter((c) => c.item === item);
  const isClosed = live.status === 'closed' || live.status === 'disabled';
  const hasChoices = Boolean(choices && choices.length > 0);
  const isOptionalAnswer = item === 'problem';

  const [draftText, setDraftText] = useState<string>(itemState.answer?.text ?? '');
  const [focused, setFocused] = useState(false);
  const [justSubmitted, setJustSubmitted] = useState(false);
  const answerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submittedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync incoming server answer into local draft only when the student isn't actively typing
  useEffect(() => {
    if (focused) return;
    setDraftText(itemState.answer?.text ?? '');
  }, [itemState.answer?.text, focused]);

  useEffect(() => {
    return () => {
      if (answerTimerRef.current) clearTimeout(answerTimerRef.current);
      if (submittedTimerRef.current) clearTimeout(submittedTimerRef.current);
    };
  }, []);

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

  const revealAnswers = Boolean(live.state?.revealAnswers);
  const showResult = revealAnswers && Boolean(itemState.result || itemState.teacherVerdict);

  return (
    <section
      className="live-pad-section"
      data-live-item={item}
      aria-label={`${liveItemLabel(item)} 풀이 메모장`}
    >
      <div className="live-pad-header">
        <div className="live-pad-title-group">
          <strong className="live-pad-title">풀이 메모장</strong>
          <span className="live-pad-autosave" aria-live="polite">
            <Cloud size={14} aria-hidden="true" />
            {live.status === 'connecting'
              ? '불러오는 중...'
              : live.status === 'reconnecting'
                ? '재연결 후 자동 저장'
                : live.status === 'fallback'
                  ? '저속 모드 자동 저장'
                  : '자동 저장됨'}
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

      <div className="live-answer-box">
        {hasChoices && choices ? (
          <div className="live-choices" role="radiogroup" aria-label="정답 선택">
            <div className="live-answer-label">정답을 골라 주세요</div>
            <div className="live-choice-grid">
              {choices.map((ch) => {
                const picked = selectedChoiceId === ch.id;
                return (
                  <button
                    key={ch.id}
                    type="button"
                    role="radio"
                    aria-checked={picked}
                    data-choice-id={ch.id}
                    className={`live-choice-btn${picked ? ' is-selected' : ''}`}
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
          <div className="live-answer-input-wrap">
            <label htmlFor={`live-answer-${item}`} className="live-answer-label">
              {isOptionalAnswer ? '답 입력 (선택)' : '답 입력'}
            </label>
            <input
              id={`live-answer-${item}`}
              type="text"
              value={draftText}
              disabled={isClosed}
              maxLength={300}
              placeholder={isOptionalAnswer ? '답을 적을 수 있어요 (비워 두고 풀이만 제출해도 돼요)' : '답을 입력해 주세요'}
              onFocus={() => setFocused(true)}
              onBlur={() => {
                setFocused(false);
                flushAnswerNow();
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
        )}

        <div className="live-submit-row">
          <div className="live-submit-meta">
            {justSubmitted
              ? '제출을 보냈어요. 수정 후 다시 제출할 수도 있어요.'
              : itemState.submitCount > 0
                ? `제출 ${itemState.submitCount}회 완료 · 수정 후 다시 제출할 수 있어요.`
                : '풀이 과정을 쓰고 답을 확인한 뒤 제출해 주세요.'}
          </div>
          <Button
            label={itemState.submitCount > 0 ? `다시 제출 (${itemState.submitCount}회)` : '제출'}
            variant="primary"
            size="lg"
            icon={<Send size={15} />}
            isDisabled={isClosed}
            onClick={handleSubmit}
          />
        </div>
      </div>

      {showResult && (
        <div
          className={`live-result-card ${
            itemState.teacherVerdict === 'correct' || (itemState.teacherVerdict === null && itemState.result?.correct === true)
              ? 'is-correct'
              : itemState.teacherVerdict === 'wrong' || (itemState.teacherVerdict === null && itemState.result?.correct === false)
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
      )}
    </section>
  );
}
