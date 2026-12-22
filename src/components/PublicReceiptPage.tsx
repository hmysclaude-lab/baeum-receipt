import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AlertCircle, Printer } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import type { ReceiptSnapshot } from '../types/domain.ts';
import type { LiveItemKey } from '../lib/live/protocol.ts';
import { liveItemsForSnapshot } from '../lib/live/answerKey.ts';
import { useLiveSolution } from '../lib/live/useLiveSolution.ts';
import type { PublicAtiInfo } from '../lib/atiApi.ts';
import { sheetItemFromSnapshot } from '../lib/sheet/item.ts';
import type { SheetItem } from '../lib/sheet/types.ts';
import { useLivePadSheet, type PadPaper } from '../lib/sheet/usePadSheet.ts';
import { ReceiptTokenProvider } from '../lib/illustration/ReceiptTokenContext.tsx';
import {
  ApiHttpError,
  fetchPublicReceipt,
  updatePublicReceiptChecks,
  type PublicReceiptLiveInfo,
} from '../lib/api.ts';
import { HStepsIcon, type HStepsIconKey } from './HStepsIcon.tsx';
import { ReceiptPaperContent } from './ReceiptModal.tsx';
import { StudentSolutionPad, isSheetLayoutMode } from './live/StudentSolutionPad.tsx';
import { connectionChipInfo } from './live/liveStatus.ts';
import '../styles/live.css';
import '../styles/student-receipt.css';

export type PublicReceiptSiblingStage = 'scan' | 'express' | 'feedback' | 'reflect';
export type PublicReceiptSiblingStatus = 'none' | 'writing' | 'submitted';

export interface PublicReceiptSibling {
  token: string;
  url: string;
  stage: PublicReceiptSiblingStage;
  serialNo: string;
  issuedAt: string;
  current: boolean;
  hasPad: boolean;
  status: PublicReceiptSiblingStatus;
}

interface ExtendedPublicReceiptResponse {
  snapshot: ReceiptSnapshot;
  studentChecks: Record<string, boolean>;
  expiresAt: string;
  live?: PublicReceiptLiveInfo & { shared?: boolean };
  siblings?: PublicReceiptSibling[];
  ati?: PublicAtiInfo;
}

const STAGE_TAB_META: Readonly<Record<PublicReceiptSiblingStage, { code: string; name: string; icon: HStepsIconKey }>> = {
  scan: { code: 'S', name: '출발점', icon: 'scan' },
  express: { code: 'E', name: '사고', icon: 'express' },
  feedback: { code: 'F', name: '피드백', icon: 'feedback' },
  reflect: { code: 'R', name: '성찰', icon: 'reflect' },
};

const SIBLING_STATUS_LABEL: Readonly<Record<PublicReceiptSiblingStatus, string>> = {
  none: '작성 전',
  writing: '작성 중',
  submitted: '제출됨',
};

function isSiblingStage(value: unknown): value is PublicReceiptSiblingStage {
  return value === 'scan' || value === 'express' || value === 'feedback' || value === 'reflect';
}

function normalizeSiblingStatus(value: unknown): PublicReceiptSiblingStatus {
  if (value === 'writing' || value === 'submitted') return value;
  return 'none';
}

function normalizeAtiInfo(raw: unknown): PublicAtiInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as { status?: unknown; items?: unknown };
  if (rec.status !== 'ready' && rec.status !== 'pending') return null;
  if (!Array.isArray(rec.items)) return null;
  const items = rec.items.filter((k): k is LiveItemKey => k === 'problem' || k === 'reconstructed');
  if (items.length === 0) return null;
  return { status: rec.status, items };
}

/** How long a paper placeholder stands alone before the receipt shows the item above it (SHEET-CONTRACT 5.10). */
export const PAPER_PLACEHOLDER_ITEM_MS = 1500;

/** The pad shows a placeholder for its paper: before the first hello, or while its own sheet is being laid out. */
export function paperIsPlaceholder(paper: PadPaper): boolean {
  return paper.mode === 'loading' || (paper.mode === 'preparing' && !paper.sheet);
}

/**
 * Whether the receipt leaves a slot's exam item out (SHEET-CONTRACT 5.1): only while the pad body is on screen
 * and its paper prints the item (a sheet, or the draft being proposed). While a placeholder stands in for the
 * paper the item stays out for 1.5 s and then comes back above it, so a slow connection can still read the
 * problem. Blank paper and the refresh line keep the item where it is today.
 */
