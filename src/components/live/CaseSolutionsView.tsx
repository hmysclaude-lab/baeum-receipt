import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Compass, Link2, NotebookPen } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import type { StudentCase } from '../../types/domain.ts';
import type { SubmissionItemSummary, SubmissionSummary } from '../../lib/liveApi.ts';
import {
  AtiDashboardHint,
  AtiTag,
  TeacherLiveView,
  useAtiDashboardHint,
} from './TeacherLiveView.tsx';
import { formatShortDateTime, isRecentlyWriting, parseTimestampMs } from './liveStatus.ts';
import '../../styles/live.css';

const STAGE_ORDER: Record<string, number> = {
  scan: 0,
  express: 1,
  feedback: 2,
  reflect: 3,
};

export function stageShortCode(stage: string): string {
  switch (stage) {
    case 'scan':
      return 'S';
    case 'express':
      return 'E';
    case 'feedback':
      return 'P';
    case 'reflect':
      return 'R';
    default:
      return stage.slice(0, 1).toUpperCase() || '?';
  }
}

export function stageTabLabel(stage: string): string {
  switch (stage) {
    case 'scan':
      return 'S · 출발점';
    case 'express':
      return 'E · 사고 드러내기';
    case 'feedback':
      return 'P · 피드백';
    case 'reflect':
      return 'R · 성찰';
    default:
      return stage;
  }
}

/** True when the server marks this receipt's pad as a case-level shared note (contract field `shared`). */
export function isSharedSubmission(row: SubmissionSummary): boolean {
  return row.shared === true;
}

/** Sort receipts in pedagogical stage order S → E → P(F) → R, then issuance time ascending. */
export function sortReceiptsByStage(list: SubmissionSummary[]): SubmissionSummary[] {
  return [...list].sort((a, b) => {
    const oa = STAGE_ORDER[a.stage] ?? 9;
    const ob = STAGE_ORDER[b.stage] ?? 9;
    if (oa !== ob) return oa - ob;
    const ta = parseTimestampMs(a.createdAt) ?? 0;
    const tb = parseTimestampMs(b.createdAt) ?? 0;
    return ta - tb;
  });
}

export function itemNeedsTeacherReview(item: SubmissionItemSummary): boolean {
  const submitted = item.submitCount > 0 || Boolean(item.submittedAt);
  if (!submitted) return false;
  if (item.teacherVerdict !== null) return false;
  return item.correct === null || item.correct === false;
}

export function submissionNeedsReviewCount(row: SubmissionSummary): number {
  return row.items.filter(itemNeedsTeacherReview).length;
}

export function submissionStatusBadge(
  row: SubmissionSummary,
  now = Date.now(),
): { label: string; variant: 'info' | 'warning' | 'success' | 'neutral' } {
  if (row.items.some((it) => isRecentlyWriting(it.lastStudentAt, now))) {
    return { label: '작성 중', variant: 'info' };
  }
  if (submissionNeedsReviewCount(row) > 0) {
    return { label: '확인 필요', variant: 'warning' };
  }
  if (row.items.some((it) => it.submitCount > 0 || Boolean(it.submittedAt))) {
    return { label: '제출됨', variant: 'success' };
  }
  if (row.items.some((it) => it.strokeCount > 0)) {
    return { label: '필기 있음', variant: 'info' };
  }
  return { label: '작성 전', variant: 'neutral' };
}

/**
 * Computes the human-readable shared-note label for a receipt among siblings in the same case.
 * Returns e.g. "S·E 영수증과 같은 노트" when S and E share the core-problem note.
 * Reflect (R) receipts use per-item notes and return null here.
 */
export function computeSharedNoteLabel(
  target: SubmissionSummary,
  siblings: SubmissionSummary[],
): string | null {
  if (!isSharedSubmission(target)) return null;
  if (!target.items.some((it) => it.key === 'problem')) return null;

  const peers = sortReceiptsByStage(
    siblings.filter(
      (r) =>
        r.shareEnabled &&
        r.memoEnabled &&
        isSharedSubmission(r) &&
        r.items.some((it) => it.key === 'problem') &&
        (target.caseId ? r.caseId === target.caseId : r.receiptId === target.receiptId),
    ),
  );

  const uniqueCodes: string[] = [];
  for (const p of peers) {
    const code = stageShortCode(p.stage);
    if (!uniqueCodes.includes(code)) uniqueCodes.push(code);
  }

  if (peers.length >= 2) {
    if (uniqueCodes.length >= 2) {
      return `${uniqueCodes.join('·')} 영수증과 같은 노트`;
    }
    return `같은 사례 ${uniqueCodes[0] || ''} 영수증 ${peers.length}장과 같은 노트`;
  }
  return '사례 핵심 문제 공유 노트';
}

