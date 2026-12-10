import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Inbox, Link2, NotebookPen, RefreshCw } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Switch } from '@astryxdesign/core/Switch';
import {
  fetchSubmissions,
  patchReceiptLive,
  type SubmissionItemSummary,
  type SubmissionSummary,
} from '../../lib/liveApi.ts';
import { AtiButton } from '../AtiButton.tsx';
import { AtiDashboardHint, AtiTag, useAtiDashboardHint } from './TeacherLiveView.tsx';
import {
  formatShortDateTime,
  isRecentlyWriting,
  liveItemLabel,
  parseTimestampMs,
} from './liveStatus.ts';
import {
  computeSharedNoteLabel,
  itemNeedsTeacherReview,
  sortReceiptsByStage,
  stageShortCode,
  stageTabLabel,
  submissionNeedsReviewCount,
} from './CaseSolutionsView.tsx';
import '../../styles/live.css';

type FilterMode = 'all' | 'submitted' | 'writing' | 'needs_review';

const AUTO_REFRESH_MS = 30_000;

function rowMatchesFilter(row: SubmissionSummary, filter: FilterMode, now: number): boolean {
  if (filter === 'all') return true;
  if (filter === 'submitted') {
    return row.items.some((it) => it.submitCount > 0 || Boolean(it.submittedAt));
  }
  if (filter === 'writing') {
    return row.items.some((it) => isRecentlyWriting(it.lastStudentAt, now));
  }
  return row.items.some(itemNeedsTeacherReview);
}

function rowLatestActivityMs(row: SubmissionSummary): number {
  let latest = parseTimestampMs(row.createdAt) ?? 0;
  for (const it of row.items) {
    const sub = parseTimestampMs(it.submittedAt) ?? 0;
    const stu = parseTimestampMs(it.lastStudentAt) ?? 0;
    if (sub > latest) latest = sub;
    if (stu > latest) latest = stu;
  }
  return latest;
}

interface SubmissionGroup {
  key: string;
  caseId: string | null;
  studentLabel: string;
  unitLabel: string;
  extraUnitCount: number;
  latestActivityMs: number;
  needsReviewCount: number;
  isWriting: boolean;
  stageCodes: string[];
  rows: SubmissionSummary[];
}

export interface SubmissionsViewProps {
  isAuthorized: boolean;
  onOpenReceipt: (receiptId: string, summary: SubmissionSummary) => void;
  onOpenCaseSolutions?: (group: {
    caseId: string | null;
    studentLabel: string;
    unitLabel: string;
    receiptIds: string[];
    initialReceiptId?: string;
  }) => void;
  onSubmissionsLoaded?: (items: SubmissionSummary[]) => void;
  onToast: (msg: string) => void;
}

