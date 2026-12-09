import { useMemo, useState } from 'react';
import { CalendarClock, CheckCircle2, Plus, Trash2 } from 'lucide-react';
import type { CurriculumCoreData, HStepsStage, StudentCase, SupportLevel } from '../types/domain.ts';
import { computeReviewReasons, createDelayedFollowup, sortCasesByReviewQueue } from '../lib/reviewQueue.ts';

export function CasesView({
  core,
  cases,
  onOpenCase,
  onCreateNewCase,
  onUpdateCaseById,
  onDeleteCase,
}: {
  core: CurriculumCoreData;
  cases: StudentCase[];
  onOpenCase: (c: StudentCase, stage?: HStepsStage) => void;
  onCreateNewCase: () => void;
  onUpdateCaseById: (id: string, updater: (prev: StudentCase) => StudentCase) => void;
  onDeleteCase: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [reasonFilter, setReasonFilter] = useState<string>('all');
  const [sortMode, setSortMode] = useState<'review' | 'recent'>('review');
  const [expandedFollowupCaseId, setExpandedFollowupCaseId] = useState<string | null>(null);

  const unitMap = useMemo(() => new Map(core.units.map((u) => [u.id, u])), [core]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = sortCasesByReviewQueue(cases, sortMode);
    return sorted.filter((c) => {
      if (q) {
        const u = c.unitId ? unitMap.get(c.unitId) : null;
        const hay = `${c.title} ${c.studentLabel} ${u?.name || ''} ${u?.gradeLabel || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (reasonFilter === 'all') return true;
      const reasons = computeReviewReasons(c);
      if (reasonFilter === '__review__') return reasons.length > 0;
      return reasons.some((r) => r.code === reasonFilter);
    });
  }, [cases, query, reasonFilter, sortMode, unitMap]);

  return (
    <div>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 22 }}>
        <div className="workspace-heading" style={{ margin: 0 }}>
          <span className="workspace-eyebrow">배움잇다 사례 기록 & 검토큐</span>
          <h1>배움의 기록을 이어서 살펴봐요.</h1>
          <p>저장된 상태만으로 검토 우선순위를 계산하며(AI 미호출), 학습 직후와 1주 후 지연 재확인 기록을 누적합니다.</p>
        </div>
        <button type="button" className="primary" onClick={onCreateNewCase}>
          <Plus size={16} /> 새 사례 시작
        </button>
      </div>

      <div className="card" style={{ padding: 18 }}>
        <div className="row" style={{ gap: 10 }}>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="학생 번호/별칭, 단원명, 사례 이름으로 검색"
            style={{ flex: '1 1 240px' }}
          />
          <select
            value={reasonFilter}
            onChange={(e) => setReasonFilter(e.target.value)}
            style={{ width: 220 }}
            aria-label="검토 사유 필터"
          >
            <option value="all">모든 사례 ({cases.length})</option>
            <option value="__review__">검토가 필요한 사례만</option>
            <option value="source_unconfirmed">전사 원문 확인 필요</option>
            <option value="followup_due">1주 후 재확인 시점 도래</option>
            <option value="followup_not_demonstrated">재확인 미숙달 · 보완 필요</option>
            <option value="support_unconfirmed">도움 조건 명시 선택 필요</option>
            <option value="observation_pending">AI 관찰 제안 검토 대기</option>
            <option value="independent_check_needed">도움 후 독립 확인 필요</option>
          </select>
          <select
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value as 'review' | 'recent')}
            style={{ width: 230 }}
            aria-label="정렬 기준"
          >
            <option value="review">검토 우선순위 · 수정 오래된 순</option>
            <option value="recent">최근 수정순</option>
          </select>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', padding: 38 }}>
          <strong style={{ display: 'block', marginBottom: 6 }}>표시할 사례가 없어요.</strong>
          <p className="hint" style={{ margin: 0 }}>새 사례를 시작하거나 예시를 불러와 진단을 기록해 보세요.</p>
        </div>
      ) : (
        filtered.map((c) => {
          const reasons = computeReviewReasons(c);
          const u = c.unitId ? unitMap.get(c.unitId) : null;
          const isOpenFu = expandedFollowupCaseId === c.id;
          return (
            <div key={c.id} className="case-record">
              <div className="case-record-head">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="row" style={{ gap: 8, marginBottom: 4 }}>
                    <strong style={{ fontSize: 16.5 }}>{c.title}</strong>
                    {c.studentLabel && <span className="pill muted">학생 {c.studentLabel}</span>}
                    {u && <span className="pill">{u.gradeLabel} {u.name}</span>}
                    <span className="pill muted">단계: {c.currentStage.toUpperCase()}</span>
                  </div>
                  <div className="hint">
                    마지막 수정 {new Date(c.updatedAt).toLocaleString('ko-KR')} · 재확인 기록 {c.followups.length}건
                  </div>
                </div>

                <div className="row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="sm"
                    onClick={() => setExpandedFollowupCaseId(isOpenFu ? null : c.id)}
                  >
                    <CalendarClock size={14} /> 1주 후 재확인 ({c.followups.length})
                  </button>
                  <button type="button" className="sm primary" onClick={() => onOpenCase(c)}>
                    이어서 보기 →
                  </button>
                  <button
                    type="button"
                    className="sm ghost"
                    onClick={() => {
                      if (window.confirm('이 사례 기록을 삭제할까요?')) onDeleteCase(c.id);
                    }}
                    title="사례 삭제"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>

              {reasons.length > 0 && (
                <div className="row" style={{ marginTop: 12, gap: 6 }}>
                  <span className="hint" style={{ fontSize: 12, fontWeight: 700 }}>검토 사유:</span>
                  {reasons.map((r) => (
                    <button
                      key={r.code}
                      type="button"
                      className="review-reason-btn"
                      onClick={() => {
                        if (r.targetStage === 'followup') setExpandedFollowupCaseId(c.id);
                        else onOpenCase(c, r.targetStage);
                      }}
                    >
                      {r.label} →
                    </button>
                  ))}
                </div>
              )}

              {/* 배움잇다 시점별 재확인 (학습 직후 / 1주 후 지연 재확인 누적 패널) */}
              {isOpenFu && (
                <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--hairline)' }}>
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                    <strong style={{ fontSize: 14 }}>시점별 재확인 기록 (덮어쓰지 않고 누적 보관)</strong>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="sm"
                        onClick={() => {
                          const simPrompt = c.reflect.items[0]?.prompt || c.scan.problem || '핵심 개념 확인 문항';
                          onUpdateCaseById(c.id, (prev) => ({
                            ...prev,
                            followups: [createDelayedFollowup(prev.id, 'immediate', simPrompt, 0), ...prev.followups],
                          }));
                        }}
                      >
                        + 학습 직후 확인 추가
                      </button>
                      <button
                        type="button"
                        className="sm primary"
                        onClick={() => {
                          const simPrompt = c.reflect.items[0]?.prompt || c.scan.problem || '1주 후 독립 재확인 문항';
                          onUpdateCaseById(c.id, (prev) => ({
                            ...prev,
                            followups: [createDelayedFollowup(prev.id, 'delayed_7d', simPrompt, 7), ...prev.followups],
                          }));
                        }}
                      >
                        + 1주 후 지연 재확인 예약
                      </button>
                    </div>
                  </div>

                  {c.followups.length === 0 ? (
                    <p className="hint">아직 예약된 재확인 기록이 없어요. 위 버튼으로 학습 직후 또는 1주 후 독립 재확인을 추가해 보세요.</p>
                  ) : (
                    c.followups.map((fu) => (
                      <div key={fu.id} className="q-card" style={{ marginBottom: 8 }}>
                        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
                          <div className="row" style={{ gap: 6 }}>
                            <span className="pill">
                              {fu.checkpoint === 'delayed_7d' ? '1주 후 지연 재확인' : '학습 직후 확인'}
                            </span>
                            <span className="hint">예정일: {new Date(fu.dueAt).toLocaleDateString('ko-KR')}</span>
                            {fu.completedAt && <span className="pill ok">완료됨</span>}
                          </div>
                          {!fu.completedAt && (
                            <button
                              type="button"
                              className="sm btn-express"
                              onClick={() =>
                                onUpdateCaseById(c.id, (prev) => ({
                                  ...prev,
                                  followups: prev.followups.map((x) =>
                                    x.id === fu.id ? { ...x, completedAt: new Date().toISOString() } : x,
                                  ),
                                }))
                              }
                            >
                              <CheckCircle2 size={13} /> 확인 완료 처리
                            </button>
                          )}
                        </div>
                        <div style={{ fontSize: 13.5, marginBottom: 8 }}><strong>확인 문항:</strong> {fu.promptText}</div>
                        <div className="row" style={{ gap: 8 }}>
                          <input
                            type="text"
                            value={fu.studentResponse}
                            onChange={(e) =>
                              onUpdateCaseById(c.id, (prev) => ({
                                ...prev,
                                followups: prev.followups.map((x) =>
                                  x.id === fu.id ? { ...x, studentResponse: e.target.value } : x,
                                ),
                              }))
                            }
                            placeholder="학생 재확인 응답 기록"
                            style={{ flex: 1, minHeight: 36 }}
                          />
                          <select
                            value={fu.supportLevel}
                            onChange={(e) =>
                              onUpdateCaseById(c.id, (prev) => ({
                                ...prev,
                                followups: prev.followups.map((x) =>
                                  x.id === fu.id ? { ...x, supportLevel: e.target.value as SupportLevel } : x,
                                ),
                              }))
                            }
                            style={{ width: 175, minHeight: 36 }}
                          >
                            <option value="unselected">도움 조건 선택…</option>
                            <option value="independent">도움 없이 독립 수행</option>
                            <option value="hint">힌트 후 수행</option>
                            <option value="worked_example">예시 참고</option>
                            <option value="not_attempted">미시도</option>
                          </select>
                          <select
                            value={fu.observationStatus}
                            onChange={(e) =>
                              onUpdateCaseById(c.id, (prev) => ({
                                ...prev,
                                followups: prev.followups.map((x) =>
                                  x.id === fu.id
                                    ? { ...x, observationStatus: e.target.value as typeof fu.observationStatus }
                                    : x,
                                ),
                              }))
                            }
                            style={{ width: 155, minHeight: 36 }}
                          >
                            <option value="pending">관찰 대기</option>
                            <option value="demonstrated">독립 수행 확인</option>
                            <option value="partial">부분 수행</option>
                            <option value="needs_check">추가 확인 필요</option>
                            <option value="insufficient_evidence">근거 부족</option>
                          </select>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