export interface CaseSolutionsViewProps {
  studentCase?: StudentCase | null;
  studentLabel?: string;
  unitLabel?: string;
  title?: string;
  receipts: SubmissionSummary[];
  initialReceiptId?: string | null;
  onBack: () => void;
  onOpenCaseWorkspace?: () => void;
  onToast: (msg: string) => void;
  onReceiptRevoked?: (receiptId: string) => void;
}

export function CaseSolutionsView({
  studentCase = null,
  studentLabel: studentLabelProp,
  unitLabel: unitLabelProp,
  title: titleProp,
  receipts,
  initialReceiptId = null,
  onBack,
  onOpenCaseWorkspace,
  onToast,
  onReceiptRevoked,
}: CaseSolutionsViewProps) {
  const [revokedIds, setRevokedIds] = useState<string[]>([]);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [atiHintSeen, dismissAtiHint] = useAtiDashboardHint();

  const activeReceipts = useMemo(() => {
    const filtered = receipts.filter(
      (r) => r.shareEnabled && r.memoEnabled && !revokedIds.includes(r.receiptId),
    );
    return sortReceiptsByStage(filtered);
  }, [receipts, revokedIds]);

  const [selectedReceiptId, setSelectedReceiptId] = useState<string>(
    () => initialReceiptId || activeReceipts[0]?.receiptId || '',
  );

  useEffect(() => {
    if (initialReceiptId && activeReceipts.some((r) => r.receiptId === initialReceiptId)) {
      setSelectedReceiptId(initialReceiptId);
    }
  }, [initialReceiptId, activeReceipts]);

  // Keep selected tab valid if receipts change or one is revoked
  useEffect(() => {
    if (activeReceipts.length === 0) return;
    if (!activeReceipts.some((r) => r.receiptId === selectedReceiptId)) {
      setSelectedReceiptId(activeReceipts[0].receiptId);
    }
  }, [activeReceipts, selectedReceiptId]);

  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);

  // Lock background page scroll while CaseSolutionsView runs as a full-screen sheet on phones (<= 599px)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 599px)');
    const prevOverflow = document.body.style.overflow;
    const sync = () => {
      document.body.style.overflow = mq.matches ? 'hidden' : prevOverflow;
    };
    sync();
    mq.addEventListener('change', sync);
    return () => {
      mq.removeEventListener('change', sync);
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  // Count how many receipts per stage so repeated stages get #1, #2 disambiguators
  const stageTotals = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of activeReceipts) {
      map.set(r.stage, (map.get(r.stage) ?? 0) + 1);
    }
    return map;
  }, [activeReceipts]);

  const tabMetaList = useMemo(() => {
    const seen = new Map<string, number>();
    return activeReceipts.map((r) => {
      const idx = (seen.get(r.stage) ?? 0) + 1;
      seen.set(r.stage, idx);
      const total = stageTotals.get(r.stage) ?? 1;
      const base = stageTabLabel(r.stage);
      const label = total > 1 ? `${base} #${idx}` : base;
      const status = submissionStatusBadge(r, nowTick);
      const sharedLabel = computeSharedNoteLabel(r, activeReceipts);
      return { receipt: r, label, status, sharedLabel };
    });
  }, [activeReceipts, stageTotals, nowTick]);

  const activeMeta =
    tabMetaList.find((m) => m.receipt.receiptId === selectedReceiptId) ?? tabMetaList[0] ?? null;
  const anyAtiUrl = activeReceipts.some((r) => r.items.some((it) => Boolean(it.atiUrl)));
  const activeHasAti = Boolean(activeMeta?.receipt.items.some((it) => Boolean(it.atiUrl)));

  const displayStudent =
    studentLabelProp ||
    studentCase?.studentLabel ||
    activeReceipts[0]?.studentLabel ||
    '미기입';
  const displayUnit =
    unitLabelProp ||
    activeReceipts[0]?.unitLabel ||
    titleProp ||
    studentCase?.title ||
    '';

  const handleReceiptRevoked = (revokedId: string) => {
    const remaining = activeReceipts.filter((r) => r.receiptId !== revokedId);
    setRevokedIds((prev) => (prev.includes(revokedId) ? prev : [...prev, revokedId]));
    onReceiptRevoked?.(revokedId);
    if (remaining.length > 0) {
      setSelectedReceiptId(remaining[0].receiptId);
    } else {
      onBack();
    }
  };

  return (
    <section
      className="case-solutions-view"
      aria-labelledby="case-solutions-heading"
      data-case-solutions-id={studentCase?.id || activeReceipts[0]?.caseId || ''}
    >
      <div className="case-solutions-topbar">
        <div className="case-solutions-head-row">
          <Button
            label="돌아가기"
            variant="secondary"
            size="md"
            icon={<ArrowLeft size={15} />}
            onClick={onBack}
          />
          <div className="case-solutions-meta">
            <h1 id="case-solutions-heading" className="case-solutions-heading">
              학생 {displayStudent} 풀이
              <Badge label={`영수증 ${activeReceipts.length}장`} variant="info" />
            </h1>
            {displayUnit && <p className="hint" style={{ margin: 0 }}>{displayUnit}</p>}
          </div>
          {onOpenCaseWorkspace && (
            <Button
              label="진단 화면"
              variant="secondary"
              size="md"
              icon={<Compass size={15} />}
              onClick={onOpenCaseWorkspace}
            />
          )}
        </div>

        {tabMetaList.length > 0 && (
          <div className="case-solutions-tabs-wrap" data-stage-tabs="true">
            <TabList
              role="tablist"
              value={activeMeta?.receipt.receiptId || ''}
              onChange={setSelectedReceiptId}
              size="md"
              hasDivider
              overflow="auto"
            >
              {tabMetaList.map(({ receipt, label, status }) => (
                <Tab
                  key={receipt.receiptId}
                  value={receipt.receiptId}
                  label={label}
                  endContent={
                    <span
                      className="case-stage-tab-end"
                      data-stage-tab={receipt.stage}
                      data-receipt-id={receipt.receiptId}
                    >
                      <Badge label={status.label} variant={status.variant} />
                    </span>
                  }
                />
              ))}
            </TabList>
          </div>
        )}
      </div>

      <div className="case-solutions-scroll">
        {!activeMeta ? (
          <div className="card">
            <EmptyState
              title="공유 중인 학생 풀이 영수증이 없습니다"
              description="진단 화면에서 S·E·P·R 영수증을 메모장 켜짐으로 발급하면 이 화면에 단계별 탭으로 자동 정리됩니다."
              icon={<NotebookPen size={26} aria-hidden="true" />}
              actions={
                onOpenCaseWorkspace ? (
                  <Button
                    label="사례 진단 화면 열기"
                    variant="primary"
                    size="lg"
                    onClick={onOpenCaseWorkspace}
                  />
                ) : (
                  <Button label="돌아가기" variant="secondary" size="lg" onClick={onBack} />
                )
              }
            />
          </div>
        ) : (
          <>
            <AtiDashboardHint visible={anyAtiUrl} seen={atiHintSeen} onDismiss={dismissAtiHint} />
            <div className="case-solutions-active-strip" data-active-stage={activeMeta.receipt.stage}>
              <div className="case-solutions-active-info">
                <strong>{activeMeta.label}</strong>
                <span className="meta-tag muted">{activeMeta.receipt.serialNo}</span>
                <span className="hint">발급 {formatShortDateTime(activeMeta.receipt.createdAt)}</span>
              </div>
              {(activeHasAti || activeMeta.sharedLabel || activeMeta.receipt.stage === 'reflect') && (
                <div className="case-solutions-active-badges">
                  {activeHasAti && <AtiTag />}
                  {activeMeta.sharedLabel ? (
                    <span className="shared-note-pill" data-shared-note-banner="true">
                      <Link2 size={14} aria-hidden="true" />
                      <span>{activeMeta.sharedLabel}</span>
                    </span>
                  ) : activeMeta.receipt.stage === 'reflect' ? (
                    <span className="meta-tag muted">재구성 문항 개별 노트</span>
                  ) : null}
                </div>
              )}
            </div>

            <TeacherLiveView
              key={activeMeta.receipt.receiptId}
              receiptId={activeMeta.receipt.receiptId}
              initialSummary={activeMeta.receipt}
              embedded
              sharedNoteLabel={activeMeta.sharedLabel}
              onBack={onBack}
              onToast={onToast}
              onReceiptRevoked={handleReceiptRevoked}
            />
          </>
        )}
      </div>
    </section>
  );
}
