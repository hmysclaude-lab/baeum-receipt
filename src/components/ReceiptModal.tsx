import { useEffect, useRef, useState, type ReactNode } from 'react';
import html2canvas from 'html2canvas';
import QRCode from 'qrcode';
import { Check, Copy, Download, ExternalLink, Eye, Lock, Printer, QrCode, Share2 } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Switch } from '@astryxdesign/core/Switch';
import type { ReceiptSnapshot, StoredReceipt } from '../types/domain.ts';
import type { LiveItemKey, ReceiptAnswerKey } from '../lib/live/protocol.ts';
import type { AtiSettings } from '../lib/atiApi.ts';
import { liveItemsForSnapshot } from '../lib/live/answerKey.ts';
import { withHtml2canvasBaseline } from '../lib/sheet/html2canvasBaseline.ts';
import { sanitizePublicIllustration } from '../lib/illustration/types.ts';
import { issueShareableReceipt, revokeShareableReceipt } from '../lib/api.ts';
import { MathText } from './MathText.tsx';
import { FigureView } from '../lib/figure/FigureView.tsx';
import { ExamItem } from './exam/ExamItem.tsx';
import type { CoreProblem } from '../lib/coreProblem.ts';

function describeIssuedAtiStatus(ati: NonNullable<StoredReceipt['ati']>): {
  tone: 'ok' | 'warn' | 'info';
  text: string;
  showSettingsLink: boolean;
} {
  if (ati.status === 'ready') {
    return {
      tone: 'ok',
      text: 'ATIMATH 탐구 슬라이드가 준비되었습니다. 학생이 영수증의 ati 버튼으로 풀 수 있습니다.',
      showSettingsLink: false,
    };
  }
  if (ati.reason === 'consent' || ati.reason === 'no_account' || ati.reason === 'not_ready') {
    return {
      tone: 'warn',
      text: '영수증은 발급됐지만 ATIMATH 연동 확인이 필요합니다. 설정 › ATIMATH 연동을 확인해 주세요.',
      showSettingsLink: true,
    };
  }
  if (ati.reason === 'unavailable') {
    return {
      tone: 'info',
      text: '영수증은 발급됐습니다. 잠시 뒤 학생이 누르면 다시 연결합니다.',
      showSettingsLink: false,
    };
  }
  return {
    tone: 'warn',
    text: ati.message
      ? `영수증은 발급됐습니다. ${ati.message}`
      : '영수증은 발급됐습니다. 잠시 뒤 학생이 누르면 다시 연결합니다.',
    showSettingsLink: false,
  };
}

