import { useEffect, useMemo, useState } from 'react';
import { Check, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import type {
  ReconstructedChoice,
  ReconstructedItem,
  VariantDifficulty,
  VariantResponseKind,
} from '../../types/domain.ts';
import { verifyCalculationDetailed, verifyCalculationExpr } from '../../lib/math.ts';
import { figureRevealsAnswer } from '../../lib/figure/variantFigureGuard.ts';
import { FigureView } from '../../lib/figure/FigureView.tsx';
import { MathText } from '../MathText.tsx';

export interface VariantAuthorEditorProps {
  item: ReconstructedItem;
  onChange: (patch: Partial<ReconstructedItem>) => void;
  onDone: () => void;
  onDelete: () => void;
}

const DIFF_OPTIONS: ReadonlyArray<{ value: VariantDifficulty; label: string }> = [
  { value: 'same', label: '같은 난이도' },
  { value: 'similar', label: '유사 변형' },
  { value: 'harder', label: '조금 어렵게' },
];

const RESPONSE_KIND_OPTIONS: ReadonlyArray<{ value: VariantResponseKind; label: string }> = [
  { value: 'multiple-choice', label: '객관식' },
  { value: 'math-input', label: '수식 입력' },
  { value: 'text-input', label: '단답형' },
  { value: 'essay', label: '서술형' },
];

const MIN_CHOICES = 2;
const MAX_CHOICES = 5;
const MAX_STEPS = 8;

function MathPreviewBox({ text, label }: { text: string; label?: string }) {
  return (
    <div
      className="variant-author-preview"
      style={{
        marginTop: 6,
        padding: '10px 12px',
        borderRadius: 'var(--radius-md)',
        background: 'var(--surface-subtle)',
        border: '1px solid var(--hairline)',
        fontSize: 14.5,
        lineHeight: 1.68,
        color: 'var(--ink)',
      }}
    >
      {label && (
        <div className="hint" style={{ fontSize: 11.5, fontWeight: 700, marginBottom: 4 }}>
          {label}
        </div>
      )}
      {text.trim() ? <MathText text={text} /> : <span className="hint">내용을 입력하면 수식 미리보기가 표시됩니다.</span>}
    </div>
  );
}

export function VariantAuthorEditor({
  item,
  onChange,
  onDone,
  onDelete,
}: VariantAuthorEditorProps) {
  const [acceptableDraft, setAcceptableDraft] = useState<string>((item.answer.acceptable || []).join(', '));

  useEffect(() => {
    setAcceptableDraft((item.answer.acceptable || []).join(', '));
  }, [item.id]);

  const choices = item.choices || [];
  const steps = item.solutionSteps || [];

  const checkResult = useMemo(
    () => verifyCalculationDetailed(item.checkExpr, item.answer.canonical, item.prompt),
    [item.checkExpr, item.answer.canonical, item.prompt],
  );

  const liveFigureLeak = useMemo(() => {
    if (!item.figure) return null;
    return figureRevealsAnswer(item.figure, {
      prompt: item.prompt,
      choices: item.choices,
      answer: item.answer,
    });
  }, [item.figure, item.prompt, item.choices, item.answer]);

  const emitWithGuards = (patch: Partial<ReconstructedItem>, markPromptRecheck = false) => {
    const nextPrompt = patch.prompt !== undefined ? patch.prompt : item.prompt;
    const nextChoices = patch.choices !== undefined ? patch.choices : item.choices;
    const nextAnswer = patch.answer !== undefined ? patch.answer : item.answer;
    const nextCheckExpr = patch.checkExpr !== undefined ? patch.checkExpr : item.checkExpr;

    const nextCheckWarning = verifyCalculationExpr(nextCheckExpr, nextAnswer.canonical, nextPrompt);
    let nextFigureGuardWarning = item.figureGuardWarning ?? null;
    if (item.figure) {
      const leak = figureRevealsAnswer(item.figure, {
        prompt: nextPrompt,
        choices: nextChoices,
        answer: nextAnswer,
      });
      nextFigureGuardWarning = leak ? `정답 노출 경고: ${leak}` : null;
    }

    onChange({
      ...patch,
      checkWarning: nextCheckWarning,
      figureGuardWarning: nextFigureGuardWarning,
      ...(markPromptRecheck ? { needsRecheck: true } : {}),
    });
  };

  const handleResponseKindChange = (nextKind: VariantResponseKind) => {
    if (nextKind === 'multiple-choice') {
      const nextChoices: ReconstructedChoice[] =
        choices.length >= MIN_CHOICES
          ? choices.slice(0, MAX_CHOICES)
          : [
              { id: '1', text: choices[0]?.text || '' },
              { id: '2', text: choices[1]?.text || '' },
              { id: '3', text: '' },
              { id: '4', text: '' },
            ];
      const validChoiceId = nextChoices.some((c) => c.id === item.answer.choiceId)
        ? item.answer.choiceId
        : nextChoices[0].id;
      emitWithGuards({
        responseKind: nextKind,
        choices: nextChoices,
        answer: { ...item.answer, choiceId: validChoiceId },
      });
      return;
    }
    emitWithGuards({ responseKind: nextKind });
  };

  const handleChoiceTextChange = (choiceId: string, text: string) => {
    const prevChoice = choices.find((c) => c.id === choiceId);
    const nextChoices = choices.map((c) => (c.id === choiceId ? { ...c, text } : c));
    const shouldSyncCanonical =
      item.answer.choiceId === choiceId &&
      (!item.answer.canonical.trim() || item.answer.canonical === (prevChoice?.text || ''));
    emitWithGuards({
      choices: nextChoices,
      ...(shouldSyncCanonical ? { answer: { ...item.answer, canonical: text } } : {}),
    });
  };

  const handlePickCorrectChoice = (choiceId: string) => {
    const prevChoice = choices.find((c) => c.id === item.answer.choiceId);
    const picked = choices.find((c) => c.id === choiceId);
    const shouldSyncCanonical =
      Boolean(picked?.text.trim()) &&
      (!item.answer.canonical.trim() || item.answer.canonical === (prevChoice?.text || ''));
    emitWithGuards({
      answer: {
        ...item.answer,
        choiceId,
        ...(shouldSyncCanonical && picked ? { canonical: picked.text } : {}),
      },
    });
  };

  const handleAddChoice = () => {
    if (choices.length >= MAX_CHOICES) return;
    const usedIds = new Set(choices.map((c) => c.id));
    let nextNum = choices.length + 1;
    while (usedIds.has(String(nextNum))) nextNum += 1;
    const nextChoices = [...choices, { id: String(nextNum), text: '' }];
    emitWithGuards({ choices: nextChoices });
  };

  const handleRemoveChoice = (choiceId: string) => {
    if (choices.length <= MIN_CHOICES) return;
    const nextChoices = choices.filter((c) => c.id !== choiceId);
    const nextChoiceId =
      item.answer.choiceId === choiceId ? nextChoices[0]?.id || '' : item.answer.choiceId;
    emitWithGuards({
      choices: nextChoices,
      answer: { ...item.answer, choiceId: nextChoiceId },
    });
  };

  const handleAcceptableChange = (raw: string) => {
    setAcceptableDraft(raw);
    const parsed = raw
      .split(',')
      .map((token) => token.trim())
      .filter(Boolean);
    emitWithGuards({
      answer: { ...item.answer, acceptable: parsed },
    });
  };

  const handleStepChange = (index: number, value: string) => {
    const next = steps.map((s, idx) => (idx === index ? value : s));
    onChange({ solutionSteps: next });
  };

  const handleAddStep = () => {
    if (steps.length >= MAX_STEPS) return;
    onChange({ solutionSteps: [...steps, ''] });
  };

  const handleRemoveStep = (index: number) => {
    onChange({ solutionSteps: steps.filter((_, idx) => idx !== index) });
  };

  const handleDeleteClick = () => {
    const ok = window.confirm(`「${item.title || '이 문항'}」을 삭제할까요? 삭제한 문항과 필기 기록은 복구되지 않습니다.`);
    if (ok) onDelete();
  };

  return (
    <div
      className="variant-author-editor"
      style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
    >
      {/* 1. 기본 메타정보 */}
      <section className="variant-author-section">
        <div className="grid-2" style={{ gap: 12 }}>
          <div>
            <label htmlFor={`author-title-${item.id}`} className="field-label">
              문항 제목
            </label>
            <input
              id={`author-title-${item.id}`}
              type="text"
              value={item.title}
              maxLength={80}
              placeholder="예: 유리수의 나눗셈 (동형)"
              onChange={(e) => onChange({ title: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor={`author-concept-${item.id}`} className="field-label">
              핵심 개념 태그
            </label>
            <input
              id={`author-concept-${item.id}`}
              type="text"
              value={item.conceptTag}
              maxLength={60}
              placeholder="예: 유리수의 나눗셈 · 역수"
              onChange={(e) => onChange({ conceptTag: e.target.value })}
            />
          </div>
        </div>

        <div className="row" style={{ marginTop: 12, gap: 14, alignItems: 'flex-end' }}>
          <div>
            <div className="field-label">난이도</div>
            <SegmentedControl
              label="문항 난이도 선택"
              size="lg"
              value={item.difficulty}
              onChange={(val) => onChange({ difficulty: val as VariantDifficulty })}
            >
              {DIFF_OPTIONS.map((opt) => (
                <SegmentedControlItem key={opt.value} value={opt.value} label={opt.label} />
              ))}
            </SegmentedControl>
          </div>

          <div style={{ minWidth: 180 }}>
            <label htmlFor={`author-kind-${item.id}`} className="field-label">
              문항 형식
            </label>
            <select
              id={`author-kind-${item.id}`}
              value={item.responseKind}
              onChange={(e) => handleResponseKindChange(e.target.value as VariantResponseKind)}
            >
              {RESPONSE_KIND_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* 2. 문항 본문 + 실시간 수식 미리보기 */}
      <section className="variant-author-section">
        <label htmlFor={`author-prompt-${item.id}`} className="field-label">
          문항 본문 <span className="hint">(수식은 $...$ 또는 $$...$$ 로 감싸 입력하세요)</span>
        </label>
        <textarea
          id={`author-prompt-${item.id}`}
          rows={3}
          value={item.prompt}
          placeholder="예: $(-\\frac{4}{5}) \\div \\frac{8}{15}$ 를 계산하시오."
          onChange={(e) => emitWithGuards({ prompt: e.target.value }, true)}
        />
        <MathPreviewBox text={item.prompt} label="본문 수식 미리보기" />
      </section>

      {/* 2-b. 도형 정답 노출 자동 가드 */}
      {item.figure && (
        <section className="variant-author-section">
          {liveFigureLeak ? (
            <Banner
              status="warning"
              title="도형 정답 노출 경고"
              description={`현재 연결된 도형에서 정답 노출이 감지되었습니다: ${liveFigureLeak} 본문, 보기 또는 정답을 수정하거나 학생용 영수증 발급 전 도형을 확인해 주세요.`}
            />
          ) : (
            <Banner
              status="info"
              title="도형 정답 노출 자동 검사 통과"
              description="연결된 수학 도형/그래프에 정답이 직접 드러나지 않았습니다. 본문이나 정답을 변경하면 자동으로 다시 검사합니다."
            />
          )}
          <div style={{ marginTop: 10 }}>
            <FigureView
              figure={item.figure}
              fallbackUrl=""
              caption={item.figure.caption || '자동 검증된 수학 도형/그래프 (ati-figure/1)'}
            />
          </div>
        </section>
      )}

      {/* 3. 객관식 보기 편집 (responseKind === 'multiple-choice') */}
      {item.responseKind === 'multiple-choice' && (
        <section
          className="variant-author-section variant-author-choices"
          style={{
            padding: 14,
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--line)',
            background: 'var(--surface-subtle)',
          }}
        >
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
            <div>
              <div className="field-label" style={{ marginBottom: 2 }}>
                객관식 보기 ({choices.length}/{MAX_CHOICES})
              </div>
              <span className="hint">정답 보기를 선택한 뒤 보기 내용을 편집하세요 (최소 2개, 최대 5개).</span>
            </div>
            <Button
              label="보기 추가"
              variant="secondary"
              size="md"
              icon={<Plus size={15} />}
              isDisabled={choices.length >= MAX_CHOICES}
              onClick={handleAddChoice}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {choices.map((ch, idx) => {
              const isCorrect = item.answer.choiceId === ch.id;
              return (
                <div
                  key={ch.id}
                  className="variant-author-choice-row"
                  style={{
                    padding: 10,
                    borderRadius: 'var(--radius-md)',
                    border: `1px solid ${isCorrect ? 'var(--ok)' : 'var(--line)'}`,
                    background: isCorrect ? 'var(--ok-bg)' : 'var(--surface)',
                  }}
                >
                  <div className="row" style={{ alignItems: 'center', gap: 8 }}>
                    <button
                      type="button"
                      className={`chip-toggle${isCorrect ? ' status-ok' : ''}`}
                      aria-pressed={isCorrect}
                      aria-label={`보기 ${idx + 1}을 정답으로 지정`}
                      onClick={() => handlePickCorrectChoice(ch.id)}
                      style={{ minWidth: 88, flexShrink: 0 }}
                    >
                      {isCorrect && <Check size={14} aria-hidden="true" />}
                      <span>{isCorrect ? `정답 ${idx + 1}` : `보기 ${idx + 1}`}</span>
                    </button>

                    <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                      <input
                        type="text"
                        aria-label={`보기 ${idx + 1} 내용`}
                        value={ch.text}
                        placeholder={`보기 ${idx + 1} 내용 (예: $-\\frac{3}{2}$)`}
                        onChange={(e) => handleChoiceTextChange(ch.id, e.target.value)}
                      />
                    </div>

                    <Button
                      label={`보기 ${idx + 1} 삭제`}
                      variant="ghost"
                      size="md"
                      isIconOnly
                      icon={<Trash2 size={15} />}
                      isDisabled={choices.length <= MIN_CHOICES}
                      onClick={() => handleRemoveChoice(ch.id)}
                    />
                  </div>
                  {ch.text.includes('$') && (
                    <div
                      style={{
                        marginTop: 6,
                        padding: '6px 10px',
                        borderRadius: 'var(--radius-sm)',
                        background: 'var(--surface)',
                        border: '1px solid var(--hairline)',
                        fontSize: 14,
                      }}
                    >
                      <MathText text={ch.text} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 4. 정답, 인정 답안, 검산식 */}
      <section
        className="variant-author-section q-guide"
        style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <strong style={{ color: 'var(--ok)', fontSize: 14.5 }}>정답 및 자동 검산 (교사용)</strong>
          {checkResult.status === 'match' && <Badge label="검산 일치" variant="success" />}
          {checkResult.status === 'mismatch' && <Badge label="경고: 검산 불일치" variant="error" />}
          {checkResult.status === 'unverifiable' && <Badge label="경고: 수동 확인 필요" variant="warning" />}
        </div>

        <div className="grid-2" style={{ gap: 12 }}>
          <div>
            <label htmlFor={`author-canonical-${item.id}`} className="field-label">
              대표 정답 (canonical)
            </label>
            <input
              id={`author-canonical-${item.id}`}
              type="text"
              value={item.answer.canonical}
              placeholder="예: $-\\frac{3}{2}$"
              onChange={(e) =>
                emitWithGuards({
                  answer: { ...item.answer, canonical: e.target.value },
                })
              }
            />
            {item.answer.canonical.trim() && (
              <MathPreviewBox text={item.answer.canonical} label="대표 정답 미리보기" />
            )}
          </div>

          <div>
            <label htmlFor={`author-acceptable-${item.id}`} className="field-label">
              동치·인정 답안 <span className="hint">(쉼표로 구분)</span>
            </label>
            <input
              id={`author-acceptable-${item.id}`}
              type="text"
              value={acceptableDraft}
              placeholder="예: -3/2, -1.5, -1과 1/2"
              onChange={(e) => handleAcceptableChange(e.target.value)}
            />
            <div className="hint" style={{ marginTop: 4 }}>
              자동 채점은 유리수 동치 비교(분수·소수·대분수)와 인정 답안을 모두 확인합니다.
            </div>
          </div>
        </div>

        <div>
          <label htmlFor={`author-checkexpr-${item.id}`} className="field-label">
            검산식 (checkExpr) <span className="hint">(사칙연산과 괄호만 사용, 예: (-4/5)/(8/15))</span>
          </label>
          <input
            id={`author-checkexpr-${item.id}`}
            type="text"
            value={item.checkExpr || ''}
            placeholder="예: (-4/5)/(8/15)"
            onChange={(e) => emitWithGuards({ checkExpr: e.target.value })}
          />
          {checkResult.warning && (
            <div style={{ marginTop: 8 }}>
              <Banner status="warning" title="검산 경고" description={checkResult.warning} />
            </div>
          )}
        </div>
      </section>

      {/* 5. 힌트, 전략, 자주 하는 실수 */}
      <section className="variant-author-section" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>
          <label htmlFor={`author-hint-${item.id}`} className="field-label">
            학생용 힌트 <span className="hint">(정답 수치를 직접 적지 마세요)</span>
          </label>
          <textarea
            id={`author-hint-${item.id}`}
            rows={2}
            value={item.hint}
            placeholder="학생이 첫 식을 세울 수 있도록 방향만 안내해 주세요."
            onChange={(e) => onChange({ hint: e.target.value })}
          />
          {item.hint.includes('$') && <MathPreviewBox text={item.hint} label="힌트 수식 미리보기" />}
        </div>

        <div className="grid-2" style={{ gap: 12 }}>
          <div>
            <label htmlFor={`author-strategy-${item.id}`} className="field-label">
              해결 전략
            </label>
            <textarea
              id={`author-strategy-${item.id}`}
              rows={2}
              value={item.analysis?.strategy || ''}
              placeholder="이 유형을 해결할 때 먼저 확인해야 할 핵심 전략"
              onChange={(e) =>
                onChange({
                  analysis: {
                    strategy: e.target.value,
                    commonMistake: item.analysis?.commonMistake || '',
                  },
                })
              }
            />
            {(item.analysis?.strategy || '').includes('$') && (
              <MathPreviewBox text={item.analysis.strategy} label="해결 전략 수식 미리보기" />
            )}
          </div>

          <div>
            <label htmlFor={`author-mistake-${item.id}`} className="field-label">
              자주 하는 실수
            </label>
            <textarea
              id={`author-mistake-${item.id}`}
              rows={2}
              value={item.analysis?.commonMistake || ''}
              placeholder="학생들이 흔히 겪는 오개념이나 계산 실수"
              onChange={(e) =>
                onChange({
                  analysis: {
                    strategy: item.analysis?.strategy || '',
                    commonMistake: e.target.value,
                  },
                })
              }
            />
            {(item.analysis?.commonMistake || '').includes('$') && (
              <MathPreviewBox text={item.analysis.commonMistake} label="자주 하는 실수 수식 미리보기" />
            )}
          </div>
        </div>
      </section>

      {/* 6. 단계별 풀이 */}
      <section className="variant-author-section variant-author-steps">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <div className="field-label" style={{ marginBottom: 0 }}>
            단계별 풀이 ({steps.length}/{MAX_STEPS})
          </div>
          <Button
            label="풀이 단계 추가"
            variant="secondary"
            size="md"
            icon={<Plus size={15} />}
            isDisabled={steps.length >= MAX_STEPS}
            onClick={handleAddStep}
          />
        </div>

        {steps.length === 0 ? (
          <div className="hint">아직 등록된 풀이 단계가 없습니다. 단계 추가를 눌러 순서를 적어 주세요.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {steps.map((step, idx) => (
              <div key={idx} className="variant-author-step-row">
                <div className="row" style={{ alignItems: 'center', gap: 8 }}>
                  <span className="step-num">{idx + 1}</span>
                  <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                    <input
                      type="text"
                      aria-label={`풀이 ${idx + 1}단계`}
                      value={step}
                      placeholder={`${idx + 1}단계 풀이 내용`}
                      onChange={(e) => handleStepChange(idx, e.target.value)}
                    />
                  </div>
                  <Button
                    label={`풀이 ${idx + 1}단계 삭제`}
                    variant="ghost"
                    size="md"
                    isIconOnly
                    icon={<Trash2 size={15} />}
                    onClick={() => handleRemoveStep(idx)}
                  />
                </div>
                {step.includes('$') && (
                  <div
                    style={{
                      marginTop: 5,
                      marginLeft: 32,
                      padding: '6px 10px',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--hairline)',
                      fontSize: 13.5,
                    }}
                  >
                    <MathText text={step} />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 7. 해설 */}
      <section className="variant-author-section">
        <label htmlFor={`author-explanation-${item.id}`} className="field-label">
          종합 해설
        </label>
        <textarea
          id={`author-explanation-${item.id}`}
          rows={3}
          value={item.explanation}
          placeholder="전체 풀이 흐름과 핵심 개념을 정리해 주세요."
          onChange={(e) => onChange({ explanation: e.target.value })}
        />
        {item.explanation.includes('$') && <MathPreviewBox text={item.explanation} label="해설 수식 미리보기" />}
      </section>

      {/* 8. 유지 조건 (선택) */}
      <section className="variant-author-section">
        <label htmlFor={`author-kept-${item.id}`} className="field-label">
          난이도·조건 유지 메모 <span className="hint">(선택)</span>
        </label>
        <input
          id={`author-kept-${item.id}`}
          type="text"
          value={item.keptCondition || ''}
          placeholder="예: 음수÷양수, 교차 약분 가능, 가분수 정답 유지"
          onChange={(e) => onChange({ keptCondition: e.target.value })}
        />
      </section>

      {/* 9. 하단 완료 / 삭제 버튼 */}
      <div
        className="variant-author-footer row"
        style={{
          justifyContent: 'space-between',
          paddingTop: 12,
          borderTop: '1px solid var(--hairline)',
        }}
      >
        <Button
          label="문항 삭제"
          variant="destructive"
          size="lg"
          icon={<Trash2 size={15} />}
          onClick={handleDeleteClick}
        />
        <Button
          label="편집 완료"
          variant="primary"
          size="lg"
          icon={<Check size={16} />}
          onClick={onDone}
        />
      </div>
    </div>
  );
}
