import { useEffect, useState } from 'react';
import { Printer } from 'lucide-react';
import type { ReceiptSnapshot } from '../types/domain.ts';
import { fetchPublicReceipt, updatePublicReceiptChecks } from '../lib/api.ts';
import { ReceiptPaperContent } from './ReceiptModal.tsx';

/**
 * 학생용 읽기전용 영수증 화면 (`/r/:token`).
 * 로그인 불필요, 교사용 정답·내부 메모 완전 배제, KaTeX 수식 + 검증된 SVG 도형 + 자가 체크 저장 지원.
 */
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
      <div className="public-receipt-page">
        <div className="card" style={{ maxWidth: 420, width: '100%', textAlign: 'center' }}>
          질문 영수증을 불러오고 있어요…
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="public-receipt-page">
        <div className="card" style={{ maxWidth: 440, width: '100%', textAlign: 'center' }}>
          <h2 style={{ marginTop: 0 }}>영수증을 찾을 수 없어요</h2>
          <p className="hint">공유 기한이 지났거나 주소가 잘못되었을 수 있어요. 선생님께 새 QR 코드를 요청해 주세요.</p>
          <a href="/" style={{ fontWeight: 700, color: 'var(--accent)' }}>← 배움잇다 홈으로</a>
        </div>
      </div>
    );
  }

  return (
    <div className="public-receipt-page">
      <div style={{ maxWidth: 410, width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span className="pill">학생용 질문 영수증</span>
        <button type="button" className="sm" onClick={() => window.print()}>
          <Printer size={14} /> 인쇄
        </button>
      </div>

      <ReceiptPaperContent
        snapshot={snapshot}
        interactiveChecks={checks}
        onToggleCheck={toggleCheck}
      />

      <p className="hint" style={{ textAlign: 'center', maxWidth: 400 }}>
        질문 왼쪽 네모 칸을 눌러 완료 표시를 남길 수 있어요.
        {expiresAt && ` (열람 만료: ${new Date(expiresAt).toLocaleDateString('ko-KR')})`}
      </p>
    </div>
  );
}
