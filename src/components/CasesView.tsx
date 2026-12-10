import { useMemo, useState } from 'react';
import { CalendarClock, CheckCircle2, Eye, Link2, NotebookPen, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import type { CurriculumCoreData, HStepsStage, StudentCase, SupportLevel } from '../types/domain.ts';
import type { SubmissionSummary } from '../lib/liveApi.ts';
import { computeReviewReasons, createDelayedFollowup, sortCasesByReviewQueue } from '../lib/reviewQueue.ts';
import { MathText } from './MathText.tsx';
import { formatShortDateTime } from './live/liveStatus.ts';
import {
  computeSharedNoteLabel,
  sortReceiptsByStage,
  stageTabLabel,
  submissionNeedsReviewCount,
  submissionStatusBadge,
} from './live/CaseSolutionsView.tsx';
import '../styles/live.css';

export function CasesView({
  core,
  cases,
  submissions = [],
  onOpenCase,
  onOpenCaseSolutions,
  onOpenLiveSolution,
  onCreateNewCase,
  onUpdateCaseById,
  onDeleteCase,
}: {
  core: CurriculumCoreData;
  cases: StudentCase[];
  submissions?: SubmissionSummary[];
  onOpenCase: (c: StudentCase, stage?: HStepsStage) => void;
  onOpenCaseSolutions?: (c: StudentCase, initialReceiptId?: string) => void;
  onOpenLiveSolution?: (receiptId: string, summary: SubmissionSummary) => void;
  onCreateNewCase: () => void;
  onUpdateCaseById: (id: string, updater: (prev: StudentCase) => StudentCase) => void;
  onDeleteCase: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [reasonFilter, setReasonFilter] = useState<string>('all');
  const [sortMode, setSortMode] = useState<'review' | 'recent'>('review');
  const [expandedFollowupCaseId, setExpandedFollowupCaseId] = useState<string | null>(null);

  const unitMap = useMemo(() => new Map(core.units.map((u) => [u.id, u])), [core]);
  const receiptsByCaseId = useMemo(() => {
    const map = new Map<string, SubmissionSummary[]>();
    for (const s of submissions) {
      if (!s.caseId || !s.memoEnabled || !s.shareEnabled) continue;
      const list = map.get(s.caseId) ?? [];
      list.push(s);
      map.set(s.caseId, list);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, sortReceiptsByStage(list));
    }
    return map;
  }, [submissions]);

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
    <section aria-labelledby="cases-heading">
      <div className="cases-header-row">
        <div className="workspace-heading" style={{ margin: 0 }}>
          <h1 id="cases-heading">사례 기록과 검토큐</h1>
          <p>저장된 상태만으로 검토 우선순위를 계산하며(AI 미호출), 학습 직후와 1주 후 지연 재확인 기록을 누적합니다.</p>
        </div>
        <Button
          label="새 사례 시작"
          variant="primary"
          size="lg"
          icon={<Plus size={16} />}
          onClick={onCreateNewCase}
        />
      </div>

      <div className="card" style={{ padding: 16 }}>
        <div className="case-filters">
          <div>
            <label htmlFor="cases-search" className="field-label">사례 검색</label>
            <input
              id="cases-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="학생 번호·별칭, 단원명, 사례 이름"
            />
          </div>
          <div>
            <label htmlFor="cases-reason-filter" className="field-label">검토 상태</label>
            <select
              id="cases-reason-filter"
              value={reasonFilter}
              onChange={(e) => setReasonFilter(e.target.value)}
            >
              <option value="all">모든 사례 ({cases.length})</option>
              <option value="__review__">검토가 필요한 사례만</option>
              <option value="source_unconfirmed">전사 원문 확인 필요</option>
              <option value="followup_due">1주 후 재확인 시점 도래</option>
              <option value="followup_not_demonstrated">재확인 미숙달 보완 필요</option>
              <option value="support_unconfirmed">도움 조건 선택 필요</option>
              <option value="observation_pending">AI 관찰 제안 검토 대기</option>
              <option value="evidence_stale">풀이 수정 후 근거 재확인 필요</option>
              <option value="independent_check_needed">도움 후 독립 확인 필요</option>
            </select>
          </div>
          <div>
            <label htmlFor="cases-sort-mode" className="field-label">정렬 기준</label>
            <select
              id="cases-sort-mode"
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as 'review' | 'recent')}
            >
              <option value="review">검토 우선순위 · 수정 오래된 순</option>
              <option value="recent">최근 수정순</option>
            </select>
          </div>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="card">
          <EmptyState
            title="조건에 맞는 사례가 없습니다"
            description="검색어나 필터를 초기화하거나 새 사례를 시작해 보세요."
            actions={
              <Button label="새 사례 시작" variant="primary" size="lg" onClick={onCreateNewCase} />
            }
          />
        </div>
      ) : (
        filtered.map((c) => {
          const reasons = computeReviewReasons(c);
          const u = c.unitId ? unitMap.get(c.unitId) : null;
          const isOpenFu = expandedFollowupCaseId === c.id;
          const caseReceipts = receiptsByCaseId.get(c.id) ?? [];
          return (
            <article key={c.id} className="case-record">
              <div className="case-record-head">
                <div className="case-record-info">
                  <div className="row" style={{ gap: 8, marginBottom: 6 }}>
                    <h2 className="case-record-title">{c.title}</h2>
                    {c.studentLabel && <span className="meta-tag muted">학생 {c.studentLabel}</span>}
                    {u && <span className="meta-tag">{u.gradeLabel} {u.name}</span>}
                    <span className="meta-tag muted">단계 {c.currentStage.toUpperCase()}</span>
                  </div>
                  <div className="hint">
                    마지막 수정 {new Date(c.updatedAt).toLocaleString('ko-KR')} · 재확인 기록 {c.followups.length}건
                  </div>
                </div>

                <div className="case-record-actions">
                  {caseReceipts.length > 0 && onOpenCaseSolutions && (
                    <Button
                      label={`학생 풀이 (${caseReceipts.length})`}
                      variant="secondary"
                      size="lg"
                      icon={<NotebookPen size={15} />}
                      onClick={() => onOpenCaseSolutions(c)}
                    />
                  )}
                  <Button
                    label={`1주 후 재확인 (${c.followups.length})`}
                    variant="secondary"
                    size="lg"
                    icon={<CalendarClock size={15} />}
                    onClick={() => setExpandedFollowupCaseId(isOpenFu ? null : c.id)}
                  />
                  <Button
                    label="이어서 보기"
                    variant="primary"
                    size="lg"
                    onClick={() => onOpenCase(c)}
                  />
                  <Button
                    label="사례 삭제"
                    variant="ghost"
                    size="lg"
                    isIconOnly
                    icon={<Trash2 size={16} />}
                    onClick={() => {
                      if (window.confirm('이 사례 기록을 삭제할까요?')) onDeleteCase(c.id);
                    }}
                  />
                </div>
              </div>

              {reasons.length > 0 && (
                <div className="row" style={{ marginTop: 12, gap: 8 }}>
                  <span className="hint" style={{ fontSize: 12.5, fontWeight: 700 }}>바로 확인:</span>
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
                      {r.label}
                    </button>
                  ))}
                </div>
              )}

              {caseReceipts.length > 0 && (onOpenCaseSolutions || onOpenLiveSolution) && (
                <div className="case-receipts-strip">
                  <div className="case-receipts-head">
                    <div className="case-receipts-head-meta">
                      <span className="case-receipts-title">
                        학생 풀이 영수증 ({caseReceipts.length})
                      </span>
                      {(() => {
                        const reviewCnt = caseReceipts.reduce(
                          (acc, r) => acc + submissionNeedsReviewCount(r),
                          0,
                        );
                        return reviewCnt > 0 ? (
                          <Badge label={`확인 필요 ${reviewCnt}`} variant="warning" />
                        ) : null;
                      })()}
                    </div>
                    {onOpenCaseSolutions && (
                      <Button
                        label="단계 탭으로 보기"
                        variant="secondary"
                        size="sm"
                        icon={<NotebookPen size={14} />}
                        onClick={() => onOpenCaseSolutions(c)}
                      />
                    )}
                  </div>
                  <div className="case-receipts-list">
                    {caseReceipts.map((r) => {
                      const status = submissionStatusBadge(r);
                      const sharedLabel = computeSharedNoteLabel(r, caseReceipts);
                      return (
                        <div key={r.receiptId} className="case-receipt-item">
                          <div className="case-receipt-meta">
                            <span className="meta-tag">{stageTabLabel(r.stage)}</span>
                            <strong>{r.serialNo}</strong>
                            <span className="hint">{formatShortDateTime(r.createdAt)}</span>
                            <Badge label={status.label} variant={status.variant} />
                            {sharedLabel && (
                              <span className="shared-note-pill is-compact">
                                <Link2 size={11} aria-hidden="true" />
                                <span>{sharedLabel}</span>
                              </span>
                            )}
                          </div>
                          <Button
                            label="학생 풀이 보기"
                            variant="secondary"
                            size="md"
                            icon={<Eye size={14} />}
                            onClick={() => {
                              if (onOpenCaseSolutions) onOpenCaseSolutions(c, r.receiptId);
                              else onOpenLiveSolution?.(r.receiptId, r);
                            }}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {isOpenFu && (
                <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--hairline)' }}>
                  <div className="cases-followup-head">
                    <strong style={{ fontSize: 14.5 }}>시점별 재확인 기록 (덮어쓰지 않고 누적 보관)</strong>
                    <div className="row" style={{ gap: 8 }}>
                      <Button
                        label="학습 직후 확인 추가"
                        variant="secondary"
                        size="lg"
                        onClick={() => {
                          const simPrompt = c.reflect.items[0]?.prompt || c.scan.problem || '핵심 개념 확인 문항';
                          onUpdateCaseById(c.id, (prev) => ({
                            ...prev,
                            followups: [createDelayedFollowup(prev.id, 'immediate', simPrompt, 0), ...prev.followups],
                          }));
                        }}
                      />
                      <Button
                        label="1주 후 지연 재확인 예약"
                        variant="primary"
                        size="lg"
                        onClick={() => {
                          const simPrompt = c.reflect.items[0]?.prompt || c.scan.problem || '1주 후 독립 재확인 문항';
                          onUpdateCaseById(c.id, (prev) => ({
                            ...prev,
                            followups: [createDelayedFollowup(prev.id, 'delayed_7d', simPrompt, 7), ...prev.followups],
                          }));
                        }}
                      />
                    </div>
                  </div>

                  {c.followups.length === 0 ? (
                    <p className="hint">아직 예약된 재확인 기록이 없습니다. 위 버튼으로 학습 직후 또는 1주 후 독립 재확인을 추가해 보세요.</p>
                  ) : (
                    c.followups.map((fu) => (
                      <div key={fu.id} className="q-card" style={{ marginBottom: 10 }}>
                        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                          <div className="row" style={{ gap: 8 }}>
                            <Badge
                              label={fu.checkpoint === 'delayed_7d' ? '1주 후 지연 재확인' : '학습 직후 확인'}
                              variant="info"
                            />
                            <span className="hint">예정일: {new Date(fu.dueAt).toLocaleDateString('ko-KR')}</span>
                            {fu.completedAt && <Badge label="완료됨" variant="success" />}
                          </div>
                          {!fu.completedAt && (
                            <Button
                              label="확인 완료 처리"
                              variant="primary"
                              size="lg"
                              icon={<CheckCircle2 size={15} />}
                              onClick={() =>
                                onUpdateCaseById(c.id, (prev) => ({
                                  ...prev,
                                  followups: prev.followups.map((x) =>
                                    x.id === fu.id ? { ...x, completedAt: new Date().toISOString() } : x,
                                  ),
                                }))
                              }
                            />
                          )}
                        </div>
                        <div style={{ fontSize: 13.5, marginBottom: 10 }}>
                          <strong>확인 문항:</strong> <MathText text={fu.promptText} />
                        </div>
                        <div className="followup-grid">
                          <input
                            type="text"
                            aria-label="학생 재확인 응답"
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
                          />
                          <select
                            aria-label="재확인 도움 조건"
                            value={fu.supportLevel}
                            onChange={(e) =>
                              onUpdateCaseById(c.id, (prev) => ({
                                ...prev,
                                followups: prev.followups.map((x) =>
                                  x.id === fu.id ? { ...x, supportLevel: e.target.value as SupportLevel } : x,
                                ),
                              }))
                            }
                          >
                            <option value="unselected">도움 조건 선택</option>
                            <option value="independent">도움 없이 독립 수행</option>
                            <option value="hint">힌트 후 수행</option>
                            <option value="worked_example">예시 참고</option>
                            <option value="not_attempted">미시도</option>
                          </select>
                          <select
                            aria-label="관찰 결과"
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
            </article>
          );
        })
      )}
    </section>
  );
}
