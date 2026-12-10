import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, UserCheck } from 'lucide-react';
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

function stateBadge(m: MemberSummary) {
  if (m.role === 'master') return <Badge label="마스터" variant="info" />;
  if (m.state === 'approved') {
    return <Badge label={m.source === 'allowlist' ? '승인(허용목록)' : '승인됨'} variant="success" />;
  }
  if (m.state === 'rejected') return <Badge label="거절됨" variant="neutral" />;
  return <Badge label="승인 대기" variant="warning" />;
}

/**
 * Master-only panel: every sign-up is a membership request; the master approves, rejects,
 * revokes or re-approves it here. Approval takes effect on the member's next request (no re-login).
 */
export function MemberApprovalPanel({
  onToast,
  onPendingCountChange,
}: {
  onToast: (msg: string) => void;
  onPendingCountChange?: (count: number) => void;
}) {
  const [members, setMembers] = useState<MemberSummary[]>([]);
  const [unconfirmedCount, setUnconfirmedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('pending');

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

  const visible = useMemo(
    () => (filter === 'all' ? members : members.filter((m) => m.state === filter)),
    [members, filter],
  );

  const decide = async (m: MemberSummary, action: 'approve' | 'reject') => {
    setBusyId(m.id);
    try {
      const updated = await decideMember(m.id, action);
      const fallbackState: MemberSummary['state'] = action === 'approve' ? 'approved' : 'rejected';
      const next = members.map((x) => (x.id === m.id ? (updated ?? { ...x, state: fallbackState }) : x));
      setMembers(next);
      onPendingCountChange?.(next.filter((x) => x.state === 'pending').length);
      const who = m.name ? `${m.name}(${m.email})` : m.email;
      onToast(
        action === 'approve'
          ? `${who} 계정을 승인했습니다. 새로고침하면 바로 사용할 수 있습니다.`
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
    <div className="card" id="member-approval">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <h3 style={{ margin: 0 }}>
          <UserCheck size={18} color="var(--accent)" aria-hidden="true" />
          회원 가입 승인
          {counts.pending > 0 && <Badge label={`대기 ${counts.pending}`} variant="warning" />}
        </h3>
        <Button
          label="새로고침"
          variant="secondary"
          size="md"
          icon={<RefreshCw size={15} />}
          isLoading={loading}
          onClick={() => void load()}
        />
      </div>
      <p className="hint" style={{ marginTop: 8 }}>
        새 계정이 로그인하면 가입 신청으로 등록됩니다. 마스터가 승인해야 AI 기능과 사례 동기화를 쓸 수 있고, 승인은 상대가
        새로고침하는 즉시 반영됩니다.
      </p>

      <div style={{ margin: '12px 0' }}>
        <SegmentedControl
          label="회원 상태 보기"
          size="md"
          value={filter}
          onChange={(val) =>
            setFilter(val === 'approved' || val === 'rejected' || val === 'all' ? val : 'pending')
          }
        >
          <SegmentedControlItem value="pending" label={`승인 대기 ${counts.pending}`} />
          <SegmentedControlItem value="approved" label={`승인됨 ${counts.approved}`} />
          <SegmentedControlItem value="rejected" label={`거절됨 ${counts.rejected}`} />
          <SegmentedControlItem value="all" label={`전체 ${counts.all}`} />
        </SegmentedControl>
      </div>

      {loadError ? (
        <Banner status="error" title="회원 목록을 불러오지 못했습니다" description={loadError} />
      ) : loading && !members.length ? (
        <p className="hint" role="status">회원 목록을 불러오는 중입니다.</p>
      ) : visible.length === 0 ? (
        <EmptyState title={FILTER_EMPTY[filter].title} description={FILTER_EMPTY[filter].description} isCompact />
      ) : (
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
                </span>
              }
              description={
                <span className="member-meta">
                  {m.name ? `${m.email} · ` : ''}
                  {providerLabel(m.providers) ? `${providerLabel(m.providers)} 로그인 · ` : ''}
                  가입 {formatKst(m.createdAt)}
                  {m.decidedAt ? ` · 처리 ${formatKst(m.decidedAt)}` : ''}
                </span>
              }
              endContent={actionsFor(m)}
            />
          ))}
        </List>
      )}

      {unconfirmedCount > 0 && (
        <p className="hint" style={{ marginTop: 10, marginBottom: 0 }}>
          이메일 확인을 마치지 않은 가입 {unconfirmedCount}건은 확인이 끝나면 목록에 나타납니다.
        </p>
      )}
    </div>
  );
}
