import { useState } from 'react';
import { ArrowDown, CalendarClock, Layers, Receipt, RefreshCw } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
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

const DIFF_META: Record<VariantDifficulty, { label: string; short: string; desc: string }> = {
  same: { label: '동형 (숫자만 변경)', short: '동형', desc: '핵심 개념, 풀이 단계, 난이도를 그대로 유지' },
  similar: { label: '유사 변형', short: '유사 변형', desc: '같은 개념에 조건과 질문 방향을 변형' },
  harder: { label: '심화 응용', short: '심화 응용', desc: '한 단계 추론과 응용을 더한 발전 문항' },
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
      onToast('E 또는 S 단계에 적힌 문제가 없습니다.');
      return;
    }
    onUpdateCase((prev) => ({
      ...prev,
      reflect: { ...prev.reflect, originalProblem: p },
    }));
    onToast('이전 단계의 처음 문제를 가져왔습니다.');
  };

  const runReconstruct = async () => {
    if (!curUnit) {
      onToast('먼저 단원을 선택해 주세요.');
      onOpenUnitPicker();
      return;
    }
    const orig = rf.originalProblem.trim() || studentCase.express.problem.trim() || studentCase.scan.problem.trim();
    if (!orig && !fallbackPhoto) {
      onToast('처음 문제를 적거나 E·S 단계에 문제·풀이 사진을 넣어 주세요.');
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
    onToast('동형문항과 SVG 그래프 예시 2종을 불러왔습니다.');
  };

  const scheduleDelayedCheck = (item: ReconstructedItem) => {
    const alreadyExists = studentCase.followups.some(
      (f) => f.checkpoint === 'delayed_7d' && !f.completedAt && (f.itemId === item.id || f.promptText === item.prompt),
    );
    if (alreadyExists) {
      onToast('이 문항은 이미 1주 후 지연 재확인에 예약되어 있습니다.');
      return;
    }
    const fu = createDelayedFollowup(studentCase.id, 'delayed_7d', item.prompt, 7, { itemId: item.id });
    onUpdateCase((prev) => ({
      ...prev,
      followups: [fu, ...prev.followups],
    }));
    onToast('1주 후 지연 재확인 일정에 예약했습니다. 기록·검토큐에서 확인할 수 있습니다.');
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
    });
  };

  const handleConfirmAndIssue = (item: ReconstructedItem) => {
    const warnings: string[] = [];
    if (item.checkWarning) warnings.push(`- ${item.checkWarning}`);
    if (item.figureGuardWarning) warnings.push(`- ${item.figureGuardWarning}`);
    if (item.needsRecheck) warnings.push('- 문제 본문을 수정했습니다. 정답, 검산, 도형 일치 여부를 확인해 주세요.');
    if (warnings.length > 0) {
      const ok = window.confirm(
        `영수증 발급 전 교사 확인이 필요합니다:\n\n${warnings.join('\n')}\n\n내용을 확인했고 학생용 영수증을 발급할까요?`,
      );
      if (!ok) return;
      if (item.needsRecheck) updateItem(item.id, { needsRecheck: false });
    }
    onIssueReceipt(item);
  };

  return (
    <div>
      <div className="stage-banner">
        <div className="stage-banner-icon" aria-hidden="true">S</div>
        <div>
          <h2>메타인지 성찰과 문항 재구성</h2>
          <p>
            배움 지도로 선행·현재·후속 단원을 살피고, 동형·유사·심화 문항과 검증된 SVG 도형을 생성합니다.
          </p>
          <span className="meta-tag">재구성 문항의 숫자, 정답, 도형은 교사가 최종 확인</span>
        </div>
      </div>

      {/* 1. Reflect 배움 지도 */}
      <div className="card" style={{ padding: 18 }}>
        <h3>
          <span className="step-num">1</span>배움 지도
          <span className="hint" style={{ fontWeight: 450 }}>선행, 현재, 후속 단원과 세부유형 연결</span>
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

      {/* 2. 문항 재구성 */}
      <div className="card">
        <h3><span className="step-num">2</span>문항 재구성 (동형 · 유사 변형 · 심화 응용)</h3>

        <label htmlFor="reflect-original-problem" className="field-label">
          원본 문제 <span className="hint">(비어 있으면 E 단계 풀이 사진 속 문제를 사용합니다)</span>
        </label>
        <textarea
          id="reflect-original-problem"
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

        <div className="row" style={{ marginTop: 14, gap: 14, alignItems: 'flex-end' }}>
          <div>
            <div className="field-label">재구성 난이도</div>
            <SegmentedControl
              label="재구성 난이도 선택"
              size="lg"
              value={rf.difficulty}
              onChange={(val) =>
                onUpdateCase((prev) => ({
                  ...prev,
                  reflect: { ...prev.reflect, difficulty: val as VariantDifficulty },
                }))
              }
            >
              {(['same', 'similar', 'harder'] as VariantDifficulty[]).map((d) => (
                <SegmentedControlItem key={d} value={d} label={DIFF_META[d].short} />
              ))}
            </SegmentedControl>
          </div>

          <div style={{ minWidth: 148 }}>
            <label htmlFor="reflect-batch-count" className="field-label">생성 문항 수</label>
            <select
              id="reflect-batch-count"
              value={rf.batchCount}
              onChange={(e) =>
                onUpdateCase((prev) => ({
                  ...prev,
                  reflect: { ...prev.reflect, batchCount: Number(e.target.value) || 1 },
                }))
              }
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>{n}문항 생성</option>
              ))}
            </select>
          </div>
        </div>

        <div className="row" style={{ marginTop: 14 }}>
          <Button
            label="E·S 처음 문제 가져오기"
            variant="secondary"
            size="lg"
            icon={<ArrowDown size={15} />}
            isDisabled={loading}
            onClick={pullOriginal}
          />
          <Button
            label={loading ? `문항 ${rf.batchCount}개 생성 및 검산 중` : '문항 재구성 만들기 (AI)'}
            variant="primary"
            size="lg"
            icon={<Layers size={16} />}
            isLoading={loading}
            onClick={runReconstruct}
          />
          <Button
            label="동형·SVG 예시 불러오기"
            variant="ghost"
            size="lg"
            isDisabled={loading}
            onClick={loadSample}
          />
        </div>

        {error && (
          <div style={{ marginTop: 14 }}>
            <Banner status="error" title="문항 재구성 오류" description={error} />
          </div>
        )}

        <div style={{ marginTop: 18 }}>
          {rf.items.length === 0 ? (
            <EmptyState
              title="아직 재구성된 문항이 없습니다"
              description="원본 문제를 확인하고 문항 재구성 만들기를 누르면 동형·유사·심화 문항과 검증된 SVG 도형이 생성됩니다."
              isCompact
              actions={<Button label="동형·SVG 예시 보기" variant="secondary" size="lg" onClick={loadSample} />}
            />
          ) : (
            rf.items.map((item, idx) => {
              const isSelected = rf.selectedItemId === item.id;
              return (
                <article
                  key={item.id}
                  className={`variant-card ${isSelected ? 'selected' : ''}`}
                >
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <Badge label={DIFF_META[item.difficulty]?.label || item.difficulty} variant="info" />
                      <span className="meta-tag muted">{item.responseKind}</span>
                      <strong>{item.title}</strong>
                      {item.__sample && <Badge label="예시" variant="warning" />}
                    </div>
                    <div className="row" style={{ gap: 8 }}>
                      {item.modelUsed && (
                        <span className="hint" style={{ fontSize: 12 }}>
                          {item.providerTier ? `Tier ${item.providerTier} · ` : ''}{item.modelUsed}
                        </span>
                      )}
                      {!isSelected && (
                        <Button
                          label="선택"
                          variant="ghost"
                          size="lg"
                          onClick={() =>
                            onUpdateCase((prev) => ({
                              ...prev,
                              reflect: { ...prev.reflect, selectedItemId: item.id },
                            }))
                          }
                        />
                      )}
                    </div>
                  </div>

                  <label htmlFor={`variant-prompt-${idx}`} className="field-label">문항 본문 (편집 가능)</label>
                  <textarea
                    id={`variant-prompt-${idx}`}
                    rows={2}
                    value={item.prompt}
                    onChange={(e) => handlePromptChange(item, e.target.value)}
                    style={{ marginBottom: 10 }}
                  />
                  <div style={{ padding: '12px 14px', borderRadius: 'var(--radius-md)', background: 'var(--surface-subtle)', border: '1px solid var(--hairline)', fontSize: 15, lineHeight: 1.72 }}>
                    <MathText text={item.prompt} />
                  </div>

                  {item.figure && (
                    <FigureView
                      figure={item.figure}
                      fallbackUrl=""
                      caption={item.figure.caption || '자동 검증된 수학 도형/그래프 (ati-figure/1)'}
                    />
                  )}
                  {item.figureGuardWarning && (
                    <div style={{ marginTop: 10 }}>
                      <Banner status="warning" title="도형 정답 노출 차단" description={item.figureGuardWarning} />
                    </div>
                  )}
                  {!item.figure && item.figureText && (
                    <pre style={{ marginTop: 10, padding: 12, borderRadius: 'var(--radius-md)', background: 'var(--surface-subtle)', border: '1px solid var(--line)', fontSize: 13 }}>
                      {item.figureText}
                    </pre>
                  )}

                  {item.choices && item.choices.length > 0 && (
                    <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8 }}>
                      {item.choices.map((ch) => (
                        <div
                          key={ch.id}
                          style={{
                            padding: '9px 12px',
                            borderRadius: 'var(--radius-md)',
                            border: `1px solid ${item.answer.choiceId === ch.id ? 'var(--ok)' : 'var(--line)'}`,
                            background: item.answer.choiceId === ch.id ? 'var(--ok-bg)' : 'var(--surface)',
                            fontSize: 14,
                          }}
                        >
                          <strong>({ch.id})</strong> <MathText text={ch.text} />
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="grid-2" style={{ marginTop: 12, gap: 10 }}>
                    <div className="q-guide" style={{ margin: 0 }}>
                      <label htmlFor={`variant-answer-${idx}`} className="field-label" style={{ color: 'var(--ok)' }}>
                        정답 (교사용 · 편집 가능)
                      </label>
                      <input
                        id={`variant-answer-${idx}`}
                        type="text"
                        value={item.answer.canonical}
                        onChange={(e) => handleAnswerChange(item, e.target.value)}
                        style={{ marginBottom: 6 }}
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
                      <div style={{ fontWeight: 750, marginBottom: 6 }}>풀이 단계와 오답 분석 (교사용)</div>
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
                    <div className="hint" style={{ marginTop: 10 }}>
                      <strong>난이도·조건 유지:</strong> {item.keptCondition}
                    </div>
                  )}
                  {item.needsRecheck && (
                    <div style={{ marginTop: 10 }}>
                      <Banner
                        status="warning"
                        title="문항 본문 수정됨"
                        description="정답, 검산식, 도형이 새 문제와 일치하는지 확인해 주세요."
                      />
                    </div>
                  )}
                  {item.checkWarning && (
                    <div style={{ marginTop: 10 }}>
                      <Banner status="warning" title="검산 경고" description={item.checkWarning} />
                    </div>
                  )}

                  <div className="row" style={{ marginTop: 14, justifyContent: 'space-between' }}>
                    <div className="row" style={{ gap: 8 }}>
                      <Button
                        label="이 문항으로 영수증 발급 (PNG · QR)"
                        variant="primary"
                        size="lg"
                        icon={<Receipt size={15} />}
                        onClick={() => handleConfirmAndIssue(item)}
                      />
                      <Button
                        label="1주 후 재확인 예약"
                        variant="secondary"
                        size="lg"
                        icon={<CalendarClock size={15} />}
                        onClick={() => scheduleDelayedCheck(item)}
                      />
                    </div>
                    <Button
                      label="다른 숫자로 추가 생성"
                      variant="ghost"
                      size="lg"
                      icon={<RefreshCw size={14} />}
                      isDisabled={loading}
                      onClick={runReconstruct}
                    />
                  </div>
                </article>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
