import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  History,
  Link2,
  Lock,
  PenTool,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Switch } from '@astryxdesign/core/Switch';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { emptyItemState, type LiveItemKey, type StudentAnswer } from '../../lib/live/protocol.ts';
import { useLiveSolution, type LiveSolutionApi } from '../../lib/live/useLiveSolution.ts';
import {
  fetchLiveWorkspace,
  patchReceiptLive,
  type LiveWorkspace,
  type SubmissionSummary,
} from '../../lib/liveApi.ts';
import { revokeShareableReceipt } from '../../lib/api.ts';
import type { SheetNote } from '../../lib/sheet/types.ts';
import { useLivePadSheet } from '../../lib/sheet/usePadSheet.ts';
import { choiceMark } from '../exam/ExamItem.tsx';
import { VariantScratchpadCanvas } from '../hsteps/VariantScratchpadCanvas.tsx';
import { MathText } from '../MathText.tsx';
import { AtiButton } from '../AtiButton.tsx';
import { ReplayPlayer } from './ReplayPlayer.tsx';
import {
  connectionChipInfo,
  formatShortTime,
  isRecentlyWriting,
  liveItemLabel,
} from './liveStatus.ts';
import '../../styles/live.css';

const TEACHER_PEN_RED = '#e03131';
const ATI_DASHBOARD_HINT_KEY = 'baeum_ati_dashboard_hint_seen_v1';
const ATI_HINT_EVENT = 'baeum:ati-dashboard-hint-seen';

/** Texts of the teacher's pads when the item is printed on the paper (SHEET-CONTRACT 5.2, 5.10), for the screen and its tests. */
export const TEACHER_SHEET_TEXT = Object.freeze({
  loading: '풀이 종이를 준비하고 있어요',
  preparing: '문제지를 준비하고 있어요. 곧 쓸 수 있어요.',
  changed: '이 종이에는 처음 발급한 문항이 인쇄되어 있어요.',
  reload: '새 문제지를 보려면 화면을 새로 고쳐 주세요.',
  reloadButton: '새로 고침',
});

/** File name (without extension) of 「그림으로 저장」 on a teacher pad: `<학생> <핵심 문제|재구성 문항> 풀이` (5.2). */
export function teacherSheetExportName(studentLabel: string, item: LiveItemKey): string {
  return `${studentLabel.trim() || '학생'} ${liveItemLabel(item)} 풀이`;
}

/**
 * 「학생 답」: the mark and the text of the chosen choice (`③ 12`) when a list of the printed choices knows its id
 * (give the sheet on the paper first, then the receipt's item: the student picked from the paper's marks), else
 * `선택지 (id)` as before; then a written answer. Empty when there is no answer.
 */
export function studentAnswerText(
  answer: StudentAnswer | null | undefined,
  ...choiceLists: Array<ReadonlyArray<{ id: string; text: string }> | null | undefined>
): string {
  if (!answer) return '';
  const parts: string[] = [];
  if (answer.choiceId) {
    let chosen = `선택지 (${answer.choiceId})`;
    for (const list of choiceLists) {
      if (!Array.isArray(list)) continue;
      const index = list.findIndex((c) => c?.id === answer.choiceId);
      if (index < 0) continue;
      const text = typeof list[index].text === 'string' ? list[index].text.trim() : '';
      chosen = `${choiceMark(index)} ${text}`.trim();
      break;
    }
    parts.push(chosen);
  }
  if (answer.text?.trim()) parts.push(answer.text.trim());
  return parts.join(' · ');
}

