import { useState } from 'react';
import { ListChecks, Receipt, X } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import type { CurriculumCoreData, StudentCase } from '../../types/domain.ts';
import { callFeedbackAi, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { getCurriculumIndex } from '../../lib/curriculum.ts';
import { splitMathSegments } from '../../lib/math.ts';
import { buildOfflineFeedback, SAMPLE_CASE_DATA, STRATEGIES_CATALOG } from '../../lib/offlineHsteps.ts';
import { EditableMathField } from '../EditableMathField.tsx';
import { HStepsIcon } from '../HStepsIcon.tsx';
import { MathText } from '../MathText.tsx';
import { AiProgressBanner } from './AiProgressBanner.tsx';

function truncateMathSafe(text: string, maxChars = 34): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const segments = splitMathSegments(trimmed);
  let out = '';
  let visibleLen = 0;
  let truncated = false;

  for (const seg of segments) {
    if (seg.kind === 'text') {
      const remain = maxChars - visibleLen;
      if (remain <= 0) {
        truncated = true;
        break;
      }
      if (seg.content.length <= remain) {
        out += seg.content;
        visibleLen += seg.content.length;
      } else {
        out += seg.content.slice(0, remain).trimEnd();
        visibleLen = maxChars;
        truncated = true;
        break;
      }
    } else {
      const estLen = Math.min(8, Math.max(3, seg.content.length));
      if (visibleLen > 0 && visibleLen + estLen > maxChars + 4) {
        truncated = true;
        break;
      }
      out += seg.kind === 'display' ? `$$${seg.content}$$` : `$${seg.content}$`;
      visibleLen += estLen;
    }
  }

  return truncated ? `${out.trimEnd()}...` : out;
}