export function receiptLeavesItemOut(paper: PadPaper, bodyShown: boolean, placeholderSlow: boolean): boolean {
  if (!bodyShown) return false;
  if (paper.mode === 'sheet' || paper.mode === 'preparing') return paper.sheet ? true : !placeholderSlow;
  if (paper.mode === 'loading') return !placeholderSlow;
  return false;
}

/**
 * What a slot of this receipt prints (`useLivePadSheet`'s source): undefined while the receipt is not loaded,
 * null when the slot is not one of its pads or has no item. The room prints its own copy from the same snapshot.
 */
function sheetSourceFor(
  snapshot: ReceiptSnapshot | null,
  slot: LiveItemKey,
  liveItems: readonly LiveItemKey[],
): SheetItem | null | undefined {
  if (!snapshot) return undefined;
  if (!liveItems.includes(slot)) return null;
  return sheetItemFromSnapshot(snapshot, slot);
}

function resolveSiblingHref(sib: PublicReceiptSibling): string {
  const isLegacyHex = /^[a-f0-9]{32}$/i.test(sib.token);
  const fallback = isLegacyHex ? `/r/${encodeURIComponent(sib.token)}` : `/${encodeURIComponent(sib.token)}`;
  if (!sib.url) return fallback;
  try {
    const parsed = new URL(sib.url, window.location.origin);
    if (parsed.pathname && parsed.pathname !== '/') {
      return `${parsed.pathname}${parsed.search}`;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

/** 바로 열지 못한 영수증을 스스로 다시 여는 횟수. 그 뒤에는 [다시 시도]를 누를 때만 연다. */
export const RECEIPT_RETRIES = 4;

/** 다시 열기까지 기다리는 시간: 2~6초, 4~12초, 8~24초, 16~48초. 같이 막힌 반이 같이 돌아오지 않게 흩어 놓는다. */
export function receiptRetryDelay(attempt: number): number {
  return 2_000 * 2 ** attempt * (1 + 2 * Math.random());
}

/** 없는 영수증이 아니라 지금 열지 못한 영수증이다: 까닭과 할 일을 알린다. */
function receiptProblemText(err: unknown, retrying: boolean): string {
  const why =
    err instanceof ApiHttpError
      ? err.status === 429
        ? '지금 접속이 몰려 있습니다.'
        : '서버가 잠시 응답하지 않습니다.'
      : '인터넷 연결이 불안정합니다.';
  const next = retrying ? '잠시 뒤 자동으로 다시 엽니다.' : '1분쯤 뒤에 [다시 시도]를 눌러 주세요.';
  return `${why} ${next} 새 QR 코드는 필요하지 않습니다.`;
}

export function PublicReceiptPage({ token }: { token: string }) {
  const [loading, setLoading] = useState(true);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<ReceiptSnapshot | null>(null);
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const [expiresAt, setExpiresAt] = useState<string>('');
  const [liveInfo, setLiveInfo] = useState<PublicReceiptLiveInfo | null>(null);
  const [liveShared, setLiveShared] = useState(false);
  const [siblings, setSiblings] = useState<PublicReceiptSibling[]>([]);
  const [atiInfo, setAtiInfo] = useState<PublicAtiInfo | null>(null);
  const [liveReconnecting, setLiveReconnecting] = useState(false);
  const [stageTabsHeight, setStageTabsHeight] = useState(0);
  const [dockHeight, setDockHeight] = useState(0);
  /** Per slot, whether its pad body is on screen (reported by the pad); a pad that has not said is. */
  const [padBodyShown, setPadBodyShown] = useState<Partial<Record<LiveItemKey, boolean>>>({});
  const [placeholderSlow, setPlaceholderSlow] = useState(false);

  const stageTabsShellRef = useRef<HTMLDivElement | null>(null);
  const activeTabRef = useRef<HTMLAnchorElement | null>(null);
  const atiNavigatedRef = useRef(false);
  const fetchSeqRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadReceipt = useCallback(
    /** `silent`: the page keeps what it shows meanwhile. `attempt`: how many automatic retries came before this one. */
    (silent: boolean, attempt = 0) => {
      const seq = ++fetchSeqRef.current;
      if (!silent) setLoading(true);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      fetchPublicReceipt(token)
        .then((res) => {
          if (seq !== fetchSeqRef.current) return;
          setLoadProblem(null);
          if (res) {
            const ext = res as ExtendedPublicReceiptResponse;
            setSnapshot(ext.snapshot);
            setChecks(ext.studentChecks || {});
            setExpiresAt(ext.expiresAt);
            setLiveInfo(ext.live ?? null);
            setLiveShared(Boolean(ext.live?.shared));
            setAtiInfo(normalizeAtiInfo(ext.ati));
            const rawSiblings = Array.isArray(ext.siblings) ? ext.siblings : [];
            setSiblings(
              rawSiblings
                .filter((s): s is PublicReceiptSibling => Boolean(s && typeof s.token === 'string' && isSiblingStage(s.stage)))
                .map((s) => ({
                  ...s,
                  status: normalizeSiblingStatus(s.status),
                })),
            );
          } else if (!silent) {
            setSnapshot(null);
            setLiveInfo(null);
            setLiveShared(false);
            setAtiInfo(null);
            setSiblings([]);
          }
        })
        .catch((err: unknown) => {
          if (seq !== fetchSeqRef.current) return;
          const retrying = attempt < RECEIPT_RETRIES;
          setLoadProblem(receiptProblemText(err, retrying));
          if (retrying) retryTimerRef.current = setTimeout(() => loadReceipt(true, attempt + 1), receiptRetryDelay(attempt));
        })
        .finally(() => {
          if (!silent && seq === fetchSeqRef.current) setLoading(false);
        });
    },
    [token],
  );

  useEffect(() => {
    atiNavigatedRef.current = false;
    loadReceipt(false);
    return () => {
      fetchSeqRef.current += 1;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [loadReceipt]);

  const live = useLiveSolution({
    mode: 'student',
    token,
    wsUrl: liveInfo?.wsUrl ?? null,
    enabled: Boolean(liveInfo) && !liveReconnecting,
  });

  const liveStatusRef = useRef(live.status);
  liveStatusRef.current = live.status;

  // Release liveReconnecting only AFTER React commits enabled=false so useLiveSolution always re-opens cleanly
  useEffect(() => {
    if (!liveReconnecting) return;
    const id = setTimeout(() => setLiveReconnecting(false), 0);
    return () => clearTimeout(id);
  }, [liveReconnecting]);

  const triggerLiveReconnect = useCallback(() => {
    setLiveReconnecting(true);
  }, []);

  // Returning from ATIMATH (Back button / bfcache pageshow or tab focus): refresh receipt, stage tabs, and live room
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted && !atiNavigatedRef.current) return;
      atiNavigatedRef.current = false;
      loadReceipt(true);
      if (event.persisted || liveStatusRef.current !== 'live') {
        triggerLiveReconnect();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState !== 'visible' || !atiNavigatedRef.current) return;
      atiNavigatedRef.current = false;
      loadReceipt(true);
      if (liveStatusRef.current !== 'live') {
        triggerLiveReconnect();
      }
    };
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [loadReceipt, triggerLiveReconnect]);

  const handleAtiNavigate = useCallback(() => {
    atiNavigatedRef.current = true;
  }, []);

  const handleDockHeightChange = useCallback((heightPx: number) => {
    setDockHeight((prev) => (prev === heightPx ? prev : heightPx));
  }, []);

  // Measure sticky stage tab height so the collapsible problem dock pins cleanly underneath
  useEffect(() => {
    const el = stageTabsShellRef.current;
    if (!el || siblings.length === 0) {
      setStageTabsHeight(0);
      return;
    }
    const update = () => {
      const next = Math.ceil(el.getBoundingClientRect().height);
      setStageTabsHeight((prev) => (prev === next ? prev : next));
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [siblings.length]);

  // Keep the active stage tab visible inside the horizontal scroll bar on phones
  useEffect(() => {
    const active = activeTabRef.current;
    if (!active) return;
    try {
      active.scrollIntoView({ behavior: 'auto', inline: 'center', block: 'nearest' });
    } catch {
      /* scrollIntoView options unsupported */
    }
  }, [token, siblings]);

  const toggleCheck = (id: string) => {
    const next = { ...checks, [id]: !checks[id] };
    setChecks(next);
    updatePublicReceiptChecks(token, next).catch(() => {});
  };

  const liveItems: LiveItemKey[] = useMemo(
    () =>
      liveInfo && snapshot
        ? liveInfo.items.length > 0
          ? liveInfo.items
          : liveItemsForSnapshot(snapshot)
        : [],
    [liveInfo, snapshot],
  );
  const hasLivePad = Boolean(liveInfo && liveItems.length > 0);
  const hasStageTabs = siblings.length > 0;

  // The paper of each pad (SHEET-CONTRACT 4.3, 5.1): one call per slot, passed down to the pad.
  const problemSource = useMemo(() => sheetSourceFor(snapshot, 'problem', liveItems), [snapshot, liveItems]);
  const reconstructedSource = useMemo(
    () => sheetSourceFor(snapshot, 'reconstructed', liveItems),
    [snapshot, liveItems],
  );
  const problemPaper = useLivePadSheet(live, 'problem', problemSource);
  const reconstructedPaper = useLivePadSheet(live, 'reconstructed', reconstructedSource);
  const papers: Readonly<Record<LiveItemKey, PadPaper>> = { problem: problemPaper, reconstructed: reconstructedPaper };

  const bodyShownHandlers = useMemo(() => {
    const handler = (item: LiveItemKey) => (shown: boolean) =>
      setPadBodyShown((prev) => (prev[item] === shown ? prev : { ...prev, [item]: shown }));
    return { problem: handler('problem'), reconstructed: handler('reconstructed') } as const;
  }, []);

  // A placeholder that lasts longer than 1.5 s brings the item back above it (5.10).
  const waitingForPaper = hasLivePad && liveItems.some((item) => paperIsPlaceholder(papers[item]));
  useEffect(() => {
    if (!waitingForPaper) {
      setPlaceholderSlow(false);
      return;
    }
    const id = setTimeout(() => setPlaceholderSlow(true), PAPER_PLACEHOLDER_ITEM_MS);
    return () => clearTimeout(id);
  }, [waitingForPaper]);
  const hasAnyAti = Boolean(atiInfo && liveItems.some((item) => atiInfo.items.includes(item)));

  // Compute live progress status for the current tab once live state has hydrated
  const currentLiveStatus: PublicReceiptSiblingStatus | null = useMemo(() => {
    if (!hasLivePad || !live.state) return null;
    let submitted = false;
    let writing = false;
    for (const key of liveItems) {
      const itemState = live.itemOf(key);
      if (itemState.submitCount > 0) {
        submitted = true;
        break;
      }
      if (
        live.strokesOf(key).length > 0 ||
        Boolean(itemState.answer?.text?.trim()) ||
        Boolean(itemState.answer?.choiceId)
      ) {
        writing = true;
      }
    }
    if (submitted) return 'submitted';
    if (writing) return 'writing';
    return 'none';
  }, [hasLivePad, live, liveItems]);

  // Number duplicate stages (e.g. R · 성찰 1, R · 성찰 2) so students can distinguish multiple receipts in one stage
  const siblingLabels = useMemo(() => {
    const totals: Record<string, number> = {};
    for (const s of siblings) {
      totals[s.stage] = (totals[s.stage] ?? 0) + 1;
    }
    const seen: Record<string, number> = {};
    return siblings.map((s) => {
      const meta = STAGE_TAB_META[s.stage];
      const idx = (seen[s.stage] = (seen[s.stage] ?? 0) + 1);
      const suffix = totals[s.stage] > 1 ? ` ${idx}` : '';
      return `${meta.code} · ${meta.name}${suffix}`;
    });
  }, [siblings]);

  if (loading) {
    return (
      <main className="public-receipt-page">
        <div className="card" style={{ maxWidth: 420, width: '100%', textAlign: 'center' }} role="status">
          질문 영수증을 불러오는 중입니다.
        </div>
      </main>
    );
  }

  if (!snapshot && loadProblem) {
    return (
      <main className="public-receipt-page">
        <div className="card" style={{ maxWidth: 440, width: '100%' }} role="status">
          <EmptyState
            title="영수증을 아직 열지 못했습니다"
            description={loadProblem}
            actions={<Button label="다시 시도" variant="primary" size="lg" onClick={() => loadReceipt(false)} />}
          />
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
  const sheetSlots: Partial<Record<LiveItemKey, boolean>> = {};
  if (hasLivePad) {
    for (const item of liveItems) {
      if (receiptLeavesItemOut(papers[item], padBodyShown[item] ?? true, placeholderSlow)) sheetSlots[item] = true;
    }
  }
  const hasSheetPad = hasLivePad && liveItems.some((item) => isSheetLayoutMode(papers[item].mode));
  const chip = connectionChipInfo(live.status);
  const singleDocked = liveItems.length === 1;
  const pageStyle = {
    '--sr-sticky-top': `${stageTabsHeight}px`,
    '--sr-dock-height': `${singleDocked ? dockHeight : 0}px`,
  } as CSSProperties;

  return (
    <ReceiptTokenProvider token={token}>
      <main
        className={`public-receipt-page${hasLivePad ? ' has-live-pad' : ''}${hasStageTabs ? ' has-stage-tabs' : ''}${
          hasSheetPad ? ' has-sheet-pad' : ''
        }`}
        style={pageStyle}
      >
      {hasStageTabs && (
        <div ref={stageTabsShellRef} className="sr-stage-tabs-shell">
          <nav
            className={`sr-stage-tabs${hasLivePad ? ' has-live-pad' : ''}`}
            aria-label="단계별 영수증 이동"
            data-stage-tabs="true"
          >
            {siblings.map((sib, idx) => {
              const meta = STAGE_TAB_META[sib.stage];
              const isCurrent = sib.current || sib.token.toUpperCase() === token.toUpperCase();
              const effectiveStatus: PublicReceiptSiblingStatus =
                isCurrent && currentLiveStatus !== null ? currentLiveStatus : sib.status;
              const statusLabel = SIBLING_STATUS_LABEL[effectiveStatus];
              const href = resolveSiblingHref(sib);
              return (
                <a
                  key={sib.token}
                  ref={isCurrent ? activeTabRef : undefined}
                  href={href}
                  className={`sr-stage-tab${isCurrent ? ' is-current' : ''}`}
                  aria-current={isCurrent ? 'page' : undefined}
                  data-sibling-token={sib.token}
                  data-sibling-stage={sib.stage}
                  data-sibling-status={effectiveStatus}
                  data-sibling-has-pad={sib.hasPad ? 'true' : 'false'}
                >
                  <HStepsIcon stage={meta.icon} size={22} className="sr-stage-tab-icon" />
                  <span className="sr-stage-tab-text">
                    <span className="sr-stage-tab-name">{siblingLabels[idx]}</span>
                    <span className={`sr-stage-tab-status is-${effectiveStatus}`}>
                      <span className="sr-stage-tab-dot" aria-hidden="true" />
                      <span>{statusLabel}</span>
                    </span>
                  </span>
                </a>
              );
            })}
          </nav>
        </div>
      )}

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
        sheetSlots={sheetSlots}
        renderItemPad={
          hasLivePad
            ? (item) => {
                if (!liveItems.includes(item)) return null;
                const itemHasAti = Boolean(atiInfo && atiInfo.items.includes(item));
                return (
                  <StudentSolutionPad
                    item={item}
                    live={live}
                    choices={item === 'reconstructed' ? snapshot.reconstructedItem?.choices : undefined}
                    problemText={
                      item === 'problem' ? snapshot.problemText : snapshot.reconstructedItem?.prompt
                    }
                    problemHeading={
                      item === 'problem'
                        ? '핵심 문제'
                        : snapshot.reconstructedItem?.difficultyLabel
                          ? `${snapshot.reconstructedItem.difficultyLabel} · 재구성 문항`
                          : '재구성 문항'
                    }
                    problemFigure={item === 'reconstructed' ? snapshot.reconstructedItem?.figure : snapshot.problemFigure}
                    problemIllustration={item === 'reconstructed' ? snapshot.reconstructedItem?.illustration : snapshot.problemIllustration}
                    problemFigureText={item === 'reconstructed' ? snapshot.reconstructedItem?.figureText : snapshot.problemFigureText}
                    problemFigurePresentation={
                      item === 'reconstructed' ? snapshot.reconstructedItem?.figurePresentation : snapshot.problemFigurePresentation
                    }
                    problemBox={item === 'reconstructed' ? snapshot.reconstructedItem?.box : undefined}
                    problemPoints={item === 'reconstructed' ? snapshot.reconstructedItem?.points : undefined}
                    problemHint={item === 'reconstructed' ? snapshot.reconstructedItem?.hint : undefined}
                    sharedNote={item === 'problem' && liveShared}
                    docked={singleDocked}
                    onDockHeightChange={singleDocked ? handleDockHeightChange : undefined}
                    atiToken={itemHasAti ? token : undefined}
                    atiStatus={itemHasAti ? atiInfo?.status : undefined}
                    onAtiNavigate={itemHasAti ? handleAtiNavigate : undefined}
                    paper={papers[item]}
                    onBodyShownChange={bodyShownHandlers[item]}
                  />
                );
              }
            : undefined
        }
      />

      <p className="hint" style={{ textAlign: 'center', maxWidth: hasLivePad ? 820 : 400 }}>
        {hasAnyAti
          ? 'ATIMATH에서 쓴 풀이와 제출은 이 영수증에 자동으로 저장됩니다.'
          : hasLivePad
            ? '풀이 메모장은 자동으로 저장됩니다. 답을 입력한 뒤 [제출]을 눌러 선생님께 전달해 주세요.'
            : '질문 왼쪽 네모 칸을 눌러 완료 표시를 남길 수 있습니다.'}
        {expiresAt && ` (열람 만료: ${new Date(expiresAt).toLocaleDateString('ko-KR')})`}
      </p>
      </main>
    </ReceiptTokenProvider>
  );
}
