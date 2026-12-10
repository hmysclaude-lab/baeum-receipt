import { useEffect, useState } from 'react';
import { Printer } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import type { ReceiptSnapshot } from '../types/domain.ts';
import { fetchPublicReceipt, updatePublicReceiptChecks } from '../lib/api.ts';
import { ReceiptPaperContent } from './ReceiptModal.tsx';

export function PublicReceiptPage({ token }: { token: string }) {
  const [loading, setLoading] = useState(true);
  const [snapshot, setSnapshot] = useState<ReceiptSnapshot | null>(null);
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const [expiresAt, setExpiresAt] = useState<string>('');

  useEffect(() => {
    let cancelled = false;
    fetchPublicReceipt(token)
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setSnapshot(res.snapshot);
          setChecks(res.studentChecks || {});
          setExpiresAt(res.expiresAt);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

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

  return (
    <main className="public-receipt-page">
      <div style={{ maxWidth: 410, width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Badge label="학생용 질문 영수증" variant="info" />
          {shortCode && <span className="receipt-code-pill" aria-label={`영수증 코드 ${shortCode}`}>{shortCode}</span>}
        </div>
        <Button label="인쇄" variant="secondary" size="lg" icon={<Printer size={15} />} onClick={() => window.print()} />
      </div>

      <ReceiptPaperContent
        snapshot={snapshot}
        interactiveChecks={checks}
        onToggleCheck={toggleCheck}
      />

      <p className="hint" style={{ textAlign: 'center', maxWidth: 400 }}>
        질문 왼쪽 네모 칸을 눌러 완료 표시를 남길 수 있습니다.
        {expiresAt && ` (열람 만료: ${new Date(expiresAt).toLocaleDateString('ko-KR')})`}
      </p>
    </main>
  );
}
