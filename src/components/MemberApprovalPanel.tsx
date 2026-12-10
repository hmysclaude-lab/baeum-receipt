import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search, ShieldCheck, UserCheck, X } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { List, ListItem } from '@astryxdesign/core/List';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import type { MemberSummary } from '../types/domain.ts';
import { decideMember, fetchMembers } from '../lib/api.ts';

type Filter = 'pending' | 'approved' | 'rejected' | 'all';

const FILTER_EMPTY: Record<Filter, { title: string; description: string }> = {
  pending: {
    title: '승인을 기다리는 가입 신청이 없습니다',
    description: '선생님이 Google 계정으로 처음 로그인하면 이 목록에 가입 신청으로 나타납니다.',
  },
  approved: { title: '승인된 계정이 없습니다', description: '승인 대기 목록에서 승인한 계정이 여기에 모입니다.' },
  rejected: { title: '거절한 계정이 없습니다', description: '거절하거나 승인을 취소한 계정이 여기에 모입니다.' },
  all: { title: '가입한 계정이 없습니다', description: '이메일 확인을 마친 계정이 여기에 나타납니다.' },
};

function formatKst(iso: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' });
}

function providerLabel(providers: string[]): string {
  if (!providers.length) return '';
  return providers.map((p) => (p === 'google' ? 'Google' : p === 'email' ? '이메일' : p)).join('·');
}

function personalKeyBadge(m: MemberSummary) {
  const keys = Array.isArray(m.personalKeys) ? m.personalKeys : [];
  if (keys.length === 0) return null;
  const names = [
    keys.includes('anthropic') ? 'Claude' : null,
    keys.includes('gemini') ? 'Gemini' : null,
  ]
    .filter((x): x is string => Boolean(x))
    .join('/');
  if (!names) return null;
  const label = m.personalKeyFirst
    ? `개인 키 연결 중 · ${names} · 우선`
    : `개인 키 연결 중 · ${names}`;
  return <Badge label={label} variant={m.personalKeyFirst ? 'info' : 'neutral'} />;
}

function stateBadge(m: MemberSummary) {
  if (m.role === 'master') return <Badge label="마스터" variant="info" />;
  if (m.state === 'approved') {
    return <Badge label={m.source === 'allowlist' ? '승인(허용목록)' : '승인됨'} variant="success" />;
  }
  if (m.state === 'rejected') return <Badge label="거절됨" variant="neutral" />;
  return <Badge label="승인 대기" variant="warning" />;
}

/**
 * Master-only Member Approval Tab view:
 * Every confirmed sign-up appears as a membership request; the master approves,
 * rejects, revokes, or re-approves here. Decisions take effect on the member's
 * next API request with no re-login required.
 */
