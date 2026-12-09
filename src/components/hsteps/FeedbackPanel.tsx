import { useState } from 'react';
import { Receipt, Sparkles } from 'lucide-react';
import type { CurriculumCoreData, StudentCase } from '../../types/domain.ts';
import { callFeedbackAi, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { buildOfflineFeedback, SAMPLE_CASE_DATA, STRATEGIES_CATALOG } from '../../lib/offlineHsteps.ts';
import { MathText } from '../MathText.tsx';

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
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase) => void;
  onOpenUnitPicker: () => void;
  onIssueReceipt: () => void;
  onPersonalKeyRequired: (tiers: string[], msg: string) => void;
  onGoStage: (stage: 'reflect') => void;
  onToast: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const unitMap = new Map(core.units.map((u) => [u.id, u]));
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const ex = studentCase.express.result;
  const fb = studentCase.feedback;

  // Scan ○△✕ 반응 요약 (기존 zippy-sprite에서 누락됐던 Scan -> P 연동 복원!)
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
      onToast('먼저 단원을 골라 주세요.');
      onOpenUnitPicker();
      return;
    }
    if (!ex) {
      onToast('먼저 E(사고 드러내기) 단계에서 풀이를 진단해 주세요.');
      return;
    }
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
      }));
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
    onToast('오류 유형에 맞는 기본 전략을 넣었어요.');
  };

  const loadSample = () => {
    onUpdateCase((prev) => ({
      ...prev,
      unitId: prev.unitId || SAMPLE_CASE_DATA.unitId,
      feedback: {
        result: JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.feedback)),
        teacherMessage: prev.feedback.teacherMessage || '부호 처리와 약분은 아주 정확했어요. 뒤집을 수만 확인하면 완벽해요!',
      },
    }));
    onToast('맞춤 피드백 예시를 불러왔어요.');
  };

  const usedNames = new Set((fb.result?.strategies || []).map((s) => s.name));

  return (
    <div>
      <div className="stage-banner">
        <div className="stage-banner-icon" style={{ background: 'var(--feedback)' }}>P</div>
        <div>
          <h2>맞춤 피드백 · Personalized feedback</h2>
          <p>Scan의 출발점 반응(○△✕)과 Express 진단을 결합해 학생이 스스로 해결할 수 있는 <strong>수학 문제해결 전략</strong>을 제안합니다.</p>
          <span className="pill">H · 전략 고르기와 따뜻한 한마디는 선생님이</span>
        </div>
      </div>

      {studentCase.staleStages.includes('feedback') && (
        <div className="notice warn">
          앞 단계(Scan 반응 또는 Express 진단)가 변경되었습니다. 필요하면 해결 전략을 다시 생성해 최신화해 주세요.
        </div>
      )}

      <div className="card" style={{ background: '#f8fafd' }}>
        <div style={{ fontSize: 13.5, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div>
            <strong>E 진단 요약:</strong>{' '}
            {ex ? (
              <>
                <MathText text={ex.diagnosis || '-'} />{' '}
                {ex.errorType && <span className="pill muted">{ex.errorType}</span>}
              </>
            ) : (
              <span className="hint">E 단계에서 풀이를 진단하면 여기에 자동으로 연결됩니다.</span>
            )}
          </div>
          <div>
            <strong>S 출발점 반응(○△✕) 연동:</strong>{' '}
            {scanSignals.length > 0 ? (
              scanSignals.map((s, i) => (
                <span key={i} className={`pill ${s.mark === 'o' ? 'ok' : s.mark === 's' ? 'warn' : 'danger'}`} style={{ marginRight: 6 }}>
                  {s.sym} {s.text.slice(0, 22)}
                </span>
              ))
            ) : (
              <span className="hint">Scan 단계에서 ○△✕를 체크하면 P 단계 프롬프트에 자동 반영됩니다.</span>
            )}
          </div>
        </div>
      </div>

      <div className="row" style={{ marginBottom: 16 }}>
        <button type="button" className="btn-feedback" onClick={runFeedbackAi} disabled={loading}>
          <Sparkles size={16} />
          {loading ? '맞춤 해결 전략 만드는 중…' : '해결 전략 만들기 (AI)'}
        </button>
        <button type="button" onClick={runManual} disabled={loading}>
          AI 없이 전략 고르기
        </button>
        <button type="button" className="ghost" onClick={loadSample} disabled={loading}>
          예시 불러오기
        </button>
      </div>

      {error && <div className="notice danger">{error}</div>}

      {!fb.result ? (
        <div className="card" style={{ textAlign: 'center', padding: 34 }}>
          <p className="hint" style={{ margin: 0 }}>
            E 진단을 바탕으로 <strong>해결 전략 만들기</strong>를 누르거나, <strong>AI 없이 전략 고르기</strong>로 바로 선택해 보세요.
          </p>
        </div>
      ) : (
        <>
          <div className="card">
            <h3>
              <span className="step-num">1</span>맞춤 해결 전략
              <span className="hint">(고쳐 쓰면 그대로 영수증에 반영 · 최대 3개)</span>
            </h3>

            {fb.result.strategies.map((st, idx) => (
              <div
                key={idx}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '32px minmax(0, 1fr) auto',
                  gap: 10,
                  alignItems: 'start',
                  padding: 14,
                  borderRadius: 16,
                  border: '1px solid var(--line)',
                  marginBottom: 10,
                }}
              >
                <div className="step-num" style={{ background: 'var(--feedback-soft)', color: 'var(--feedback)', marginTop: 6 }}>
                  {idx + 1}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <input
                    type="text"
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
                    style={{ fontWeight: 700 }}
                  />
                  <textarea
                    rows={2}
                    value={st.how}
                    onChange={(e) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        feedback: {
                          ...prev.feedback,
                          result: prev.feedback.result
                            ? {
                                ...prev.feedback.result,
                                strategies: prev.feedback.result.strategies.map((x, i) =>
                                  i === idx ? { ...x, how: e.target.value } : x,
                                ),
                              }
                            : null,
                        },
                      }))
                    }
                    placeholder="이 문제에 바로 쓰는 방법 한 문장"
                  />
                </div>
                <button
                  type="button"
                  className="sm ghost"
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
                >
                  ×
                </button>
              </div>
            ))}

            {fb.result.strategies.length < 3 && (
              <div style={{ marginTop: 12 }}>
                <div className="hint" style={{ marginBottom: 6 }}>17종 수학 문제해결 전략 더하기</div>
                <div className="row" style={{ gap: 6 }}>
                  {Object.keys(STRATEGIES_CATALOG)
                    .filter((k) => !usedNames.has(k))
                    .map((k) => (
                      <button
                        key={k}
                        type="button"
                        className="sm"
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
              <label style={{ fontSize: 13, fontWeight: 750, display: 'block', marginBottom: 6 }}>
                선생님 한마디 <span className="hint">(영수증 하단에 표시 · 선택)</span>
              </label>
              <textarea
                rows={2}
                value={fb.teacherMessage}
                onChange={(e) =>
                  onUpdateCase((prev) => ({
                    ...prev,
                    feedback: { ...prev.feedback, teacherMessage: e.target.value },
                  }))
                }
                placeholder="예: 부호와 약분은 아주 정확해요. 뒤집을 수만 한 번 더 확인해 봐요!"
              />
            </div>
          </div>

          <div className="row" style={{ justifyContent: 'space-between', marginTop: 6 }}>
            <button type="button" className="btn-feedback" onClick={onIssueReceipt}>
              <Receipt size={16} /> 맞춤 피드백 영수증 발급 (PNG · QR 링크)
            </button>
            <button type="button" onClick={() => onGoStage('reflect')}>
              다음 단계: S 메타인지 성찰 & 문항 재구성 →
            </button>
          </div>
        </>
      )}
    </div>
  );
}
