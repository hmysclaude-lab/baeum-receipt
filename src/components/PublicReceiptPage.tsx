import { useEffect, useState } from 'react';
import { AlertCircle, Printer } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import type { ReceiptSnapshot } from '../types/domain.ts';
import type { LiveItemKey } from '../lib/live/protocol.ts';
import { liveItemsForSnapshot } from '../lib/live/answerKey.ts';
import { useLiveSolution } from '../lib/live/useLiveSolution.ts';
import {
  fetchPublicReceipt,
  updatePublicReceiptChecks,
  type PublicReceiptLiveInfo,
} from '../lib/api.ts';
import { ReceiptPaperContent } from './ReceiptModal.tsx';
import { StudentSolutionPad } from './live/StudentSolutionPad.tsx';
import { connectionChipInfo } from './live/liveStatus.ts';
import '../styles/live.css';

export function PublicReceiptPage({ token }: { token: string }) {
  const [loading, setLoading] = useState(true);
  const [snapshot, setSnapshot] = useState<ReceiptSnapshot | null>(null);
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const [expiresAt, setExpiresAt] = useState<string>('');
  const [liveInfo, setLiveInfo] = useState<PublicReceiptLiveInfo | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchPublicReceipt(token)
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setSnapshot(res.snapshot);
          setChecks(res.studentChecks || {});
          setExpiresAt(res.expiresAt);
          setLiveInfo(res.live ?? null);
        } else {
          setSnapshot(null);
          setLiveInfo(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const live = useLiveSolution({
    mode: 'student',
    token,
    wsUrl: liveInfo?.wsUrl ?? null,
    enabled: Boolean(liveInfo),
  });

  const toggleCheck = (id: string) => {
    const next = { ...checks, [id]: !checks[id] };
    setChecks(next);
    updatePublicReceiptChecks(token, next).catch(() => {});
  };

  if (loading) {
    return (
      <main className="public-receipt-page">
        <div className="card" style={{ maxWidth: 420, width: '100%', textAlign: 'center' }} role="status">
          질문 영수증을 불러오는 중입니다.
        </div>
      </main>
    );
  }

  if (!snapshot) {
    return (
      <main className="public-receipt-page">
        <div className="card" style={{ maxWidth: 440, width: '100%' }}>
          <EmptyState
            title="영수증을 찾을 수 없습니다"
            description="공유 기한이 지났거나 주소가 잘못되었을 수 있습니다. 선생님께 새 QR 코드를 요청해 주세요."
            actions={<Button label="배움잇다 홈으로 이동" variant="primary" size="lg" href="/" />}
          />
        </div>
      </main>
    );
  }

  const shortCode = /^[23456789A-HJ-NP-Z]{6}$/i.test(token) ? token.toUpperCase() : null;
  const liveItems: LiveItemKey[] = liveInfo
    ? liveInfo.items.length > 0
      ? liveInfo.items
      : liveItemsForSnapshot(snapshot)
    : [];
  const hasLivePad = Boolean(liveInfo && liveItems.length > 0);
  const chip = connectionChipInfo(live.status);

  return (
    <main className={`public-receipt-page${hasLivePad ? ' has-live-pad' : ''}`}>
      <div className={`public-receipt-bar${hasLivePad ? ' has-live-pad' : ''}`}>
        <div className="public-receipt-bar-left">
          <Badge label="학생용 질문 영수증" variant="info" />
          {shortCode && (
            <span className="receipt-code-pill" aria-label={`영수증 코드 ${shortCode}`}>
              {shortCode}
            </span>
          )}
        </div>
        <div className="public-receipt-bar-right">
          {liveInfo && (
            <span
              className={`live-status-chip is-${chip.tone}`}
              data-live-status={live.status}
              role="status"
              aria-live="polite"
            >
              <span className="live-status-dot" aria-hidden="true" />
              <span>{chip.label}</span>
            </span>
          )}
          <Button
            label="인쇄"
            variant="secondary"
            size="lg"
            icon={<Printer size={15} />}
            onClick={() => window.print()}
          />
        </div>
      </div>

      {liveInfo && live.presence.teachers > 0 && (
        <div
          className={`live-presence-banner${hasLivePad ? ' has-live-pad' : ''}`}
          role="status"
          aria-live="polite"
          data-teacher-present="true"
        >
          <span className="live-pulse-dot" aria-hidden="true" />
          <span>선생님이 함께 보고 있어요</span>
        </div>
      )}

      {liveInfo && live.lastError && (
        <div
          className={`live-error-banner${hasLivePad ? ' has-live-pad' : ''}`}
          role="alert"
        >
          <AlertCircle size={16} aria-hidden="true" />
          <span>{live.lastError}</span>
        </div>
      )}

      <ReceiptPaperContent
        snapshot={snapshot}
        interactiveChecks={checks}
        onToggleCheck={toggleCheck}
        hasLivePad={hasLivePad}
        renderItemPad={
          hasLivePad
            ? (item) =>
                liveItems.includes(item) ? (
                  <StudentSolutionPad
                    item={item}
                    live={live}
                    choices={item === 'reconstructed' ? snapshot.reconstructedItem?.choices : undefined}
                  />
                ) : null
            : undefined
        }
      />

      <p className="hint" style={{ textAlign: 'center', maxWidth: hasLivePad ? 820 : 400 }}>
        {hasLivePad
          ? '풀이 메모장은 자동으로 저장됩니다. 답을 입력한 뒤 [제출]을 눌러 선생님께 전달해 주세요.'
          : '질문 왼쪽 네모 칸을 눌러 완료 표시를 남길 수 있습니다.'}
        {expiresAt && ` (열람 만료: ${new Date(expiresAt).toLocaleDateString('ko-KR')})`}
      </p>
    </main>
  );
}