export function MemberApprovalPanel({
  masterEmail,
  onToast,
  onPendingCountChange,
}: {
  masterEmail?: string | null;
  onToast: (msg: string) => void;
  onPendingCountChange?: (count: number) => void;
}) {
  const [members, setMembers] = useState<MemberSummary[]>([]);
  const [unconfirmedCount, setUnconfirmedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('pending');
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetchMembers();
      setMembers(res.members);
      setUnconfirmedCount(res.unconfirmedCount);
      onPendingCountChange?.(res.pendingCount);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '회원 목록을 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, [onPendingCountChange]);

  useEffect(() => {
    void load();
  }, [load]);

  const counts = useMemo(
    () => ({
      pending: members.filter((m) => m.state === 'pending').length,
      approved: members.filter((m) => m.state === 'approved').length,
      rejected: members.filter((m) => m.state === 'rejected').length,
      all: members.length,
    }),
    [members],
  );

  const visible = useMemo(() => {
    const byState = filter === 'all' ? members : members.filter((m) => m.state === filter);
    const q = query.trim().toLowerCase();
    if (!q) return byState;
    return byState.filter(
      (m) => m.email.toLowerCase().includes(q) || (m.name ? m.name.toLowerCase().includes(q) : false),
    );
  }, [members, filter, query]);

  const decide = async (m: MemberSummary, action: 'approve' | 'reject') => {
    const who = m.name ? `${m.name}(${m.email})` : m.email;
    if (action === 'reject' && m.state === 'approved') {
      const ok = window.confirm(
        `${who} 계정의 승인을 취소할까요?\n취소 즉시 해당 계정의 AI 진단과 사례 동기화 접근이 차단됩니다.`,
      );
      if (!ok) return;
    }
    setBusyId(m.id);
    try {
      const updated = await decideMember(m.id, action);
      const fallbackState: MemberSummary['state'] = action === 'approve' ? 'approved' : 'rejected';
      const next = members.map((x) => (x.id === m.id ? (updated ?? { ...x, state: fallbackState }) : x));
      setMembers(next);
      onPendingCountChange?.(next.filter((x) => x.state === 'pending').length);
      onToast(
        action === 'approve'
          ? `${who} 계정을 승인했습니다. 상대가 새로고침하면 바로 사용할 수 있습니다.`
          : m.state === 'approved'
            ? `${who} 계정의 승인을 취소했습니다.`
            : `${who} 계정의 가입 신청을 거절했습니다.`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '승인 상태를 바꾸지 못했습니다.');
    } finally {
      setBusyId(null);
    }
  };

  const actionsFor = (m: MemberSummary) => {
    if (m.role === 'master' || m.source === 'allowlist') return null;
    const busy = busyId === m.id;
    const disabled = Boolean(busyId && busyId !== m.id);
    if (m.state === 'pending') {
      return (
        <div className="member-actions">
          <Button
            label="승인"
            variant="primary"
            size="md"
            isLoading={busy}
            isDisabled={disabled}
            onClick={() => void decide(m, 'approve')}
          />
          <Button
            label="거절"
            variant="secondary"
            size="md"
            isDisabled={busy || disabled}
            onClick={() => void decide(m, 'reject')}
          />
        </div>
      );
    }
    if (m.state === 'approved') {
      return (
        <div className="member-actions">
          <Button
            label="승인 취소"
            variant="secondary"
            size="md"
            isLoading={busy}
            isDisabled={disabled}
            onClick={() => void decide(m, 'reject')}
          />
        </div>
      );
    }
    return (
      <div className="member-actions">
        <Button
          label="다시 승인"
          variant="secondary"
          size="md"
          isLoading={busy}
          isDisabled={disabled}
          onClick={() => void decide(m, 'approve')}
        />
      </div>
    );
  };

  return (
    <section aria-labelledby="approvals-heading" id="member-approval">
      <div className="workspace-heading">
        <h1 id="approvals-heading">회원 가입 승인</h1>
        <p>
          마스터 전용 승인 관리 탭입니다. 새로 로그인한 교사 계정의 승인·거절·승인 취소를 즉시 처리할 수 있으며,
          승인 상태는 상대가 새로고침하는 즉시 반영됩니다.
          {masterEmail ? ` (현재 마스터: ${masterEmail})` : ''}
        </p>
      </div>

      {/* 요약 카운트 타일 (클릭 시 상태 필터 전환) */}
      <div className="member-kpi-grid" role="group" aria-label="회원 승인 현황 요약">
        {(
          [
            { key: 'pending', label: '승인 대기', count: counts.pending, tone: counts.pending > 0 ? 'warn' : 'neutral' },
            { key: 'approved', label: '승인됨', count: counts.approved, tone: 'ok' },
            { key: 'rejected', label: '거절됨', count: counts.rejected, tone: 'neutral' },
            { key: 'all', label: '전체 회원', count: counts.all, tone: 'accent' },
          ] as const
        ).map((tile) => (
          <button
            key={tile.key}
            type="button"
            className={`member-kpi-card is-${tile.tone}${filter === tile.key ? ' is-active' : ''}`}
            aria-pressed={filter === tile.key}
            onClick={() => setFilter(tile.key)}
          >
            <span className="member-kpi-label">{tile.label}</span>
            <strong className="member-kpi-value">{tile.count}</strong>
          </button>
        ))}
      </div>

      <div className="card">
        <div className="member-toolbar">
          <div className="row" style={{ gap: 8 }}>
            <h3 style={{ margin: 0 }}>
              <UserCheck size={18} color="var(--accent)" aria-hidden="true" />
              가입 신청 및 회원 목록
              {counts.pending > 0 && <Badge label={`대기 ${counts.pending}`} variant="warning" />}
            </h3>
          </div>
          <Button
            label="목록 새로고침"
            variant="secondary"
            size="md"
            icon={<RefreshCw size={15} />}
            isLoading={loading}
            onClick={() => void load()}
          />
        </div>

        <div className="member-filter-bar">
          <div className="member-filter-scroll">
            <SegmentedControl
              label="회원 상태 필터"
              size="md"
              value={filter}
              onChange={(val) =>
                setFilter(val === 'approved' || val === 'rejected' || val === 'all' ? val : 'pending')
              }
            >
              <SegmentedControlItem value="pending" label={`대기 ${counts.pending}`} />
              <SegmentedControlItem value="approved" label={`승인 ${counts.approved}`} />
              <SegmentedControlItem value="rejected" label={`거절 ${counts.rejected}`} />
              <SegmentedControlItem value="all" label={`전체 ${counts.all}`} />
            </SegmentedControl>
          </div>

          <div className="member-search-wrap">
            <Search size={15} className="member-search-icon" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="이름 또는 이메일 검색"
              aria-label="회원 이름 또는 이메일 검색"
              className="member-search-input"
            />
            {query && (
              <button
                type="button"
                className="member-search-clear"
                aria-label="검색어 지우기"
                onClick={() => setQuery('')}
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {loadError ? (
          <Banner status="error" title="회원 목록을 불러오지 못했습니다" description={loadError} />
        ) : loading && !members.length ? (
          <p className="hint" role="status">
            회원 목록을 불러오는 중입니다.
          </p>
        ) : visible.length === 0 ? (
          <EmptyState
            title={query.trim() ? '검색 결과가 없습니다' : FILTER_EMPTY[filter].title}
            description={
              query.trim()
                ? `"${query.trim()}"에 해당하는 계정이 현재 필터에 없습니다.`
                : FILTER_EMPTY[filter].description
            }
            isCompact
          />
        ) : (
          <div className="member-list-wrap">
            <List hasDividers density="balanced" edge="flush">
              {visible.map((m) => (
                <ListItem
                  key={m.id}
                  itemKey={m.id}
                  align="start"
                  label={
                    <span className="member-label">
                      <strong>{m.name || m.email}</strong>
                      {stateBadge(m)}
                      {personalKeyBadge(m)}
                    </span>
                  }
                  description={
                    <span className="member-meta">
                      {m.name ? `${m.email} · ` : ''}
                      {providerLabel(m.providers) ? `${providerLabel(m.providers)} 로그인 · ` : ''}
                      가입 {formatKst(m.createdAt)}
                      {m.lastSignInAt ? ` · 최근 로그인 ${formatKst(m.lastSignInAt)}` : ''}
                      {m.decidedAt ? ` · 처리 ${formatKst(m.decidedAt)}` : ''}
                    </span>
                  }
                  endContent={actionsFor(m)}
                />
              ))}
            </List>
          </div>
        )}

        {unconfirmedCount > 0 && (
          <p className="hint" style={{ marginTop: 12, marginBottom: 0 }}>
            이메일 확인을 마치지 않은 가입 {unconfirmedCount}건은 이메일 인증이 끝나면 승인 대기 목록에 나타납니다.
          </p>
        )}
      </div>

      <div className="card">
        <h3>
          <ShieldCheck size={18} color="var(--accent)" aria-hidden="true" />
          승인 권한 보호 정책
        </h3>
        <ul className="hint" style={{ margin: 0, paddingLeft: 18 }}>
          <li>
            <strong>마스터 권한 격리</strong>: 회원 목록 조회·승인·거절 API는 서버에서 마스터 계정의 JWT를 검증한 뒤
            Supabase Admin 권한으로만 처리됩니다.
          </li>
          <li>
            <strong>실수 방지 보호</strong>: 마스터 계정 본인, 다른 마스터 계정, 서버 환경변수 허용목록 계정은 UI에서
            잘못 거절·취소되지 않도록 보호됩니다.
          </li>
          <li>
            <strong>즉시 반영</strong>: 승인 또는 승인 취소는 Supabase 계정의 서버 권한 메타데이터에 즉시 기록되어
            다음 요청부터 바로 적용됩니다.
          </li>
        </ul>
      </div>
    </section>
  );
}
