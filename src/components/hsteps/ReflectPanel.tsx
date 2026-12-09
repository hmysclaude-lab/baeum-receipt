import { useState } from 'react';
import { CalendarClock, Receipt, RefreshCw, Sparkles } from 'lucide-react';
import type {
  CurriculumCoreData,
  CurriculumUnit,
  ReconstructedItem,
  StudentCase,
  VariantDifficulty,
} from '../../types/domain.ts';
import { callReconstructAi, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { createDelayedFollowup } from '../../lib/reviewQueue.ts';
import { SAMPLE_CASE_DATA } from '../../lib/offlineHsteps.ts';
import { verifyCalculationExpr } from '../../lib/math.ts';
import { figureRevealsAnswer } from '../../lib/figure/variantFigureGuard.ts';
import { LineageMap } from '../LineageMap.tsx';
import { MathText } from '../MathText.tsx';
import { FigureView } from '../../lib/figure/FigureView.tsx';
import type { CroppedImageResult } from '../ImageCropModal.tsx';

const DIFF_META: Record<VariantDifficulty, { label: string; desc: string }> = {
  same: { label: '동형 (숫자만 변경)', desc: '핵심 개념·풀이 단계·난이도 동일 유지' },
  similar: { label: '유사 변형', desc: '같은 개념에 조건·질문 방향 변형' },
  harder: { label: '심화 응용', desc: '한 단계 추론·응용을 더한 발전 문항' },
};

export function ReflectPanel({
  core,
  studentCase,
  fallbackPhoto,
  onSelectUnit,
  onUpdateCase,
  onOpenUnitPicker,
  onIssueReceipt,
  onPersonalKeyRequired,
  onToast,
}: {
  core: CurriculumCoreData;
  studentCase: StudentCase;
  fallbackPhoto: CroppedImageResult | null;
  onSelectUnit: (u: CurriculumUnit) => void;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase) => void;
  onOpenUnitPicker: () => void;
  onIssueReceipt: (item: ReconstructedItem) => void;
  onPersonalKeyRequired: (tiers: string[], msg: string) => void;
  onToast: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const unitMap = new Map(core.units.map((u) => [u.id, u]));
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const rf = studentCase.reflect;

  const pullOriginal = () => {
    const p = studentCase.express.problem.trim() || studentCase.scan.problem.trim();
    if (!p) {
      onToast('E(또는 S) 단계에 적힌 문제가 없어요.');
      return;
    }
    onUpdateCase((prev) => ({
      ...prev,
      reflect: { ...prev.reflect, originalProblem: p },
    }));
    onToast('이전 단계의 처음 문제를 가져왔어요.');
  };

  const runReconstruct = async () => {
    if (!curUnit) {
      onToast('먼저 단원을 골라 주세요.');
      onOpenUnitPicker();
      return;
    }
    const orig = rf.originalProblem.trim() || studentCase.express.problem.trim() || studentCase.scan.problem.trim();
    if (!orig && !fallbackPhoto) {
      onToast('처음 문제를 적거나 E·S 단계에 문제/풀이 사진을 넣어 주세요.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const existingSummaries = rf.items.map((it) => `${it.title}: ${it.prompt.slice(0, 90)}`);
      const { original, items, meta } = await callReconstructAi({
        caseId: studentCase.id,
        unitId: studentCase.unitId,
        standardIds: studentCase.standardIds,
        unitLabel: `${curUnit.gradeLabel} ${curUnit.name}`,
        originalProblem: orig,
        diagnosis: studentCase.express.result?.diagnosis,
        correctAnswer: studentCase.express.result?.correctAnswer,
        difficulty: rf.difficulty,
        count: rf.batchCount,
        existingSummaries,
        image: !orig && fallbackPhoto ? { base64: fallbackPhoto.base64, mimeType: fallbackPhoto.mimeType } : null,
      });
      onUpdateCase((prev) => {
        const merged = [...items, ...prev.reflect.items].slice(0, 12);
        return {
          ...prev,
          reflect: {
            ...prev.reflect,
            originalProblem: orig || original,
            items: merged,
            selectedItemId: items[0]?.id || merged[0]?.id || null,
          },
        };
      });
      onToast(`문항 ${items.length}개 재구성 완료 (Tier ${meta.tier} · ${meta.model})`);
    } catch (err) {
      if (err instanceof PersonalKeyRequiredClientError) {
        onPersonalKeyRequired(err.tiersAttempted, err.message);
      } else {
        setError(err instanceof Error ? err.message : '문항 재구성 중 오류가 발생했습니다.');
      }
    } finally {
      setLoading(false);
    }
  };

  const loadSample = () => {
    const samples: ReconstructedItem[] = JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.reconstructed));
    onUpdateCase((prev) => ({
      ...prev,
      unitId: prev.unitId || SAMPLE_CASE_DATA.unitId,
      reflect: {
        ...prev.reflect,
        originalProblem: SAMPLE_CASE_DATA.problem,
        items: samples,
        selectedItemId: samples[0].id,
      },
    }));
    onToast('동형문항 + SVG 그래프 예시 2종을 불러왔어요.');
  };

  const scheduleDelayedCheck = (item: ReconstructedItem) => {
    const alreadyExists = studentCase.followups.some(
      (f) => f.checkpoint === 'delayed_7d' && !f.completedAt && (f.itemId === item.id || f.promptText === item.prompt),
    );
    if (alreadyExists) {
      onToast('이 문항은 이미 1주 후 지연 재확인에 예약되어 있어요.');
      return;
    }
    const fu = createDelayedFollowup(studentCase.id, 'delayed_7d', item.prompt, 7, { itemId: item.id });
    onUpdateCase((prev) => ({
      ...prev,
      followups: [fu, ...prev.followups],
    }));
    onToast('1주 후 지연 재확인 일정에 이 문항을 예약했어요. [기록 · 검토큐]에서 확인할 수 있습니다.');
  };

  const handlePromptChange = (item: ReconstructedItem, nextPrompt: string) => {
    let nextFigureGuardWarning = item.figureGuardWarning ?? null;
    if (item.figure) {
      const leak = figureRevealsAnswer(item.figure, {
        prompt: nextPrompt,
        choices: item.choices,
        answer: item.answer,
      });
      nextFigureGuardWarning = leak ? `정답 노출 경고: ${leak}` : null;
    }
    const nextCheckWarning = verifyCalculationExpr(item.checkExpr, item.answer.canonical, nextPrompt);
    updateItem(item.id, {
      prompt: nextPrompt,
      needsRecheck: true,
      figureGuardWarning: nextFigureGuardWarning,
      checkWarning: nextCheckWarning,
    });
  };

  const handleAnswerChange = (item: ReconstructedItem, nextCanonical: string) => {
    const nextAnswer = { ...item.answer, canonical: nextCanonical };
    const nextCheckWarning = verifyCalculationExpr(item.checkExpr, nextCanonical, item.prompt);
    let nextFigureGuardWarning = item.figureGuardWarning ?? null;
    if (item.figure) {
      const leak = figureRevealsAnswer(item.figure, {
        prompt: item.prompt,
        choices: item.choices,
        answer: nextAnswer,
      });
      nextFigureGuardWarning = leak ? `정답 노출 경고: ${leak}` : null;
    }
    updateItem(item.id, {
      answer: nextAnswer,
      checkWarning: nextCheckWarning,
      figureGuardWarning: nextFigureGuardWarning,
      needsRecheck: false,
    });
  };

  const handleConfirmAndIssue = (item: ReconstructedItem) => {
    const warnings: string[] = [];
    if (item.checkWarning) warnings.push(`• ${item.checkWarning}`);
    if (item.figureGuardWarning) warnings.push(`• ${item.figureGuardWarning}`);
    if (item.needsRecheck) warnings.push('• 문제 본문을 수정했습니다. 정답·도형·힌트 일치 여부를 확인해 주세요.');
    if (warnings.length > 0) {
      const ok = window.confirm(
        `영수증 발급 전 교사 확인이 필요합니다:\n\n${warnings.join('\n')}\n\n내용을 확인했고 학생용 영수증을 발급할까요?`,
      );
      if (!ok) return;
      if (item.needsRecheck) updateItem(item.id, { needsRecheck: false });
    }
    onIssueReceipt(item);
  };

  const updateItem = (id: string, patch: Partial<ReconstructedItem>) => {
    onUpdateCase((prev) => ({
      ...prev,
      reflect: {
        ...prev.reflect,
        items: prev.reflect.items.map((it) => (it.id === id ? { ...it, ...patch } : it)),
      },
    }));
  };

  return (
    <div>
      <div className="stage-banner">
        <div className="stage-banner-icon" style={{ background: 'var(--reflect)' }}>S</div>
        <div>
          <h2>메타인지 성찰 · 배움 지도 & 문항 재구성</h2>
          <p>
            <strong>배움잇다 프로스티드 글래스 배움 지도</strong>로 선행→현재→후속을 조망하고,{' '}
            <strong>Atimath 동형·유사·심화 재구성 엔진</strong>으로 새 문항과 검증된 SVG 도형을 만듭니다.
          </p>
          <span className="pill">H · 재구성 문항의 숫자·정답·도형은 선생님이 최종 확인</span>
        </div>
      </div>

      {/* 1. Reflect 배움 지도 (배움잇다 디자인·기능 흡수) */}
      <div className="card" style={{ padding: 20 }}>
        <h3>
          <span className="step-num">1</span>배움 지도
          <span className="hint">(앞선 배움 → 지금 단원·세부유형 → 다음 배움)</span>
        </h3>
        <LineageMap
          core={core}
          unitId={studentCase.unitId}
          onSelectUnit={onSelectUnit}
          focusedTypeId={rf.focusedTypeId}
          onSelectType={(tid) =>
            onUpdateCase((prev) => ({ ...prev, reflect: { ...prev.reflect, focusedTypeId: tid } }))
          }
        />
      </div>

      {/* 2. Atimath 동형·유사·심화 문항 재구성 엔진 */}
      <div className="card">
        <h3>
          <span className="step-num">2</span>문항 재구성 (동형 · 유사 변형 · 심화 응용)
        </h3>

        <label style={{ fontSize: 13, fontWeight: 750, display: 'block', marginBottom: 6 }}>
          원본 문제 <span className="hint">(비어 있으면 E 단계 풀이 사진 속 문제를 읽어요 · KaTeX $...$ 지원)</span>
        </label>
        <textarea
          rows={2}
          value={rf.originalProblem}
          onChange={(e) =>
            onUpdateCase((prev) => ({
              ...prev,
              reflect: { ...prev.reflect, originalProblem: e.target.value },
            }))
          }
          placeholder="예: (-2/3) ÷ (4/9) 를 계산하시오. 또는 일차함수 y = -2x + 4의 그래프와 두 축으로 둘러싸인 넓이를 구하시오."
        />

        <div className="row" style={{ marginTop: 14, gap: 12, alignItems: 'flex-end' }}>
          <div>
            <div className="hint" style={{ fontWeight: 700, marginBottom: 6 }}>재구성 난이도</div>
            <div className="row" style={{ gap: 6 }}>
              {(['same', 'similar', 'harder'] as VariantDifficulty[]).map((d) => (
                <button
                  key={d}
                  type="button"
                  className={rf.difficulty === d ? 'btn-reflect sm' : 'sm'}
                  onClick={() =>
                    onUpdateCase((prev) => ({ ...prev, reflect: { ...prev.reflect, difficulty: d } }))
                  }
                  title={DIFF_META[d].desc}
                >
                  {DIFF_META[d].label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="hint" style={{ fontWeight: 700, marginBottom: 6 }}>생성 문항 수 (배치)</div>
            <select
              value={rf.batchCount}
              onChange={(e) =>
                onUpdateCase((prev) => ({
                  ...prev,
                  reflect: { ...prev.reflect, batchCount: Number(e.target.value) || 1 },
                }))
              }
              style={{ width: 130, minHeight: 38 }}
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>{n}문항 생성</option>
              ))}
            </select>
          </div>
        </div>

        <div className="row" style={{ marginTop: 14 }}>
          <button type="button" onClick={pullOriginal} disabled={loading}>
            ↓ E/S 처음 문제 가져오기
          </button>
          <button type="button" className="btn-reflect" onClick={runReconstruct} disabled={loading}>
            <Sparkles size={16} />
            {loading ? `재구성 문항 ${rf.batchCount}개 생성 및 도형/답 검산 중…` : `문항 재구성 만들기 (AI)`}
          </button>
          <button type="button" className="ghost" onClick={loadSample} disabled={loading}>
            예시 불러오기 (동형 + SVG 그래프)
          </button>
        </div>

        {error && <div className="notice danger" style={{ marginTop: 12 }}>{error}</div>}

        <div style={{ marginTop: 18 }}>
          {rf.items.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 24, border: '1px dashed var(--line)', borderRadius: 16 }} className="hint">
              원본 문제를 확인하고 <strong>문항 재구성 만들기</strong>를 누르면, 동형·유사·심화 문항과 도형 SVG가 생성됩니다.
            </div>
          ) : (
            rf.items.map((item) => {
              const isSelected = rf.selectedItemId === item.id;
              return (
                <div
                  key={item.id}
                  className={`variant-card ${isSelected ? 'selected' : ''}`}
                  onClick={() =>
                    onUpdateCase((prev) => ({ ...prev, reflect: { ...prev.reflect, selectedItemId: item.id } }))
                  }
                >
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="pill" style={{ background: 'var(--reflect-soft)', color: 'var(--reflect)' }}>
                        {DIFF_META[item.difficulty]?.label || item.difficulty}
                      </span>
                      <span className="pill muted">{item.responseKind}</span>
                      <strong>{item.title}</strong>
                      {item.__sample && <span className="pill warn">예시</span>}
                    </div>
                    {item.modelUsed && (
                      <span className="hint" style={{ fontSize: 11.5 }}>
                        {item.providerTier ? `Tier ${item.providerTier} · ` : ''}{item.modelUsed}
                      </span>
                    )}
                  </div>

                  {/* 문제 본문 (직접 편집 + KaTeX 렌더링) */}
                  <textarea
                    rows={2}
                    value={item.prompt}
                    onChange={(e) => handlePromptChange(item, e.target.value)}
                    style={{ marginBottom: 8 }}
                  />
                  <div style={{ padding: '12px 14px', borderRadius: 12, background: '#f8fafd', fontSize: 15.5, lineHeight: 1.75 }}>
                    <MathText text={item.prompt} />
                  </div>

                  {/* Atimath ati-figure/1 검증된 SVG 도형·그래프 */}
                  {item.figure && (
                    <FigureView
                      figure={item.figure}
                      fallbackUrl=""
                      caption={item.figure.caption || '자동 검증된 수학 도형/그래프 (ati-figure/1)'}
                    />
                  )}
                  {item.figureGuardWarning && (
                    <div className="notice warn" style={{ marginTop: 10, marginBottom: 0 }}>
                      🛡 {item.figureGuardWarning}
                    </div>
                  )}
                  {!item.figure && item.figureText && (
                    <pre style={{ marginTop: 10, padding: 12, borderRadius: 12, background: '#f8fafc', border: '1px solid var(--line)', fontSize: 13 }}>
                      {item.figureText}
                    </pre>
                  )}

                  {/* 객관식 보기 */}
                  {item.choices && item.choices.length > 0 && (
                    <div style={{ marginTop: 10, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8 }}>
                      {item.choices.map((ch) => (
                        <div
                          key={ch.id}
                          style={{
                            padding: '8px 12px',
                            borderRadius: 10,
                            border: `1px solid ${item.answer.choiceId === ch.id ? 'var(--ok)' : 'var(--line)'}`,
                            background: item.answer.choiceId === ch.id ? 'var(--ok-bg)' : '#ffffff',
                            fontSize: 14,
                          }}
                        >
                          <strong>({ch.id})</strong> <MathText text={ch.text} />
                        </div>
                      ))}
                    </div>
                  )}

                  {/* 교사용 정답 · 해설 · 흔한 실수 분석 */}
                  <div className="grid-2" style={{ marginTop: 12, gap: 10 }}>
                    <div className="q-guide" style={{ margin: 0 }}>
                      <div style={{ fontWeight: 800, color: 'var(--ok)', marginBottom: 4 }}>답 (교사용 · 편집 가능)</div>
                      <input
                        type="text"
                        value={item.answer.canonical}
                        onChange={(e) => handleAnswerChange(item, e.target.value)}
                        style={{ minHeight: 36, marginBottom: 6 }}
                      />
                      <div style={{ fontSize: 14 }}><MathText text={item.answer.canonical} /></div>
                      {item.answer.acceptable && item.answer.acceptable.length > 0 && (
                        <div className="hint">동치 답안: {item.answer.acceptable.join(', ')}</div>
                      )}
                      {item.hint && (
                        <div style={{ marginTop: 6 }}>
                          <strong>학생용 힌트:</strong> <MathText text={item.hint} />
                        </div>
                      )}
                    </div>

                    <div className="q-guide" style={{ margin: 0 }}>
                      <div style={{ fontWeight: 800, marginBottom: 4 }}>풀이 단계 & 오답 분석 (교사용)</div>
                      {item.solutionSteps.length > 0 && (
                        <ol style={{ margin: '0 0 6px', paddingLeft: 18 }}>
                          {item.solutionSteps.map((st, si) => (
                            <li key={si}><MathText text={st} /></li>
                          ))}
                        </ol>
                      )}
                      {item.analysis?.strategy && (
                        <div className="hint"><strong>전략:</strong> <MathText text={item.analysis.strategy} /></div>
                      )}
                      {item.analysis?.commonMistake && (
                        <div className="hint"><strong>흔한 실수:</strong> <MathText text={item.analysis.commonMistake} /></div>
                      )}
                    </div>
                  </div>

                  {item.keptCondition && (
                    <div className="hint" style={{ marginTop: 8 }}>✔ 난이도·조건 유지: {item.keptCondition}</div>
                  )}
                  {item.needsRecheck && (
                    <div className="notice warn" style={{ marginTop: 8, marginBottom: 0 }}>
                      ✏ 문제 본문이 수정되었습니다. 정답·검산·그림이 새 문제와 일치하는지 확인해 주세요.
                    </div>
                  )}
                  {item.checkWarning && (
                    <div className="notice warn" style={{ marginTop: 8, marginBottom: 0 }}>⚠ {item.checkWarning}</div>
                  )}

                  <div className="row" style={{ marginTop: 14, justifyContent: 'space-between' }}>
                    <div className="row" style={{ gap: 8 }}>
                      <button type="button" className="btn-reflect" onClick={() => handleConfirmAndIssue(item)}>
                        <Receipt size={15} /> 이 문항으로 영수증 발급 (PNG · QR)
                      </button>
                      <button type="button" className="sm" onClick={() => scheduleDelayedCheck(item)}>
                        <CalendarClock size={14} /> 1주 후 재확인 예약
                      </button>
                    </div>
                    <button type="button" className="sm ghost" onClick={runReconstruct} disabled={loading}>
                      <RefreshCw size={13} /> 다른 숫자로 추가 생성
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