export function SubmissionsView({
  isAuthorized,
  onOpenReceipt,
  onOpenCaseSolutions,
  onSubmissionsLoaded,
  onToast,
}: SubmissionsViewProps) {
  const [rows, setRows] = useState<SubmissionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterMode>('all');
  const [query, setQuery] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>({});
  const [atiHintSeen, dismissAtiHint] = useAtiDashboardHint();

  const load = useCallback(
    async (silent = false) => {
      if (!isAuthorized) {
        setRows([]);
        setLoading(false);
        return;
      }
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const list = await fetchSubmissions();
        setRows(list);
        setNowTick(Date.now());
        onSubmissionsLoaded?.(list);
      } catch (err) {
        setError(err instanceof Error ? err.message : '제출함 목록을 불러오지 못했습니다.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [isAuthorized, onSubmissionsLoaded],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // Auto-refresh every 30 seconds while tab is visible
  useEffect(() => {
    if (!isAuthorized) return;
    const id = setInterval(() => {
      if (!document.hidden) void load(true);
    }, AUTO_REFRESH_MS);
    const onVisible = () => {
      if (!document.hidden) void load(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isAuthorized, load]);

  const counts = useMemo(() => {
    return {
      all: rows.length,
      submitted: rows.filter((r) => rowMatchesFilter(r, 'submitted', nowTick)).length,
      writing: rows.filter((r) => rowMatchesFilter(r, 'writing', nowTick)).length,
      needs_review: rows.filter((r) => rowMatchesFilter(r, 'needs_review', nowTick)).length,
    };
  }, [rows, nowTick]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (!rowMatchesFilter(row, filter, nowTick)) return false;
      if (!q) return true;
      const hay = `${row.studentLabel} ${row.unitLabel} ${row.serialNo} ${stageTabLabel(row.stage)}`.toLowerCase();
      return hay.includes(q);
    });
  }, [rows, filter, query, nowTick]);

  // Group filtered submissions by caseId (fallback to trimmed studentLabel, then individual receiptId)
  const groups = useMemo<SubmissionGroup[]>(() => {
    const map = new Map<string, SubmissionSummary[]>();
    for (const row of filtered) {
      const trimmedStudent = (row.studentLabel || '').trim();
      const key = row.caseId
        ? `case:${row.caseId}`
        : trimmedStudent
          ? `student:${trimmedStudent}`
          : `receipt:${row.receiptId}`;
      const list = map.get(key) ?? [];
      list.push(row);
      map.set(key, list);
    }

    const built: SubmissionGroup[] = [];
    for (const [key, list] of map.entries()) {
      const sortedRows = sortReceiptsByStage(list);
      const caseId = sortedRows.find((r) => Boolean(r.caseId))?.caseId ?? null;
      const studentLabel = sortedRows.find((r) => r.studentLabel?.trim())?.studentLabel.trim() || '';
      const distinctUnits: string[] = [];
      for (const r of sortedRows) {
        const u = (r.unitLabel || '').trim();
        if (u && !distinctUnits.includes(u)) distinctUnits.push(u);
      }
      const unitLabel = distinctUnits[0] || '-';
      const extraUnitCount = Math.max(0, distinctUnits.length - 1);

      let latestActivityMs = 0;
      let needsReviewCount = 0;
      let isWriting = false;
      const stageCodes: string[] = [];
      for (const r of sortedRows) {
        const act = rowLatestActivityMs(r);
        if (act > latestActivityMs) latestActivityMs = act;
        needsReviewCount += submissionNeedsReviewCount(r);
        if (r.items.some((it) => isRecentlyWriting(it.lastStudentAt, nowTick))) isWriting = true;
        const code = stageShortCode(r.stage);
        if (!stageCodes.includes(code)) stageCodes.push(code);
      }

      built.push({
        key,
        caseId,
        studentLabel,
        unitLabel,
        extraUnitCount,
        latestActivityMs,
        needsReviewCount,
        isWriting,
        stageCodes,
        rows: sortedRows,
      });
    }

    built.sort((a, b) => b.latestActivityMs - a.latestActivityMs);
    return built;
  }, [filtered, nowTick]);

  const isGroupOpen = useCallback(
    (g: SubmissionGroup) => {
      if (openOverrides[g.key] !== undefined) return openOverrides[g.key];
      return g.needsReviewCount > 0 || g.isWriting || groups.length <= 5 || Boolean(query.trim()) || filter !== 'all';
    },
    [openOverrides, groups.length, query, filter],
  );

  const anyGroupOpen = groups.some(isGroupOpen);
  const anyAtiUrl = useMemo(
    () => rows.some((r) => r.items.some((it) => Boolean(it.atiUrl))),
    [rows],
  );

  const handleToggleAllGroups = () => {
    const nextOpen = !anyGroupOpen;
    const next: Record<string, boolean> = {};
    for (const g of groups) {
      next[g.key] = nextOpen;
    }
    setOpenOverrides(next);
  };

  const handleToggleReveal = async (row: SubmissionSummary, next: boolean) => {
    if (togglingId) return;
    setTogglingId(row.receiptId);
    setRows((prev) =>
      prev.map((r) => (r.receiptId === row.receiptId ? { ...r, revealAnswers: next } : r)),
    );
    try {
      await patchReceiptLive(row.receiptId, { revealAnswers: next });
      onToast(
        next
          ? `${row.studentLabel || row.serialNo} 영수증의 정답을 학생에게 공개했습니다.`
          : `${row.studentLabel || row.serialNo} 영수증의 정답 공개를 껐습니다.`,
      );
    } catch (err) {
      setRows((prev) =>
        prev.map((r) => (r.receiptId === row.receiptId ? { ...r, revealAnswers: row.revealAnswers } : r)),
      );
      onToast(err instanceof Error ? err.message : '정답 공개 설정을 바꾸지 못했습니다.');
    } finally {
      setTogglingId(null);
    }
  };

  if (!isAuthorized) {
    return (
      <section aria-labelledby="submissions-heading">
        <div className="workspace-heading">
          <h1 id="submissions-heading">학생 풀이 제출함</h1>
          <p>메모장이 켜진 질문 영수증의 학생 필기·제출 현황을 실시간으로 확인하고 동시필기합니다.</p>
        </div>
        <div className="card">
          <EmptyState
            title="승인된 교사 로그인 후 이용할 수 있습니다"
            description="오른쪽 위 Google 로그인으로 교사 계정에 로그인하면 발급한 영수증의 학생 풀이와 실시간 동시필기를 확인할 수 있습니다."
          />
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby="submissions-heading">
      <div className="submissions-header-row">
        <div className="workspace-heading" style={{ margin: 0 }}>
          <h1 id="submissions-heading">학생 풀이 제출함</h1>
          <p>
            같은 학생·사례의 영수증을 하나로 묶어 단계별(S·E·P·R)로 확인합니다. 30초마다 자동으로 새로고침되며 행을 누르면 실시간 동시필기·리플레이가 열립니다.
          </p>
        </div>
        <Button
          label="새로고침"
          variant="secondary"
          size="lg"
          icon={<RefreshCw size={15} />}
          isLoading={refreshing}
          onClick={() => void load(true)}
        />
      </div>

      <div className="card submissions-filter-card">
        <div className="submissions-filter-row">
          <div className="submissions-filter-scroll">
            <SegmentedControl
              label="제출 상태 필터"
              size="md"
              value={filter}
              onChange={(val) =>
                setFilter(
                  val === 'submitted' || val === 'writing' || val === 'needs_review' ? val : 'all',
                )
              }
            >
              <SegmentedControlItem value="all" label={`전체 (${counts.all})`} />
              <SegmentedControlItem value="submitted" label={`제출됨 (${counts.submitted})`} />
              <SegmentedControlItem value="writing" label={`작성 중 (${counts.writing})`} />
              <SegmentedControlItem value="needs_review" label={`확인 필요 (${counts.needs_review})`} />
            </SegmentedControl>
          </div>

          <div className="submissions-search-box">
            <input
              type="search"
              aria-label="제출함 검색"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="학생, 단원, 영수증 번호 검색"
            />
          </div>
        </div>
      </div>

      {error && (
        <div style={{ marginBottom: 14 }}>
          <Banner
            status="error"
            title="제출함을 불러오지 못했습니다"
            description={error}
            endContent={
              <Button label="다시 시도" variant="secondary" size="md" onClick={() => void load(false)} />
            }
          />
        </div>
      )}

      {loading ? (
        <div className="card" style={{ textAlign: 'center', padding: 36 }} role="status">
          제출함 목록을 불러오는 중입니다.
        </div>
      ) : groups.length === 0 ? (
        <div className="card">
          <EmptyState
            title={rows.length === 0 ? '아직 학생 풀이 영수증이 없습니다' : '조건에 맞는 제출 기록이 없습니다'}
            description={
              rows.length === 0
                ? 'H-STEPS 진단에서 영수증을 발급할 때 「학생 풀이 메모장·동시필기」 또는 「핵심 문제 다시 풀기 연습장」을 켜면 이곳에 자동으로 표시됩니다.'
                : '다른 필터를 선택하거나 검색어를 지워 보세요.'
            }
            icon={<Inbox size={26} aria-hidden="true" />}
          />
        </div>
      ) : (
        <>
          <AtiDashboardHint visible={anyAtiUrl} seen={atiHintSeen} onDismiss={dismissAtiHint} />
          <div className="submissions-groups-bar">
            <span className="hint">
              학생 사례 <strong>{groups.length}</strong>묶음 · 영수증 <strong>{filtered.length}</strong>장
            </span>
            {groups.length > 1 && (
              <Button
                label={anyGroupOpen ? '모두 접기' : '모두 펼치기'}
                variant="ghost"
                size="sm"
                icon={anyGroupOpen ? <ChevronsDownUp size={14} /> : <ChevronsUpDown size={14} />}
                onClick={handleToggleAllGroups}
              />
            )}
          </div>

          <div className="submissions-groups-list" role="list">
            {groups.map((group) => {
              const open = isGroupOpen(group);
              const sharedInGroup = group.rows
                .map((r) => computeSharedNoteLabel(r, rows))
                .find((lbl): lbl is string => Boolean(lbl));

              return (
                <div
                  key={group.key}
                  className="submission-group-card"
                  role="listitem"
                  data-submission-group={group.key}
                >
                  <Collapsible
                    isOpen={open}
                    onOpenChange={(next) =>
                      setOpenOverrides((prev) => ({ ...prev, [group.key]: next }))
                    }
                    chevronPosition="end"
                    className="submission-group-collapsible"
                    trigger={
                      <div className="submission-group-trigger">
                        <div className="submission-group-main">
                          <div className="submission-group-title-row">
                            <strong className="submission-student">
                              {group.studentLabel ? `학생 ${group.studentLabel}` : '학생 미기입'}
                            </strong>
                            <span className="meta-tag">
                              {group.extraUnitCount > 0
                                ? `${group.unitLabel} 외 ${group.extraUnitCount}개`
                                : group.unitLabel}
                            </span>
                            <span className="submission-group-stages" aria-label={`단계 ${group.stageCodes.join(', ')}`}>
                              {group.stageCodes.map((code) => (
                                <span key={code} className="submission-stage-dot">
                                  {code}
                                </span>
                              ))}
                            </span>
                          </div>
                          <div className="submission-group-sub">
                            <span className="submission-time">
                              최근 활동 {formatShortDateTime(group.latestActivityMs)}
                            </span>
                            <span className="hint">영수증 {group.rows.length}장</span>
                          </div>
                        </div>

                        <div className="submission-group-badges">
                          {group.isWriting && <Badge label="작성 중" variant="info" />}
                          {group.needsReviewCount > 0 && (
                            <Badge label={`확인 필요 ${group.needsReviewCount}`} variant="warning" />
                          )}
                        </div>
                      </div>
                    }
                  >
                    <div className="submission-group-body">
                      {onOpenCaseSolutions && group.rows.length >= 2 && (
                        <div className="submission-group-actions-bar">
                          <span className="hint submission-group-note-hint">
                            {sharedInGroup ? (
                              <span className="shared-note-pill is-compact">
                                <Link2 size={11} aria-hidden="true" />
                                <span>{sharedInGroup}</span>
                              </span>
                            ) : (
                              '단계별 영수증 풀이를 한 화면에서 전환해 볼 수 있습니다.'
                            )}
                          </span>
                          <Button
                            label="단계 탭으로 모아보기"
                            variant="secondary"
                            size="sm"
                            icon={<NotebookPen size={14} />}
                            onClick={() =>
                              onOpenCaseSolutions({
                                caseId: group.caseId,
                                studentLabel: group.studentLabel,
                                unitLabel: group.unitLabel,
                                receiptIds: group.rows.map((r) => r.receiptId),
                                initialReceiptId: group.rows[0]?.receiptId,
                              })
                            }
                          />
                        </div>
                      )}

                      <div className="submissions-list is-grouped" role="list">
                        {group.rows.map((row) => {
                          const sharedLabel = computeSharedNoteLabel(row, rows);
                          const atiItems = row.items.filter(
                            (it): it is SubmissionItemSummary & { atiUrl: string } => Boolean(it.atiUrl),
                          );
                          return (
                            <div
                              key={row.receiptId}
                              className="submission-row is-nested"
                              role="listitem"
                              data-receipt-id={row.receiptId}
                            >
                              <button
                                type="button"
                                className="submission-row-main"
                                onClick={() => onOpenReceipt(row.receiptId, row)}
                                aria-label={`학생 ${row.studentLabel || '미기입'} ${stageTabLabel(row.stage)} ${row.serialNo} 풀이 열기`}
                              >
                                <div className="submission-row-head">
                                  <div className="submission-row-identity">
                                    <span className="meta-tag">{stageTabLabel(row.stage)}</span>
                                    <span className="meta-tag muted">{row.serialNo}</span>
                                    {sharedLabel && (
                                      <span className="shared-note-pill is-compact">
                                        <Link2 size={11} aria-hidden="true" />
                                        <span>{sharedLabel}</span>
                                      </span>
                                    )}
                                  </div>
                                  <span className="submission-time">
                                    발급 {formatShortDateTime(row.createdAt)}
                                  </span>
                                </div>

                                <div className="submission-items-list">
                                  {row.items.length === 0 ? (
                                    <span className="hint">풀이 문항 없음</span>
                                  ) : (
                                    row.items.map((it) => {
                                      const writing = isRecentlyWriting(it.lastStudentAt, nowTick);
                                      const submitted = it.submitCount > 0 || Boolean(it.submittedAt);
                                      return (
                                        <div key={it.key} className="submission-item-pill">
                                          <span className="submission-item-name">{liveItemLabel(it.key)}</span>
                                          {it.atiUrl && <AtiTag />}
                                          {writing ? (
                                            <Badge label="작성 중" variant="info" />
                                          ) : submitted ? (
                                            <Badge label={`제출됨 ${Math.max(1, it.submitCount)}회`} variant="success" />
                                          ) : it.strokeCount > 0 ? (
                                            <Badge label={`필기 ${it.strokeCount}획`} variant="neutral" />
                                          ) : (
                                            <Badge label="작성 전" variant="neutral" />
                                          )}
                                          {writing && submitted && (
                                            <Badge label={`제출 ${Math.max(1, it.submitCount)}회`} variant="success" />
                                          )}
                                          {submitted && it.correct === true && (
                                            <Badge label="자동 ○" variant="success" />
                                          )}
                                          {submitted && it.correct === false && (
                                            <Badge label="자동 ✕" variant="error" />
                                          )}
                                          {submitted && it.correct === null && it.teacherVerdict === null && (
                                            <Badge label="확인 필요" variant="warning" />
                                          )}
                                          {it.teacherVerdict === 'correct' && (
                                            <Badge label="교사 ○" variant="success" />
                                          )}
                                          {it.teacherVerdict === 'wrong' && (
                                            <Badge label="교사 ✕" variant="error" />
                                          )}
                                        </div>
                                      );
                                    })
                                  )}
                                </div>
                              </button>

                              <div className="submission-row-side">
                                <div
                                  className="submission-reveal-toggle"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <Switch
                                    label="정답 공개"
                                    size="sm"
                                    value={row.revealAnswers}
                                    isLoading={togglingId === row.receiptId}
                                    onChange={(checked) => void handleToggleReveal(row, checked)}
                                  />
                                </div>
                                {atiItems.length > 0 ? (
                                  <div className="submission-row-buttons">
                                    {atiItems.map((it) => (
                                      <AtiButton
                                        key={`ati-${it.key}`}
                                        label={
                                          atiItems.length > 1
                                            ? `${liveItemLabel(it.key)} · 탐구에서 보기`
                                            : '탐구에서 보기'
                                        }
                                        size="compact"
                                        href={it.atiUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        ariaLabel={`학생 ${row.studentLabel || '미기입'} ${liveItemLabel(it.key)} ATIMATH 탐구에서 보기 (새 탭)`}
                                        dataItem={it.key}
                                        onClick={dismissAtiHint}
                                      />
                                    ))}
                                    <Button
                                      label="학생 풀이 보기"
                                      variant="secondary"
                                      size="md"
                                      icon={<ChevronRight size={15} />}
                                      onClick={() => onOpenReceipt(row.receiptId, row)}
                                    />
                                  </div>
                                ) : (
                                  <Button
                                    label="학생 풀이 보기"
                                    variant="secondary"
                                    size="md"
                                    icon={<ChevronRight size={15} />}
                                    onClick={() => onOpenReceipt(row.receiptId, row)}
                                  />
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </Collapsible>
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