export function readAtiDashboardHintSeen(): boolean {
  try {
    return localStorage.getItem(ATI_DASHBOARD_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function markAtiDashboardHintSeen(): void {
  try {
    localStorage.setItem(ATI_DASHBOARD_HINT_KEY, '1');
  } catch {
    // ignore storage errors
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(ATI_HINT_EVENT));
  }
}

export function useAtiDashboardHint(): [boolean, () => void] {
  const [seen, setSeen] = useState<boolean>(() => readAtiDashboardHintSeen());
  useEffect(() => {
    const onSeen = () => setSeen(true);
    window.addEventListener(ATI_HINT_EVENT, onSeen);
    return () => window.removeEventListener(ATI_HINT_EVENT, onSeen);
  }, []);
  const dismiss = useCallback(() => {
    markAtiDashboardHintSeen();
    setSeen(true);
  }, []);
  return [seen, dismiss];
}

/** Small non-interactive "ATIMATH" indicator shown beside items linked to an ATIMATH slide. */
export function AtiTag() {
  return (
    <span className="ati-inline-tag" data-ati-tag="true">
      <span className="ati-inline-tag-mark" aria-hidden="true">a</span>
      <span>ATIMATH</span>
    </span>
  );
}

/** Shown once on the first view with an ATIMATH dashboard link. */
export function AtiDashboardHint({
  visible,
  seen,
  onDismiss,
}: {
  visible: boolean;
  seen: boolean;
  onDismiss: () => void;
}) {
  if (!visible || seen) return null;
  return (
    <div className="ati-dashboard-hint" role="note" data-ati-dashboard-hint="true">
      <span className="ati-dashboard-hint-text">
        「탐구에서 보기」는 ATIMATH에 교사 계정으로 로그인되어 있어야 학생 대시보드가 열립니다.
      </span>
      <Button label="확인" variant="ghost" size="sm" onClick={onDismiss} />
    </div>
  );
}

export interface TeacherLiveViewProps {
  receiptId: string;
  initialSummary?: SubmissionSummary | null;
  /** Rendered inside CaseSolutionsView stage tabs (outer header & sheet owned by parent). */
  embedded?: boolean;
  /** Shared case-note label (e.g. "S·E 영수증과 같은 노트") shown on shared problem pads. */
  sharedNoteLabel?: string | null;
  onBack: () => void;
  onToast: (msg: string) => void;
  onReceiptRevoked?: (receiptId: string) => void;
}

export function TeacherLiveView({
  receiptId,
  initialSummary = null,
  embedded = false,
  sharedNoteLabel = null,
  onBack,
  onToast,
  onReceiptRevoked,
}: TeacherLiveViewProps) {
  const [mode, setMode] = useState<'live' | 'replay'>('live');
  const [workspace, setWorkspace] = useState<LiveWorkspace | null>(null);
  const [wsLoading, setWsLoading] = useState(true);
  const [wsError, setWsError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [atiHintSeen, dismissAtiHint] = useAtiDashboardHint();
  const isPhone = useMediaQuery('(max-width: 599px)');

  const live = useLiveSolution({
    mode: 'teacher',
    receiptId,
    enabled: true,
  });

  const loadWorkspace = useCallback(async () => {
    setWsLoading(true);
    setWsError(null);
    try {
      const ws = await fetchLiveWorkspace(receiptId);
      setWorkspace(ws);
    } catch (err) {
      setWsError(err instanceof Error ? err.message : '풀이 워크스페이스를 불러오지 못했습니다.');
    } finally {
      setWsLoading(false);
    }
  }, [receiptId]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  // Refresh relative "작성 중" indicator every 15s
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);

  // Lock background page scroll while standalone TeacherLiveView runs as a full-screen sheet on phones (<= 599px)
  useEffect(() => {
    if (embedded || typeof window === 'undefined') return;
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
  }, [embedded]);

  const handleModeChange = (next: string) => {
    const nextMode = next === 'replay' ? 'replay' : 'live';
    setMode(nextMode);
    if (nextMode === 'replay') {
      void loadWorkspace();
    }
  };

  const revealAnswers =
    live.state?.revealAnswers ??
    workspace?.state.revealAnswers ??
    initialSummary?.revealAnswers ??
    false;

  const handleToggleReveal = (checked: boolean) => {
    if (live.status !== 'closed' && live.status !== 'disabled') {
      live.setReveal(checked);
      onToast(
        checked
          ? '학생 화면에 ○/✕ 결과와 정답을 바로 공개합니다.'
          : '학생 화면에서 정답 공개를 껐습니다.',
      );
      return;
    }
    void patchReceiptLive(receiptId, { revealAnswers: checked })
      .then(() => {
        setWorkspace((prev) =>
          prev ? { ...prev, state: { ...prev.state, revealAnswers: checked } } : prev,
        );
        onToast(
          checked
            ? '학생 화면에 ○/✕ 결과와 정답을 공개했습니다.'
            : '학생 화면에서 정답 공개를 껐습니다.',
        );
      })
      .catch((err) => {
        onToast(err instanceof Error ? err.message : '정답 공개 설정을 변경하지 못했습니다.');
      });
  };

  const isSharedCaseNote = Boolean(sharedNoteLabel || initialSummary?.shared === true);

  const handleRevoke = async () => {
    if (revoking) return;
    if (
      !window.confirm(
        isSharedCaseNote
          ? '이 영수증의 공유를 끌까요? 이 링크에서는 더 이상 열 수 없습니다. 같은 사례의 다른 영수증이 공유 중이면 풀이 노트는 유지되며, 모든 영수증이 꺼지거나 만료되면 삭제됩니다.'
          : '이 영수증의 공유를 끌까요? 학생 기기에서 더 이상 열 수 없으며, 학생 풀이 기록도 함께 삭제됩니다.',
      )
    ) {
      return;
    }
    setRevoking(true);
    try {
      await revokeShareableReceipt(receiptId);
      onToast(
        isSharedCaseNote
          ? '이 영수증의 공유를 껐습니다. 다른 공유 영수증이 없으면 풀이 노트가 삭제됩니다.'
          : '영수증 공유를 끄고 학생 풀이 기록을 삭제했습니다.',
      );
      onReceiptRevoked?.(receiptId);
      if (!embedded) onBack();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '공유 비공개 전환에 실패했습니다.');
    } finally {
      setRevoking(false);
    }
  };

  const serialNo = workspace?.serialNo || initialSummary?.serialNo || '';
  const studentLabel = workspace?.studentLabel || initialSummary?.studentLabel || '학생';
  const unitLabel = workspace?.unitLabel || initialSummary?.unitLabel || '';

  // Resolve item keys from live state, workspace metadata, or initial summary
  const items: LiveItemKey[] = (() => {
    if (workspace?.items?.length) return workspace.items;
    if (initialSummary?.items?.length) return initialSummary.items.map((it) => it.key);
    const keys = Object.keys(live.state?.items ?? {}) as LiveItemKey[];
    return keys.length ? keys : ['reconstructed'];
  })();

  const anyStudentWriting = items.some((k) => {
    const liveItem = live.state?.items[k] ?? workspace?.state.items[k];
    return isRecentlyWriting(liveItem?.lastStudentAt, nowTick);
  });

  const atiUrlByItem = new Map<LiveItemKey, string>();
  for (const it of initialSummary?.items ?? []) {
    if (it.atiUrl) atiUrlByItem.set(it.key, it.atiUrl);
  }
  const hasAnyAtiUrl = atiUrlByItem.size > 0;

  const chip = connectionChipInfo(live.status);

  const statusPills = (
    <div className="teacher-live-status-row">
      <span
        className={`live-status-chip is-${chip.tone}`}
        data-live-status={live.status}
      >
        <span className="live-status-dot" aria-hidden="true" />
        <span>{chip.label}</span>
      </span>
      {live.presence.students > 0 ? (
        <span className="live-presence-pill is-online" data-student-online="true">
          <span className="live-pulse-dot" aria-hidden="true" />
          학생 접속 중
        </span>
      ) : (
        <span className="live-presence-pill" data-student-online="false">
          학생 미접속
        </span>
      )}
      {anyStudentWriting && <Badge label="작성 중" variant="info" />}
      {!embedded && sharedNoteLabel && (
        <span className="shared-note-pill" data-shared-note="true">
          <Link2 size={13} aria-hidden="true" />
          <span>{sharedNoteLabel}</span>
        </span>
      )}
    </div>
  );

  const mainBody = (
    <>
      {embedded && <div className="teacher-live-embedded-bar">{statusPills}</div>}

      <div className="card teacher-live-toolbar-card">
        <div className="teacher-live-controls">
          <div className="teacher-live-mode-wrap">
            <SegmentedControl
              label="교사 보기 모드"
              size="md"
              layout={isPhone ? 'fill' : 'hug'}
              value={mode}
              onChange={handleModeChange}
            >
              <SegmentedControlItem value="live" label="실시간 동시필기" />
              <SegmentedControlItem value="replay" label="풀이 리플레이" />
            </SegmentedControl>
          </div>

          <div className="teacher-live-right-controls">
            <Switch
              label="학생에게 정답 공개"
              size="md"
              value={revealAnswers}
              onChange={handleToggleReveal}
            />
            <Button
              label="공유 끄기"
              variant="destructive"
              size="md"
              icon={<Lock size={14} />}
              isLoading={revoking}
              onClick={() => void handleRevoke()}
            />
          </div>
        </div>
      </div>

      {live.lastError && (
        <div className="live-error-banner is-full" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{live.lastError}</span>
        </div>
      )}

      {wsError && (
        <div style={{ marginBottom: 14 }}>
          <Banner
            status="warning"
            title="워크스페이스 기록을 불러오지 못했습니다"
            description={wsError}
            endContent={
              <Button
                label="다시 시도"
                variant="secondary"
                size="md"
                onClick={() => void loadWorkspace()}
              />
            }
          />
        </div>
      )}

      {!embedded && (
        <AtiDashboardHint visible={hasAnyAtiUrl} seen={atiHintSeen} onDismiss={dismissAtiHint} />
      )}

      <div className="teacher-live-items">
        {items.map((itemKey) => (
          <TeacherLiveItem
            key={itemKey}
            itemKey={itemKey}
            live={live}
            workspace={workspace}
            mode={mode}
            nowTick={nowTick}
            studentLabel={studentLabel}
            sharedNoteLabel={sharedNoteLabel}
            atiUrl={atiUrlByItem.get(itemKey)}
            wsLoading={wsLoading}
            onRefresh={() => void loadWorkspace()}
            onAtiClick={dismissAtiHint}
          />
        ))}
      </div>
    </>
  );

  if (embedded) {
    return (
      <div className="teacher-live-embedded" data-receipt-id={receiptId}>
        {mainBody}
      </div>
    );
  }

  return (
    <section className="teacher-live-view" aria-labelledby="teacher-live-heading">
      <div className="teacher-live-topbar">
        <div className="teacher-live-title-row">
          <Button
            label="돌아가기"
            variant="secondary"
            size="md"
            icon={<ArrowLeft size={15} />}
            onClick={onBack}
          />
          <div className="teacher-live-meta">
            <h1 id="teacher-live-heading" className="teacher-live-heading">
              학생 {studentLabel} 풀이
              {serialNo && <span className="teacher-live-serial">{serialNo}</span>}
            </h1>
            {unitLabel && <p className="hint" style={{ margin: 0 }}>{unitLabel}</p>}
          </div>
        </div>
        {statusPills}
      </div>

      <div className="teacher-live-scroll">{mainBody}</div>
    </section>
  );
}

export interface TeacherLiveItemProps {
  itemKey: LiveItemKey;
  live: LiveSolutionApi;
  /** The workspace answer: the room's state while the socket has none (also for a closed receipt), the replay log, and the receipt's item per slot. */
  workspace: LiveWorkspace | null;
  mode: 'live' | 'replay';
  nowTick: number;
  studentLabel: string;
  sharedNoteLabel: string | null;
  atiUrl?: string;
  wsLoading: boolean;
  onRefresh: () => void;
  onAtiClick: () => void;
}

/**
 * One slot of the teacher's view: its own component so the paper hook runs once per slot (SHEET-CONTRACT 5.2).
 * With a sheet pad the item is on the paper, under the student's and the teacher's ink, in the live pad and in the
 * replay; nothing else shows the item, so it is never shown twice. A blank pad is today's.
 */
export function TeacherLiveItem({
  itemKey,
  live,
  workspace,
  mode,
  nowTick,
  studentLabel,
  sharedNoteLabel,
  atiUrl,
  wsLoading,
  onRefresh,
  onAtiClick,
}: TeacherLiveItemProps) {
  // The receipt's item for this slot: unknown until the workspace answered, null when the receipt has none.
  const source = workspace ? workspace.sheetItems?.[itemKey] ?? null : undefined;
  const paper = useLivePadSheet(live, itemKey, source, { fallbackState: workspace?.state ?? null });

  const itemState = live.state?.items[itemKey] ?? workspace?.state.items[itemKey] ?? emptyItemState();
  const strokes = live.state ? live.strokesOf(itemKey) : itemState.strokes;
  const pages = live.state ? live.pagesOf(itemKey) : itemState.pages;
  const remoteCursors = live.cursors.filter((c) => c.item === itemKey);
  const writingNow = isRecentlyWriting(itemState.lastStudentAt, nowTick);
  const isClosed = live.status === 'closed';
  const exportName = teacherSheetExportName(studentLabel, itemKey);
  const padAriaLabel = `${liveItemLabel(itemKey)} 교사 실시간 동시필기 메모장`;

  const answerText = studentAnswerText(itemState.answer, paper.sheet?.item.choices, workspace?.sheetItems?.[itemKey]?.choices);

  /** A paper-coloured stand-in where the pad will be, while its paper is decided (5.10). */
  const placeholder = (text: string | null) => (
    <div className="teacher-sheet-placeholder" data-paper-placeholder={itemKey}>
      <div
        className="teacher-sheet-placeholder-paper"
        {...(text ? { role: 'status', 'aria-live': 'polite' as const } : { 'aria-hidden': true })}
      >
        {text}
      </div>
    </div>
  );

  const reloadLine = (
    <div className="teacher-sheet-note is-reload" role="status" data-sheet-reload={itemKey}>
      <p className="teacher-sheet-note-text">{TEACHER_SHEET_TEXT.reload}</p>
      <Button
        label={TEACHER_SHEET_TEXT.reloadButton}
        variant="secondary"
        size="md"
        icon={<RefreshCw size={14} />}
        onClick={() => window.location.reload()}
      />
    </div>
  );

  const changedNotice =
    paper.mode === 'sheet' && paper.changed ? (
      <p className="teacher-sheet-note is-changed" data-sheet-changed={itemKey}>
        {TEACHER_SHEET_TEXT.changed}
      </p>
    ) : null;

  const padHint = (
    <p className="hint teacher-pad-hint">
      교사 기본 펜은 빨간색입니다. 교사는 학생 필기와 본인 필기를 모두 지우거나 옮길 수 있습니다.
    </p>
  );

  const sheetPad = (sheet: SheetNote) => (
    <VariantScratchpadCanvas
      key={`sheet-${sheet.hash}`}
      liveMode
      defaultPenColor={TEACHER_PEN_RED}
      sheet={sheet}
      exportName={exportName}
      strokes={strokes}
      onChange={(next) => live.commitStrokes(itemKey, next)}
      isStrokeEditable={live.isEditable}
      pages={pages}
      onAddPage={() => live.addPage(itemKey)}
      remoteCursors={remoteCursors}
      onCursorMove={(x, y) => live.moveCursor(itemKey, x, y)}
      onCursorLeave={live.hideCursor}
      disabled={isClosed || !paper.canWrite}
      ariaLabel={padAriaLabel}
    />
  );

  const livePad = (() => {
    switch (paper.mode) {
      case 'loading':
        return <div className="teacher-pad-wrap">{placeholder(TEACHER_SHEET_TEXT.loading)}</div>;
      case 'reload':
        return <div className="teacher-pad-wrap">{reloadLine}</div>;
      case 'preparing':
        return (
          <div className="teacher-pad-wrap" data-sheet-slot={itemKey}>
            {paper.sheet && padHint}
            <p className="teacher-sheet-note is-preparing" role="status" aria-live="polite" data-sheet-preparing={itemKey}>
              {TEACHER_SHEET_TEXT.preparing}
            </p>
            {paper.sheet ? sheetPad(paper.sheet) : placeholder(null)}
          </div>
        );
      case 'sheet':
        return (
          <div className="teacher-pad-wrap" data-sheet-slot={itemKey}>
            {padHint}
            {changedNotice}
            {paper.sheet && sheetPad(paper.sheet)}
          </div>
        );
      default:
        return (
          <div className="teacher-pad-wrap">
            {padHint}
            <VariantScratchpadCanvas
              key="blank"
              liveMode
              defaultPenColor={TEACHER_PEN_RED}
              strokes={strokes}
              onChange={(next) => live.commitStrokes(itemKey, next)}
              isStrokeEditable={live.isEditable}
              pages={pages}
              onAddPage={() => live.addPage(itemKey)}
              remoteCursors={remoteCursors}
              onCursorMove={(x, y) => live.moveCursor(itemKey, x, y)}
              onCursorLeave={live.hideCursor}
              disabled={isClosed || !paper.canWrite}
              ariaLabel={padAriaLabel}
            />
          </div>
        );
    }
  })();

  return (
    <article className="card teacher-live-item-card" data-live-item={itemKey}>
      <div className="teacher-live-item-head">
        <div className="teacher-live-item-title">
          {mode === 'live' ? (
            <PenTool size={17} color="var(--accent)" aria-hidden="true" />
          ) : (
            <History size={17} color="var(--accent)" aria-hidden="true" />
          )}
          <h2>{liveItemLabel(itemKey)}</h2>
          {itemKey === 'problem' && sharedNoteLabel && (
            <span className="shared-note-pill is-compact">
              <Link2 size={12} aria-hidden="true" />
              <span>{sharedNoteLabel}</span>
            </span>
          )}
          {atiUrl && <AtiTag />}
          {writingNow && <Badge label="작성 중" variant="info" />}
          {itemState.submitCount > 0 ? (
            <Badge
              label={`제출 ${itemState.submitCount}회${itemState.submittedAt ? ` · ${formatShortTime(itemState.submittedAt)}` : ''}`}
              variant="success"
            />
          ) : (
            <Badge label="미제출" variant="neutral" />
          )}
        </div>
        {atiUrl && (
          <div className="teacher-live-item-actions">
            <AtiButton
              label="탐구에서 보기"
              size="compact"
              href={atiUrl}
              target="_blank"
              rel="noopener noreferrer"
              ariaLabel={`${liveItemLabel(itemKey)} ATIMATH 탐구에서 보기 (새 탭)`}
              dataItem={itemKey}
              onClick={onAtiClick}
            />
          </div>
        )}
      </div>

      {/* 학생 답 · 자동 채점 · 정답 · 교사 ○/✕ 판정 */}
      <div className="teacher-grading-strip">
        <div className="teacher-answer-summary">
          <div className="teacher-answer-field">
            <span className="teacher-field-kicker">학생 답</span>
            <div className="teacher-answer-val">
              {answerText ? <MathText text={answerText} /> : <span className="hint">미입력</span>}
            </div>
          </div>

          <div className="teacher-answer-field">
            <span className="teacher-field-kicker">자동 채점</span>
            <div className="teacher-answer-val">
              {itemState.result?.correct === true ? (
                <Badge label="○ 정답" variant="success" />
              ) : itemState.result?.correct === false ? (
                <Badge label="✕ 오답" variant="error" />
              ) : itemState.submitCount > 0 ? (
                <Badge label="교사 확인 필요" variant="warning" />
              ) : (
                <span className="hint">제출 전</span>
              )}
            </div>
          </div>

          {itemState.result?.expected && (
            <div className="teacher-answer-field">
              <span className="teacher-field-kicker">정답</span>
              <div className="teacher-answer-val">
                <MathText text={itemState.result.expected} />
              </div>
            </div>
          )}
        </div>

        <div className="teacher-verdict-group" role="group" aria-label={`${liveItemLabel(itemKey)} 교사 판정`}>
          <span className="teacher-field-kicker">교사 판정</span>
          <div className="teacher-verdict-btns">
            <button
              type="button"
              className={`teacher-verdict-btn is-correct${itemState.teacherVerdict === 'correct' ? ' is-active' : ''}`}
              aria-pressed={itemState.teacherVerdict === 'correct'}
              disabled={isClosed}
              onClick={() => live.setVerdict(itemKey, itemState.teacherVerdict === 'correct' ? null : 'correct')}
            >
              <CheckCircle2 size={16} aria-hidden="true" />
              <span>○ 맞음</span>
            </button>
            <button
              type="button"
              className={`teacher-verdict-btn is-wrong${itemState.teacherVerdict === 'wrong' ? ' is-active' : ''}`}
              aria-pressed={itemState.teacherVerdict === 'wrong'}
              disabled={isClosed}
              onClick={() => live.setVerdict(itemKey, itemState.teacherVerdict === 'wrong' ? null : 'wrong')}
            >
              <XCircle size={16} aria-hidden="true" />
              <span>✕ 다시 확인</span>
            </button>
          </div>
        </div>
      </div>

      {mode === 'live' ? (
        livePad
      ) : paper.mode === 'reload' ? (
        reloadLine
      ) : (
        <>
          {changedNotice}
          <ReplayPlayer
            log={workspace?.log ?? []}
            item={itemKey}
            pages={pages}
            sheet={paper.mode === 'sheet' ? paper.sheet : null}
            exportName={exportName}
            loading={wsLoading}
            onRefresh={onRefresh}
          />
        </>
      )}
    </article>
  );
}