export function FeedbackPanel({
  core,
  studentCase,
  onUpdateCase,
  onOpenUnitPicker,
  onIssueReceipt,
  onPersonalKeyRequired,
  onGoStage,
  onToast,
}: {
  core: CurriculumCoreData;
  studentCase: StudentCase;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => void;
  onOpenUnitPicker: () => void;
  onIssueReceipt: () => void;
  onPersonalKeyRequired: (tiers: string[], msg: string) => void;
  onGoStage: (stage: 'reflect') => void;
  onToast: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { unitMap } = getCurriculumIndex(core);
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const ex = studentCase.express.result;
  const fb = studentCase.feedback;

  const scanSignals = (studentCase.scan.result?.questions || [])
    .map((q) => {
      const mk = studentCase.scan.marks[q.id];
      if (!mk) return null;
      return { sym: mk === 'o' ? '○' : mk === 's' ? '△' : '✕', mark: mk, text: q.text };
    })
    .filter((x): x is { sym: string; mark: 'o' | 's' | 'x'; text: string } => Boolean(x));

  const supportSummary = [
    ...(studentCase.scan.result?.questions || []),
    ...(ex?.questions || []),
  ]
    .filter((q) => q.studentResponse?.trim())
    .map((q) => `"${q.studentResponse}"(${q.supportLevel || '미선택'})`)
    .join('; ');

  const runFeedbackAi = async () => {
    if (!curUnit) {
      onToast('먼저 단원을 선택해 주세요.');
      onOpenUnitPicker();
      return;
    }
    if (!ex) {
      onToast('먼저 E(사고 드러내기) 단계에서 풀이를 진단해 주세요.');
      return;
    }
    const targetCaseId = studentCase.id;
    setLoading(true);
    setError(null);
    try {
      const { result, meta } = await callFeedbackAi({
        unitLabel: `${curUnit.gradeLabel} ${curUnit.name}`,
        problem: studentCase.express.problem.trim() || studentCase.scan.problem.trim(),
        transcript: ex.transcript,
        diagnosis: ex.diagnosis,
        errorType: ex.errorType,
        remedy: ex.remedy,
        studentAnswer: ex.studentAnswer,
        correctAnswer: ex.correctAnswer,
        memo: studentCase.express.memo,
        scanMarksSummary: scanSignals.map((s) => `[${s.sym}] ${s.text}`).join(' / ') || '기록 없음',
        supportSummary: supportSummary || '기록 없음',
      });
      onUpdateCase((prev) => ({
        ...prev,
        staleStages: prev.staleStages.filter((s) => s !== 'feedback'),
        feedback: { ...prev.feedback, result },
      }), targetCaseId);
      onToast(`맞춤 해결 전략 생성 완료 (Tier ${meta.tier} · ${meta.model})`);
    } catch (err) {
      if (err instanceof PersonalKeyRequiredClientError) {
        onPersonalKeyRequired(err.tiersAttempted, err.message);
      } else {
        setError(err instanceof Error ? err.message : '전략 생성 중 오류가 발생했습니다.');
      }
    } finally {
      setLoading(false);
    }
  };

  const runManual = () => {
    const result = buildOfflineFeedback(core, studentCase.unitId, ex?.errorType);
    onUpdateCase((prev) => ({
      ...prev,
      staleStages: prev.staleStages.filter((s) => s !== 'feedback'),
      feedback: { ...prev.feedback, result },
    }));
    onToast('오류 유형에 맞는 기본 전략을 추가했습니다.');
  };

  const loadSample = () => {
    onUpdateCase((prev) => ({
      ...prev,
      unitId: prev.unitId || SAMPLE_CASE_DATA.unitId,
      feedback: {
        result: JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.feedback)),
        teacherMessage: prev.feedback.teacherMessage || '부호 처리와 약분은 아주 정확했어요. 뒤집을 수만 확인하면 완벽해요.',
      },
    }));
    onToast('맞춤 피드백 예시를 불러왔습니다.');
  };

  const usedNames = new Set((fb.result?.strategies || []).map((s) => s.name));

  return (
    <div>
      <div className="stage-banner">
        <HStepsIcon stage="feedback" size={48} className="stage-banner-hsteps-icon" />
        <div>
          <h2>P · 맞춤 피드백 (Personalized)</h2>
          <p>
            Scan의 출발점 반응(○·△·✕)과 Express 진단을 결합해 학생이 스스로 해결할 수 있는 수학 문제해결 전략을 제안합니다.
          </p>
          <span className="meta-tag">전략 선택과 선생님 한마디는 교사가 최종 확정</span>
        </div>
      </div>

      {studentCase.staleStages.includes('feedback') && (
        <div style={{ marginBottom: 14 }}>
          <Banner
            status="warning"
            title="앞 단계 진단 내용이 변경되었습니다"
            description="Scan 반응 또는 Express 진단이 수정되었습니다. 필요하면 해결 전략을 다시 생성해 최신화해 주세요."
          />
        </div>
      )}

      <div className="card" style={{ background: 'var(--surface-subtle)' }}>
        <div style={{ fontSize: 13.5, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div>
            <strong>E 진단 요약:</strong>{' '}
            {ex ? (
              <>
                <MathText text={ex.diagnosis || '-'} />{' '}
                {ex.errorType && <Badge label={ex.errorType} variant="neutral" />}
              </>
            ) : (
              <span className="hint">E 단계에서 풀이를 진단하면 여기에 자동으로 연결됩니다.</span>
            )}
          </div>
          <div className="row" style={{ gap: 6 }}>
            <strong>S 출발점 반응 연동:</strong>
            {scanSignals.length > 0 ? (
              scanSignals.map((s, i) => (
                <span
                  key={i}
                  className={`meta-tag scan-signal-chip ${
                    s.mark === 'o' ? 'ok' : s.mark === 's' ? 'warn' : 'danger'
                  }`}
                >
                  <span aria-hidden="true">{s.sym}</span>
                  <MathText text={truncateMathSafe(s.text, 34)} />
                </span>
              ))
            ) : (
              <span className="hint">Scan 단계에서 ○·△·✕를 표시하면 P 단계 프롬프트에 자동 반영됩니다.</span>
            )}
          </div>
        </div>
      </div>

      <div className="row hsteps-action-row">
        <Button
          label={loading ? '맞춤 해결 전략 생성 중' : '해결 전략 만들기 (AI)'}
          variant="primary"
          size="lg"
          icon={<ListChecks size={16} />}
          isLoading={loading}
          onClick={runFeedbackAi}
        />
        <Button label="AI 없이 전략 고르기" variant="secondary" size="lg" isDisabled={loading} onClick={runManual} />
        <Button label="예시 불러오기" variant="ghost" size="lg" isDisabled={loading} onClick={loadSample} />
      </div>

      <AiProgressBanner
        active={loading}
        feature="feedback"
        title="AI가 맞춤 해결 전략을 분석 중입니다..."
        stageHint="출발점 반응(○·△·✕)과 Express 진단을 결합해 구체적인 문제해결 전략을 만들고 있습니다. (보통 20~30초, 최대 약 2분 30초)"
      />

      {error && (
        <div className="hsteps-banner-wrap">
          <Banner
            status="error"
            title="전략 생성 오류"
            description={error}
            collapsible={false}
          >
            <HStack gap={2} wrap="wrap" className="hsteps-banner-actions">
              <Button label="다시 시도" variant="primary" size="md" isDisabled={loading} onClick={runFeedbackAi} />
              <Button label="AI 없이 전략 고르기" variant="secondary" size="md" isDisabled={loading} onClick={runManual} />
            </HStack>
          </Banner>
        </div>
      )}

      {!fb.result ? (
        <div className="card">
          <EmptyState
            title="선택된 해결 전략이 아직 없습니다"
            description="E 진단을 바탕으로 해결 전략 만들기를 누르거나, AI 없이 전략 고르기로 바로 선택해 보세요."
            isCompact
            actions={<Button label="기본 전략 넣기" variant="secondary" size="lg" onClick={runManual} />}
          />
        </div>
      ) : (
        <>
          <div className="card">
            <h3>
              <span className="step-num">1</span>맞춤 해결 전략
              <span className="hint" style={{ fontWeight: 450 }}>수정 내용은 영수증에 바로 반영됩니다 (최대 3개)</span>
            </h3>

            {fb.result.strategies.map((st, idx) => (
              <div key={idx} className="strategy-row">
                <div className="step-num strategy-row-num">{idx + 1}</div>
                <div className="strategy-row-fields">
                  <input
                    type="text"
                    aria-label={`전략 ${idx + 1} 이름`}
                    value={st.name}
                    onChange={(e) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        feedback: {
                          ...prev.feedback,
                          result: prev.feedback.result
                            ? {
                                ...prev.feedback.result,
                                strategies: prev.feedback.result.strategies.map((x, i) =>
                                  i === idx ? { ...x, name: e.target.value } : x,
                                ),
                              }
                            : null,
                        },
                      }))
                    }
                    placeholder="전략 이름"
                    className="strategy-name-input"
                  />
                  <EditableMathField
                    label={`전략 ${idx + 1} 적용 방법`}
                    rows={2}
                    value={st.how}
                    onChange={(next) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        feedback: {
                          ...prev.feedback,
                          result: prev.feedback.result
                            ? {
                                ...prev.feedback.result,
                                strategies: prev.feedback.result.strategies.map((x, i) =>
                                  i === idx ? { ...x, how: next } : x,
                                ),
                              }
                            : null,
                        },
                      }))
                    }
                    placeholder="이 문제에 바로 쓰는 방법 한 문장"
                  />
                </div>
                <div className="strategy-row-delete">
                  <Button
                    label={`전략 ${idx + 1} 삭제`}
                    variant="ghost"
                    size="lg"
                    isIconOnly
                    icon={<X size={16} />}
                    onClick={() =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        feedback: {
                          ...prev.feedback,
                          result: prev.feedback.result
                            ? {
                                ...prev.feedback.result,
                                strategies: prev.feedback.result.strategies.filter((_, i) => i !== idx),
                              }
                            : null,
                        },
                      }))
                    }
                  />
                </div>
              </div>
            ))}

            {fb.result.strategies.length < 3 && (
              <div style={{ marginTop: 14 }}>
                <div className="field-label">17종 수학 문제해결 전략 더하기</div>
                <div className="row" style={{ gap: 8 }}>
                  {Object.keys(STRATEGIES_CATALOG)
                    .filter((k) => !usedNames.has(k))
                    .map((k) => (
                      <button
                        key={k}
                        type="button"
                        className="chip-toggle"
                        onClick={() =>
                          onUpdateCase((prev) => ({
                            ...prev,
                            feedback: {
                              ...prev.feedback,
                              result: prev.feedback.result
                                ? {
                                    ...prev.feedback.result,
                                    strategies: [
                                      ...prev.feedback.result.strategies,
                                      { name: k, how: STRATEGIES_CATALOG[k] },
                                    ],
                                  }
                                : null,
                            },
                          }))
                        }
                      >
                        + {k}
                      </button>
                    ))}
                </div>
              </div>
            )}

            <div style={{ marginTop: 18 }}>
              <label htmlFor="feedback-teacher-message" className="field-label">
                선생님 한마디 <span className="hint">(영수증 하단 표시 · 선택)</span>
              </label>
              <textarea
                id="feedback-teacher-message"
                rows={2}
                value={fb.teacherMessage}
                onChange={(e) =>
                  onUpdateCase((prev) => ({
                    ...prev,
                    feedback: { ...prev.feedback, teacherMessage: e.target.value },
                  }))
                }
                placeholder="예: 부호와 약분은 아주 정확해요. 뒤집을 수만 한 번 더 확인해 봐요."
              />
              {fb.teacherMessage.includes('$') && (
                <div className="q-guide" style={{ marginTop: 10 }}>
                  <span className="hint" style={{ display: 'block', marginBottom: 4 }}>수식 미리보기</span>
                  <MathText text={fb.teacherMessage} />
                </div>
              )}
            </div>
          </div>

          <div className="row hsteps-footer-actions">
            <Button
              label="맞춤 피드백 영수증 발급 (PNG · QR)"
              variant="primary"
              size="lg"
              icon={<Receipt size={16} />}
              onClick={onIssueReceipt}
            />
            <Button
              label="다음 단계: 성찰·문항 재구성 (S)"
              variant="secondary"
              size="lg"
              onClick={() => onGoStage('reflect')}
            />
          </div>
        </>
      )}
    </div>
  );
}