export function ReceiptPaperContent({
  snapshot,
  qrDataUrl,
  shareUrl,
  shareToken,
  interactiveChecks,
  onToggleCheck,
  hasLivePad = false,
  renderItemPad,
  sheetSlots,
}: {
  snapshot: ReceiptSnapshot;
  qrDataUrl?: string | null;
  shareUrl?: string | null;
  shareToken?: string | null;
  interactiveChecks?: Record<string, boolean>;
  onToggleCheck?: (id: string) => void;
  hasLivePad?: boolean;
  renderItemPad?: (item: LiveItemKey) => ReactNode;
  /**
   * Slots whose pad prints the item on its paper (SHEET-CONTRACT 5.1): their exam item is left out here, so the
   * item is on the page once. The section label, the 「처음 문제」 line and the hint stay.
   */
  sheetSlots?: Partial<Record<LiveItemKey, boolean>>;
}) {
  const shortCode = shareToken && /^[23456789A-HJ-NP-Z]{6}$/i.test(shareToken) ? shareToken.toUpperCase() : null;
  const displayShareUrl = shareUrl ? shareUrl.replace(/^https?:\/\//i, '') : null;
  const problemPad = renderItemPad ? renderItemPad('problem') : null;
  const reconstructedPad = renderItemPad ? renderItemPad('reconstructed') : null;
  // Only a pad that is there can carry the item: without one the item stays, whatever `sheetSlots` says.
  const problemOnSheet = Boolean(sheetSlots?.problem && problemPad);
  const reconstructedOnSheet = Boolean(sheetSlots?.reconstructed && reconstructedPad);
  return (
    <div className={`receipt-paper${hasLivePad ? ' has-live-pad' : ''}`}>
      <div className="receipt-top">
        <div className="receipt-kicker">배움잇다 · H-STEPS 학습 진단</div>
        <div className="receipt-title">{snapshot.title}</div>
        <span className="receipt-badge" style={{ background: snapshot.badgeColor }}>
          {snapshot.badgeText}
        </span>
      </div>

      <hr className="receipt-hr" />
      <div className="receipt-row"><span>No.</span><span>{snapshot.serialNo}</span></div>
      <div className="receipt-row"><span>일시</span><span>{snapshot.issuedAt}</span></div>
      <div className="receipt-row"><span>학생</span><span>{snapshot.studentLabel || '__________'}</span></div>
      <div className="receipt-row"><span>단원</span><span>{snapshot.unitLabel || '-'}</span></div>

      {snapshot.problemText && (
        <>
          <div className="receipt-sec">핵심 문제</div>
          {!problemOnSheet && (
            <ExamItem
              compact
              className="receipt-exam"
              stem={snapshot.problemText}
              figure={snapshot.problemFigure}
              figurePresentation={snapshot.problemFigurePresentation}
              illustration={snapshot.problemIllustration}
              figureText={snapshot.problemFigureText}
              label="핵심 문제"
            />
          )}
          {problemPad}
        </>
      )}

      {snapshot.prereqs && snapshot.prereqs.length > 0 && (
        <>
          <hr className="receipt-hr" />
          <div className="receipt-sec">전에 배운 내용, 떠올려 볼까요?</div>
          {snapshot.prereqs.map((p, i) => (
            <div key={i} className="receipt-prereq">
              <span className="receipt-prereq-grade">{p.grade}</span>
              <div>
                <strong>{p.concept}</strong>
                {p.detail && <div style={{ fontSize: 12, color: '#4a5568' }}><MathText text={p.detail} /></div>}
              </div>
            </div>
          ))}
        </>
      )}

      {snapshot.resultBadge && (
        <>
          <hr className="receipt-hr" />
          <div className="receipt-sec">풀이 확인</div>
          <div className="receipt-row">
            <span>결과</span>
            <span style={{ color: snapshot.resultBadge.color, fontWeight: 800 }}>{snapshot.resultBadge.label}</span>
          </div>
          {snapshot.lookHere && (
            <div
              className="receipt-look"
              style={{ borderColor: snapshot.lookHere.color, background: snapshot.lookHere.bg }}
            >
              <div style={{ fontSize: 11.5, fontWeight: 800, color: snapshot.lookHere.color, marginBottom: 2 }}>
                {snapshot.lookHere.heading}
              </div>
              <div style={{ fontWeight: 650 }}><MathText text={snapshot.lookHere.text} /></div>
            </div>
          )}
          {snapshot.reviewUnitLabel && (
            <div className="receipt-row"><span>다시 볼 단원</span><span>{snapshot.reviewUnitLabel}</span></div>
          )}
        </>
      )}

      {snapshot.questions && snapshot.questions.length > 0 && (
        <>
          <hr className="receipt-hr" />
          <div className="receipt-sec">차례대로 질문에 답해 볼까요?</div>
          {snapshot.questions.map((q, idx) => {
            const checked = Boolean(interactiveChecks?.[q.id]);
            return (
              <div key={q.id} className="receipt-q">
                {onToggleCheck ? (
                  <button
                    type="button"
                    className={`student-check-btn ${checked ? 'checked' : ''}`}
                    onClick={() => onToggleCheck(q.id)}
                    aria-pressed={checked}
                    aria-label={`질문 ${idx + 1} 완료 체크`}
                  >
                    <span className="student-check-box" aria-hidden="true">
                      {checked && <Check size={14} />}
                    </span>
                  </button>
                ) : (
                  <span className="receipt-q-no">Q{idx + 1}</span>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      fontWeight: 650,
                      fontSize: 14,
                      textDecoration: checked ? 'line-through' : 'none',
                      opacity: checked ? 0.65 : 1,
                    }}
                  >
                    <MathText text={q.text} />
                  </div>
                  {q.sub && <div style={{ fontSize: 12, color: '#4a5568', marginTop: 2 }}>{q.sub}</div>}
                  {!onToggleCheck && <div className="receipt-q-line" />}
                </div>
              </div>
            );
          })}
        </>
      )}

      {snapshot.strategies && snapshot.strategies.length > 0 && (
        <>
          <hr className="receipt-hr" />
          <div className="receipt-sec">이렇게 해결해 봐요</div>
          {snapshot.strategies.map((st, idx) => (
            <div key={idx} className="receipt-strat">
              <div style={{ fontWeight: 800, color: '#894004' }}>{idx + 1}. {st.name}</div>
              <div style={{ marginTop: 2 }}><MathText text={st.how} /></div>
            </div>
          ))}
        </>
      )}

      {snapshot.reconstructedItem && (
        <>
          <hr className="receipt-hr" />
          <div className="receipt-sec">
            {snapshot.reconstructedItem.difficultyLabel} · 혼자 끝까지 풀어 볼까요?
          </div>
          {snapshot.reconstructedItem.originalProblem && (
            <div style={{ fontSize: 12, color: '#4a5568', marginBottom: 6 }}>
              처음 문제: <MathText text={snapshot.reconstructedItem.originalProblem} />
            </div>
          )}
          {!reconstructedOnSheet && (
            <ExamItem
              compact
              className="receipt-exam"
              points={snapshot.reconstructedItem.points}
              stem={snapshot.reconstructedItem.prompt}
              box={snapshot.reconstructedItem.box}
              figure={snapshot.reconstructedItem.figure}
              figurePresentation={snapshot.reconstructedItem.figurePresentation}
              illustration={snapshot.reconstructedItem.illustration}
              figureText={snapshot.reconstructedItem.figureText}
              choices={snapshot.reconstructedItem.choices}
              choiceMode={reconstructedPad ? 'none' : 'print'}
              label="재구성 문항"
            />
          )}
          {snapshot.reconstructedItem.hint && (
            <div style={{ marginTop: 8, fontSize: 12.5, color: '#1d56b8', background: '#edf3fc', padding: '8px 10px', borderRadius: 8 }}>
              <strong>실마리:</strong> <MathText text={snapshot.reconstructedItem.hint} />
            </div>
          )}
          {reconstructedPad ?? (
            <>
              <div className="receipt-work-box" />
              <div className="receipt-row"><span>답</span><span>______________</span></div>
            </>
          )}
        </>
      )}

      {snapshot.teacherMessage && (
        <div className="receipt-msg">선생님 한마디: {snapshot.teacherMessage}</div>
      )}

      <hr className="receipt-hr solid" />
      <div className="receipt-tot">
        <span>합계</span>
        <span>{snapshot.totalLabel} {snapshot.totalCount}개</span>
      </div>

      {qrDataUrl && (
        <div className="receipt-qr-row">
          <img src={qrDataUrl} alt="학생 태블릿 열람용 QR 코드" width={72} height={72} />
          <div style={{ fontSize: 12, color: '#3f495b', lineHeight: 1.5, minWidth: 0, flex: 1 }}>
            <strong style={{ display: 'block', color: '#141923', marginBottom: 2 }}>
              태블릿·스마트폰으로 바로 열기
            </strong>
            {shortCode && (
              <div className="receipt-code-row">
                <span className="receipt-code-label">학생 코드</span>
                <span className="receipt-code-pill">{shortCode}</span>
              </div>
            )}
            {displayShareUrl && (
              <div className="receipt-short-url">
                {displayShareUrl}
              </div>
            )}
            <div style={{ fontSize: 11, color: '#4a5568', marginTop: 2 }}>
              QR을 스캔하거나 짧은 주소를 입력해 자가 체크할 수 있습니다.
            </div>
          </div>
        </div>
      )}

      <div className="receipt-foot">
        모르는 부분은 다시 물어봐도 괜찮습니다.<br />
        AI가 돕고 선생님이 함께합니다.
      </div>
    </div>
  );
}

export function ReceiptModal({
  snapshot,
  caseId,
  caseProblemText = null,
  caseProblem = null,
  answerKey = null,
  revealAnswersDefault = false,
  atiSettings = null,
  onOpenSettings,
  onOpenLiveSolution,
  onReceiptIssued,
  onReceiptRevoked,
  onClose,
  onToast,
}: {
  snapshot: ReceiptSnapshot | null;
  caseId: string | null;
  caseProblemText?: string | null;
  /** The case's core problem with its figure (src/lib/coreProblem.ts), added to E·F receipts with the words. */
  caseProblem?: CoreProblem | null;
  answerKey?: ReceiptAnswerKey | null;
  revealAnswersDefault?: boolean;
  atiSettings?: AtiSettings | null;
  onOpenSettings?: () => void;
  onOpenLiveSolution?: (receiptId: string) => void;
  onReceiptIssued?: () => void;
  onReceiptRevoked?: (receiptId: string) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}) {
  const printRef = useRef<HTMLDivElement | null>(null);
  const atiTouchedRef = useRef(false);
  const [stored, setStored] = useState<StoredReceipt | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [sharingBusy, setSharingBusy] = useState(false);
  const [memoEnabled, setMemoEnabled] = useState(true);
  const [revealAnswers, setRevealAnswers] = useState(Boolean(revealAnswersDefault));
  const [atiEnabled, setAtiEnabled] = useState(false);

  /** E·F receipts borrow the case's core problem: its words and, with them, its figure. */
  const withCaseProblem = (snap: ReceiptSnapshot, text: string): ReceiptSnapshot => {
    const sameWords = caseProblem && caseProblem.text.trim() === text.trim();
    return {
      ...snap,
      problemText: text,
      ...(sameWords && caseProblem.figure ? { problemFigure: caseProblem.figure } : {}),
      ...(sameWords && caseProblem.figure && caseProblem.figurePresentation !== undefined ? { problemFigurePresentation: caseProblem.figurePresentation } : {}),
      ...(sameWords && !caseProblem.figure && caseProblem.figureText ? { problemFigureText: caseProblem.figureText } : {}),
    };
  };
  const snapshotIsEf = snapshot?.stage === 'express' || snapshot?.stage === 'feedback';
  const snapshotCoreProblem = (snapshot?.problemText || caseProblemText || '').trim();
  const snapshotPotential: ReceiptSnapshot | null = snapshot
    ? snapshotIsEf && snapshotCoreProblem && !snapshot.problemText
      ? withCaseProblem(snapshot, snapshotCoreProblem)
      : snapshot
    : null;
  const hasSolvableItems = snapshotPotential ? liveItemsForSnapshot(snapshotPotential).length > 0 : false;
  const canUseAti = Boolean(atiSettings?.available && atiSettings?.enabled && hasSolvableItems);

  useEffect(() => {
    setStored(null);
    setQrDataUrl(null);
    atiTouchedRef.current = false;
    const isEf = snapshot?.stage === 'express' || snapshot?.stage === 'feedback';
    const hasCoreProblem = Boolean((snapshot?.problemText || caseProblemText || '').trim());
    setMemoEnabled(isEf ? hasCoreProblem : true);
    setRevealAnswers(Boolean(revealAnswersDefault));
    setAtiEnabled(
      Boolean(
        atiSettings?.available &&
          atiSettings?.enabled &&
          atiSettings?.defaultOn &&
          hasSolvableItems,
      ),
    );
  }, [snapshot, caseProblemText, revealAnswersDefault]);

  useEffect(() => {
    if (stored || atiTouchedRef.current) return;
    setAtiEnabled(
      Boolean(
        atiSettings?.available &&
          atiSettings?.enabled &&
          atiSettings?.defaultOn &&
          hasSolvableItems,
      ),
    );
  }, [
    stored,
    atiSettings?.available,
    atiSettings?.enabled,
    atiSettings?.defaultOn,
    hasSolvableItems,
  ]);

  useEffect(() => {
    if (!snapshot) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [snapshot, onClose]);

  if (!snapshot) return null;

  const isExpressOrFeedback = snapshot.stage === 'express' || snapshot.stage === 'feedback';
  const availableCoreProblem = (snapshot.problemText || caseProblemText || '').trim();
  const canAttachCoreProblemPad = Boolean(availableCoreProblem);
  const effectiveAtiEnabled = Boolean(canUseAti && atiEnabled);
  const effectiveMemoEnabled = effectiveAtiEnabled
    ? true
    : isExpressOrFeedback
      ? Boolean(memoEnabled && canAttachCoreProblemPad)
      : memoEnabled;
  const baseEffectiveSnapshot: ReceiptSnapshot =
    isExpressOrFeedback && effectiveMemoEnabled && !snapshot.problemText
      ? withCaseProblem(snapshot, availableCoreProblem)
      : snapshot;
  const sanitizedProblemIllus = !baseEffectiveSnapshot.problemFigure
    ? sanitizePublicIllustration(baseEffectiveSnapshot.problemIllustration)
    : null;
  const sanitizedReconIllus =
    baseEffectiveSnapshot.reconstructedItem && !baseEffectiveSnapshot.reconstructedItem.figure
      ? sanitizePublicIllustration(baseEffectiveSnapshot.reconstructedItem.illustration)
      : null;
  const effectiveSnapshot: ReceiptSnapshot =
    baseEffectiveSnapshot.problemIllustration !== undefined ||
    baseEffectiveSnapshot.reconstructedItem?.illustration !== undefined
      ? {
          ...baseEffectiveSnapshot,
          ...(sanitizedProblemIllus ? { problemIllustration: sanitizedProblemIllus } : { problemIllustration: undefined }),
          ...(baseEffectiveSnapshot.reconstructedItem
            ? {
                reconstructedItem: {
                  ...baseEffectiveSnapshot.reconstructedItem,
                  ...(sanitizedReconIllus ? { illustration: sanitizedReconIllus } : { illustration: undefined }),
                },
              }
            : {}),
        }
      : baseEffectiveSnapshot;
  const liveItems = liveItemsForSnapshot(effectiveSnapshot);

  const generateQrLink = async () => {
    if (stored || sharingBusy) return;
    setSharingBusy(true);
    try {
      const created = await issueShareableReceipt({
        caseId,
        snapshot: effectiveSnapshot,
        live: {
          memoEnabled: effectiveMemoEnabled,
          revealAnswers: effectiveMemoEnabled ? revealAnswers : false,
          answerKey: effectiveMemoEnabled ? answerKey : null,
          ...(effectiveAtiEnabled ? { atiEnabled: true } : {}),
        },
      });
      const dataUrl = await QRCode.toDataURL(created.shareUrl, { width: 160, margin: 1 });
      setStored(created);
      setQrDataUrl(dataUrl);
      onReceiptIssued?.();
      onToast(
        effectiveMemoEnabled
          ? isExpressOrFeedback
            ? '핵심 문제 다시 풀기 연습장이 연결된 링크와 QR 코드를 발급했습니다.'
            : '학생 풀이 메모장이 연결된 링크와 QR 코드를 발급했습니다.'
          : '학생용 읽기전용 링크와 QR 코드를 발급했습니다.',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'QR 링크 발급에 실패했습니다.');
    } finally {
      setSharingBusy(false);
    }
  };

  const handleRevokeShare = async () => {
    if (!stored || sharingBusy) return;
    const isSharedCasePad = Boolean(caseId && effectiveMemoEnabled && snapshot.stage !== 'reflect');
    if (
      !window.confirm(
        isSharedCasePad
          ? '이 영수증의 공유를 끌까요? 이 링크에서는 더 이상 열 수 없습니다. 같은 사례의 다른 영수증이 공유 중이면 풀이 노트는 유지되며, 모든 영수증이 꺼지거나 만료되면 삭제됩니다.'
          : '이 학생용 QR 링크를 즉시 비공개로 전환할까요? 학생 기기에서 더 이상 열 수 없으며, 학생 풀이 기록도 함께 삭제됩니다.',
      )
    ) {
      return;
    }
    setSharingBusy(true);
    try {
      const revokedId = stored.id;
      await revokeShareableReceipt(revokedId);
      setStored(null);
      setQrDataUrl(null);
      onReceiptRevoked?.(revokedId);
      onToast(
        isSharedCasePad
          ? '이 영수증의 공유를 껐습니다. 다른 공유 영수증이 없으면 풀이 노트가 삭제됩니다.'
          : '영수증 공유를 끄고 학생 풀이 기록을 삭제했습니다.',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '공유 비공개 전환에 실패했습니다.');
    } finally {
      setSharingBusy(false);
    }
  };

  const captureBlob = async (): Promise<Blob> => {
    const paper = printRef.current;
    if (!paper) throw new Error('영수증 영역을 찾을 수 없습니다.');
    const imgs = Array.from(paper.querySelectorAll('img'));
    if (imgs.length > 0) {
      await Promise.race([
        Promise.all(
          imgs.map(
            (img) =>
              new Promise<void>((resolve) => {
                const done = () => {
                  if (typeof img.decode === 'function') img.decode().then(() => resolve(), () => resolve());
                  else resolve();
                };
                if (img.complete) done();
                else {
                  img.addEventListener('load', done, { once: true });
                  img.addEventListener('error', () => resolve(), { once: true });
                }
              }),
          ),
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
    // Words on their own baseline: without this the app's reset put every word about half an em low in the PNG.
    const canvas = await withHtml2canvasBaseline(() =>
      html2canvas(paper, {
        scale: 2,
        backgroundColor: '#ffffff',
        useCORS: true,
      }),
    );
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) throw new Error('이미지 생성에 실패했습니다.');
    return blob;
  };

  const savePng = async () => {
    try {
      const blob = await captureBlob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `배움잇다_질문영수증_${snapshot.serialNo}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      onToast('영수증을 PNG 이미지로 저장했습니다.');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '이미지 저장 실패');
    }
  };

  const webShare = async () => {
    try {
      const blob = await captureBlob();
      const file = new File([blob], `질문영수증_${snapshot.serialNo}.png`, { type: 'image/png' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: '배움잇다 질문 영수증' });
      } else if (stored) {
        await navigator.clipboard.writeText(stored.shareUrl);
        onToast('공유 링크를 클립보드에 복사했습니다.');
      } else {
        onToast('이 브라우저에서는 파일 공유를 지원하지 않습니다. PNG 저장이나 QR 링크를 사용해 주세요.');
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') onToast('공유에 실패했습니다.');
    }
  };

  return (
    <div
      className="modal-bg"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-box receipt-modal-box"
        style={{ width: 'min(580px, 100%)' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="receipt-modal-title"
      >
        <div className="modal-head">
          <div>
            <h3 id="receipt-modal-title">학생용 질문 영수증</h3>
            <span className="hint">교사용 정답과 내부 관찰 메모는 자동으로 제외됩니다.</span>
          </div>
          <Button label="닫기" variant="ghost" size="lg" onClick={onClose} />
        </div>

        <div className="modal-body receipt-modal-body" style={{ background: 'var(--paper)' }}>
          {!stored ? (
            <div className="receipt-live-options">
              <div className="receipt-live-options-head">
                <strong>발급 옵션</strong>
                {liveItems.length > 0 ? (
                  <Badge label={`풀이 문항 ${liveItems.length}개`} variant="info" />
                ) : (
                  <Badge label="질문 체크 중심" variant="neutral" />
                )}
              </div>
              <div className="receipt-live-switches">
                {canUseAti && (
                  <Switch
                    label="ATIMATH 탐구로 풀기"
                    description="켜면 학생 영수증에 ati 버튼이 생기고, ATIMATH에서 푼 풀이와 제출이 이 영수증에 저장됩니다."
                    value={effectiveAtiEnabled}
                    onChange={(checked) => {
                      atiTouchedRef.current = true;
                      setAtiEnabled(checked);
                    }}
                  />
                )}
                {isExpressOrFeedback ? (
                  <Switch
                    label="핵심 문제 다시 풀기 연습장"
                    description={
                      effectiveAtiEnabled
                        ? 'ATIMATH 연동에는 풀이 메모장이 필요합니다.'
                        : canAttachCoreProblemPad
                          ? caseId
                            ? '켜면 이 영수증에 핵심 문제 본문과 연습장이 함께 들어가며, 같은 사례의 S·E·P 영수증과 핵심 문제 노트를 이어서 씁니다.'
                            : '켜면 이 영수증에 핵심 문제 본문과 학생 풀이 연습장이 함께 들어갑니다.'
                          : '사례에 핵심 문제가 입력되어 있지 않아 연습장을 켤 수 없습니다. S 또는 E 단계에 핵심 문제를 입력해 주세요.'
                    }
                    value={effectiveMemoEnabled}
                    isDisabled={!canAttachCoreProblemPad || effectiveAtiEnabled}
                    onChange={setMemoEnabled}
                  />
                ) : (
                  <Switch
                    label="학생 풀이 메모장·동시필기"
                    description={
                      effectiveAtiEnabled
                        ? 'ATIMATH 연동에는 풀이 메모장이 필요합니다.'
                        : liveItems.length > 0
                          ? snapshot.stage === 'scan' && caseId
                            ? '학생이 영수증 아래에서 직접 풀이·제출하고 선생님과 실시간으로 함께 필기합니다. 같은 사례의 E·P 영수증과 핵심 문제 노트를 함께 씁니다.'
                            : '학생이 영수증 아래에서 직접 풀이·제출하고 선생님과 실시간으로 함께 필기합니다.'
                          : '풀이 문항이 포함된 영수증에서 학생 메모장과 동시필기가 열립니다.'
                    }
                    value={effectiveMemoEnabled}
                    isDisabled={effectiveAtiEnabled}
                    onChange={setMemoEnabled}
                  />
                )}
                <Switch
                  label="학생에게 정답 바로 공개"
                  description="켜면 학생이 답을 제출한 직후 ○/✕ 결과와 정답을 바로 볼 수 있습니다."
                  value={effectiveMemoEnabled ? revealAnswers : false}
                  isDisabled={!effectiveMemoEnabled}
                  onChange={setRevealAnswers}
                />
              </div>
            </div>
          ) : (
            <div className="receipt-live-issued-bar">
              <div className="row" style={{ gap: 6 }}>
                <Badge
                  label={
                    effectiveMemoEnabled
                      ? isExpressOrFeedback
                        ? '핵심 문제 연습장 켜짐'
                        : '메모장·동시필기 켜짐'
                      : '읽기전용'
                  }
                  variant={effectiveMemoEnabled ? 'success' : 'neutral'}
                />
                {effectiveMemoEnabled && (
                  <Badge
                    label={revealAnswers ? '정답 바로 공개' : '정답 비공개(교사만)'}
                    variant={revealAnswers ? 'info' : 'neutral'}
                  />
                )}
                {stored.ati && (
                  <Badge
                    label={stored.ati.status === 'ready' ? 'ATIMATH 연결됨' : 'ATIMATH 확인 필요'}
                    variant={stored.ati.status === 'ready' ? 'success' : 'warning'}
                  />
                )}
              </div>
              {effectiveMemoEnabled && onOpenLiveSolution && (
                <Button
                  label="학생 풀이 보기"
                  variant="secondary"
                  size="md"
                  icon={<Eye size={15} />}
                  onClick={() => onOpenLiveSolution(stored.id)}
                />
              )}
              {stored.ati && (() => {
                const info = describeIssuedAtiStatus(stored.ati);
                return (
                  <div
                    className={`receipt-ati-issued-line is-${info.tone}`}
                    role="status"
                    data-ati-issued-status={stored.ati.status}
                    data-ati-issued-reason={stored.ati.reason || ''}
                  >
                    <span>{info.text}</span>
                    {info.showSettingsLink && onOpenSettings && (
                      <Button
                        label="설정 열기"
                        variant="ghost"
                        size="sm"
                        onClick={onOpenSettings}
                      />
                    )}
                  </div>
                );
              })()}
            </div>
          )}
          <div ref={printRef} style={{ padding: 6 }}>
            <ReceiptPaperContent
              snapshot={effectiveSnapshot}
              qrDataUrl={qrDataUrl}
              shareUrl={stored?.shareUrl}
              shareToken={stored?.shareToken}
            />
          </div>
        </div>

        <div className="modal-foot receipt-modal-foot">
          <div className={`receipt-foot-primary${stored ? ' is-issued' : ''}`}>
            {!stored ? (
              <Button
                label={sharingBusy ? 'QR 생성 중' : 'QR·학생 링크 발급'}
                variant="primary"
                size="lg"
                icon={<QrCode size={15} />}
                isLoading={sharingBusy}
                onClick={generateQrLink}
              />
            ) : (
              <>
                <Button
                  label="링크 복사"
                  variant="primary"
                  size="lg"
                  icon={<Copy size={15} />}
                  onClick={() => {
                    navigator.clipboard.writeText(stored.shareUrl);
                    onToast(`짧은 링크(${stored.shareUrl.replace(/^https?:\/\//i, '')})를 복사했습니다.`);
                  }}
                />
                {/^[23456789A-HJ-NP-Z]{6}$/i.test(stored.shareToken) && (
                  <Button
                    label={`코드 ${stored.shareToken.toUpperCase()}`}
                    variant="secondary"
                    size="lg"
                    icon={<Copy size={14} />}
                    onClick={() => {
                      navigator.clipboard.writeText(stored.shareToken.toUpperCase());
                      onToast(`학생 코드 ${stored.shareToken.toUpperCase()}를 복사했습니다.`);
                    }}
                  />
                )}
                <Button
                  label="학생 화면"
                  variant="secondary"
                  size="lg"
                  icon={<ExternalLink size={15} />}
                  href={stored.shareUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                />
                <Button
                  label="공유 회수"
                  variant="destructive"
                  size="lg"
                  icon={<Lock size={14} />}
                  isDisabled={sharingBusy}
                  onClick={handleRevokeShare}
                />
              </>
            )}
          </div>
          <div className="receipt-foot-secondary">
            <Button label="PNG 저장" variant="secondary" size="lg" icon={<Download size={15} />} onClick={savePng} />
            <Button label="공유" variant="secondary" size="lg" icon={<Share2 size={15} />} onClick={webShare} />
            <Button label="인쇄" variant="secondary" size="lg" icon={<Printer size={15} />} onClick={() => window.print()} />
          </div>
        </div>
      </div>
    </div>
  );
}
