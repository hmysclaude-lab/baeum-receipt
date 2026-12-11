import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Layers,
  PenLine,
  Plus,
  Receipt,
  RefreshCw,
  RotateCcw,
  Square,
  Wand2,
  XCircle,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Switch } from '@astryxdesign/core/Switch';
import type {
  CurriculumCoreData,
  CurriculumUnit,
  ReconstructedItem,
  StudentCase,
  VariantAttemptState,
  VariantDifficulty,
  VariantResponseKind,
  VariantStroke,
} from '../../types/domain.ts';
import { callReconstructAi, callRedrawFigureAi, GENERATION_REQUEST_MAX, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { checkedFigure, hasCoreProblem, photoForProblem, pullOriginalIntoReflect, resolveCoreProblem } from '../../lib/coreProblem.ts';
import { ExamChoices, ExamItem } from '../exam/ExamItem.tsx';
import { FigureEditDialog } from '../figure/FigureEditDialog.tsx';
import { OriginalProblemPreview, VariantFigureTools } from './VariantFigureTools.tsx';
import { applyItemRevision, ItemReviseDialog, withSuggestion } from './ItemReviseDialog.tsx';
import { figureRevealsAnswer } from '../../lib/figure/variantFigureGuard.ts';
import { getCurriculumIndex } from '../../lib/curriculum.ts';
import { createDelayedFollowup } from '../../lib/reviewQueue.ts';
import { SAMPLE_CASE_DATA } from '../../lib/offlineHsteps.ts';
import {
  DIFF_META,
  emptyAttempt,
  gradeAttempt,
  isCommitEnter,
  isCorrectChoice,
  pointsForNewItem,
  RESPONSE_KIND_LABELS,
  verdictPill,
} from '../../lib/variant.ts';
import { LineageMap } from '../LineageMap.tsx';
import { HStepsIcon } from '../HStepsIcon.tsx';
import { MathText } from '../MathText.tsx';
import { FigureView } from '../../lib/figure/FigureView.tsx';
import { EditableMathField } from '../EditableMathField.tsx';
import { VoiceField } from '../VoiceField.tsx';
import { mergeTranscriptIntoField } from '../../lib/voice/pcm.ts';
import { VariantScratchpadCanvas } from './VariantScratchpadCanvas.tsx';
import { sheetItemFromVariant, sheetItemHash } from '../../lib/sheet/item.ts';
import type { SheetItem, SheetNote } from '../../lib/sheet/types.ts';
import { usePracticeSheet } from '../../lib/sheet/usePadSheet.ts';
import { VariantAuthorEditor } from './VariantAuthorEditor.tsx';
import { AiProgressBanner } from './AiProgressBanner.tsx';
import type { CroppedImageResult } from '../ImageCropModal.tsx';

type BatchSlotState = 'waiting' | 'working' | 'done' | 'failed';

interface BatchSlot {
  id: string;
  difficulty: VariantDifficulty;
  title: string;
  state: BatchSlotState;
  message?: string;
  createdItemId?: string;
}

const BATCH_STATE_LABELS: Record<BatchSlotState, string> = {
  waiting: '대기',
  working: '만드는 중',
  done: '완료',
  failed: '실패',
};

/** Texts of the R practice pad whose paper prints the item (SHEET-CONTRACT 4.5, 5.6, 5.10), for the card and its tests. */
export const PRACTICE_SHEET_TEXT = Object.freeze({
  preparing: '문제지를 준비하고 있어요. 곧 쓸 수 있어요.',
  changed: '문항을 고쳤어요. 연습장에는 고치기 전 문항이 인쇄되어 있어요.',
  renew: '새 종이로 바꾸기',
  renewConfirm: '연습장 필기를 지우고 지금 문항으로 새 종이를 만들까요?',
  reload: '새 문제지를 보려면 화면을 새로 고쳐 주세요.',
  reloadButton: '새로 고침',
});

/** The heading printed on the R practice sheet: 「<난이도 이름> · 재구성 문항」 (5.6). */
export function practiceSheetHeading(difficulty: string | undefined): string {
  const label = difficulty ? DIFF_META[difficulty as VariantDifficulty]?.label : undefined;
  return label ? `${label} · 재구성 문항` : '재구성 문항';
}

/**
 * The number printed before the stem: the item's place in the list, except on a pad that already holds a printed
 * paper, which keeps the number it was printed with. So making or deleting other items, which moves this one in
 * the list, is not taken for an edit of this item (4.5) and never asks for a new paper.
 */
function practiceSheetNumber(attemptSheet: unknown, position: number): string | number {
  const printed = attemptSheet && typeof attemptSheet === 'object' ? (attemptSheet as { item?: unknown }).item : undefined;
  const kept = printed && typeof printed === 'object' ? (printed as { number?: unknown }).number : undefined;
  return typeof kept === 'string' && kept.trim() ? kept : position;
}

/** 「요청 사항」's one-press requests (pressing one writes it into the field). Few on purpose; the figure ones included. */
export const GENERATION_REQUEST_SUGGESTIONS = ['실생활 상황으로 바꾸기', '문장을 짧고 쉽게', '그림에 길이·각도 표시하기', '상황을 그림으로 나타내기'] as const;

/**
 * 「1주 후 재확인 예약」·「즉시 재확인 예약」: is this item, as it reads now, booked already? A booking keeps a copy of
 * the item's text (`promptText`) and 「바꾸기」 keeps the item's id, so only the same text (spacing aside) is the same
 * booking. `booked` is that booking; otherwise `earlier` is an open booking of the same item made before it was
 * revised, which does not stop booking the revision. Done bookings and the other checkpoint never count.
 */
export function followupBookingFor(
  followups: StudentCase['followups'],
  item: Pick<ReconstructedItem, 'id' | 'prompt'>,
  checkpoint: 'immediate' | 'delayed_7d',
): { booked: StudentCase['followups'][number] | null; earlier: StudentCase['followups'][number] | null } {
  const words = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const open = followups.filter((f) => f.checkpoint === checkpoint && !f.completedAt);
  const booked = open.find((f) => words(f.promptText) === words(item.prompt)) ?? null;
  return { booked, earlier: booked ? null : (open.find((f) => f.itemId === item.id) ?? null) };
}

/** 「12월 18일」 (Korea time), or "" for a date that cannot be read. */
function bookingDay(iso: string | undefined): string {
  const d = new Date(iso ?? '');
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', timeZone: 'Asia/Seoul' });
}

/** What the toast says when a booking is refused or made (`followupBookingFor`), naming the version that is booked. */
export function followupBookingMessage(
  checkpoint: 'immediate' | 'delayed_7d',
  found: ReturnType<typeof followupBookingFor>,
): { refused: boolean; message: string } {
  const name = checkpoint === 'delayed_7d' ? '1주 후 지연 재확인' : '즉시 재확인';
  if (found.booked) {
    const madeOn = bookingDay(found.booked.createdAt);
    const due = checkpoint === 'delayed_7d' && bookingDay(found.booked.dueAt) ? `(${bookingDay(found.booked.dueAt)})` : '';
    return {
      refused: true,
      message: `이 문항은 지금 문장 그대로 ${madeOn ? `${madeOn}에 ` : ''}${name}${due}으로 이미 예약되어 있습니다. 문항을 고치면 고친 문장으로 다시 예약할 수 있어요.`,
    };
  }
  const earlier = found.earlier ? bookingDay(found.earlier.createdAt) : '';
  return {
    refused: false,
    message: found.earlier
      ? `${name} 일정에 예약했습니다. 고치기 전 문장으로 한 예약${earlier ? `(${earlier})` : ''}도 그대로 있어요. 기록·검토큐에서 확인할 수 있습니다.`
      : checkpoint === 'delayed_7d'
        ? '1주 후 지연 재확인 일정에 예약했습니다. 기록·검토큐에서 확인할 수 있습니다.'
        : '즉시 재확인 일정에 추가했습니다. 기록·검토큐에서 확인할 수 있습니다.',
  };
}

export function ReflectPanel({
  core,
  studentCase,
  fallbackPhoto,
  onSelectUnit,
  onUpdateCase,
  onOpenUnitPicker,
  onIssueReceipt,
  onPersonalKeyRequired,
  onToast,
}: {
  core: CurriculumCoreData;
  studentCase: StudentCase;
  fallbackPhoto: CroppedImageResult | null;
  onSelectUnit: (u: CurriculumUnit) => void;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => void;
  onOpenUnitPicker: () => void;
  onIssueReceipt: (item: ReconstructedItem) => boolean;
  onPersonalKeyRequired: (tiers: string[], msg: string) => void;
  onToast: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cardMode, setCardMode] = useState<'solve' | 'author'>('solve');
  const [scratchpadOpen, setScratchpadOpen] = useState(true);
  const [hintOpen, setHintOpen] = useState(false);
  const [solutionOpen, setSolutionOpen] = useState(false);

  // Atimath-style sequential batch creation state
  const [batchSlots, setBatchSlots] = useState<BatchSlot[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchInterrupted, setBatchInterrupted] = useState(false);
  const [batchStopReason, setBatchStopReason] = useState<string | null>(null);
  const [batchExpanded, setBatchExpanded] = useState(true);
  /** The 「요청 사항」 the running generation was sent with (the field may be edited meanwhile). */
  const [sentRequest, setSentRequest] = useState('');
  const batchAbortRef = useRef(false);
  const mountedRef = useRef(true);
  const pillStripRef = useRef<HTMLDivElement | null>(null);

  // 「문항 수정하기」: the dialog is mounted for one item on its first opening and kept (a revision survives 「닫기」).
  const [revise, setRevise] = useState<{ caseId: string; itemId: string; open: boolean } | null>(null);
  // Each 「바꾸기」 draws the card anew (the pad's undo history, the figure tools' last try belong to the old item),
  // and a figure drawing still running from before cannot land on the revision, which keeps the same id.
  const [revisionRound, setRevisionRound] = useState(0);
  const revisionRoundRef = useRef(0);
  const focusReviseButton = useRef(false);

  const { unitMap } = getCurriculumIndex(core);
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const rf = studentCase.reflect;
  const responseKindPref: VariantResponseKind | 'auto' = rf.responseKind || 'auto';
  // 「배점 넣기」: off unless the teacher turned it on for this case. Only items made from now on follow it.
  const includePoints = rf.includePoints === true;
  // 「요청 사항」: kept per case as typed; every generation (one, the batch of four, 「다른 숫자로 추가 생성」) sends it.
  const teacherRequest = rf.teacherRequest ?? '';
  const setTeacherRequest = (next: (prev: string) => string) =>
    onUpdateCase((prev) => ({ ...prev, reflect: { ...prev.reflect, teacherRequest: next(prev.reflect.teacherRequest ?? '') } }));

  const activeItem: ReconstructedItem | null =
    rf.items.find((x) => x.id === rf.selectedItemId) || rf.items[0] || null;

  // Abort in-flight batch loop cleanly on unmount or case switch
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      batchAbortRef.current = true;
    };
  }, []);

  useEffect(() => {
    batchAbortRef.current = true;
  }, [studentCase.id]);

  // Always reset reveal toggles when active item changes (including after deletion)
  // and scroll the active variant pill smoothly into view on horizontal mobile strip
  useEffect(() => {
    setHintOpen(false);
    setSolutionOpen(false);
    const strip = pillStripRef.current;
    if (!strip) return;
    const activeBtn = strip.querySelector<HTMLElement>('.variant-pill-btn.active');
    if (!activeBtn || strip.scrollWidth <= strip.clientWidth + 1) return;
    const targetLeft = Math.max(
      0,
      Math.min(
        strip.scrollWidth - strip.clientWidth,
        activeBtn.offsetLeft - (strip.clientWidth - activeBtn.offsetWidth) / 2,
      ),
    );
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    strip.scrollTo({ left: targetLeft, behavior: reduced ? 'auto' : 'smooth' });
  }, [activeItem?.id]);

  const pullOriginal = () => {
    const earlier = resolveCoreProblem({ ...studentCase, reflect: { ...rf, originalProblem: '', originalFigure: null } }, 'reflect');
    if (!hasCoreProblem(earlier)) {
      onToast('E 또는 S 단계에 문제가 없습니다. 문제를 적거나 사진을 넣고 AI 분석을 해 주세요.');
      return;
    }
    onUpdateCase((prev) => pullOriginalIntoReflect(prev));
    onToast(earlier.figure ? '이전 단계의 처음 문제를 그림과 함께 가져왔습니다.' : '이전 단계의 처음 문제를 가져왔습니다.');
  };

  const selectItem = (id: string) => {
    setHintOpen(false);
    setSolutionOpen(false);
    onUpdateCase((prev) => ({
      ...prev,
      reflect: { ...prev.reflect, selectedItemId: id },
    }));
  };

  const updateItem = (id: string, patch: Partial<ReconstructedItem>) => {
    onUpdateCase((prev) => ({
      ...prev,
      reflect: {
        ...prev.reflect,
        items: prev.reflect.items.map((it) => (it.id === id ? { ...it, ...patch } : it)),
      },
    }));
  };

  /** The figure tools' changes, only while the item is the one they were drawn for (no 「바꾸기」 since). */
  const patchItemThisRound = (id: string) => {
    const round = revisionRoundRef.current;
    return (patch: Partial<ReconstructedItem>) => {
      if (revisionRoundRef.current === round) updateItem(id, patch);
    };
  };
  /** …and their messages: a drawing for the item before 「바꾸기」 that comes back later says nothing about the new one. */
  const toastThisRound = () => {
    const round = revisionRoundRef.current;
    return (msg: string) => {
      if (revisionRoundRef.current === round) onToast(msg);
    };
  };

  /** 「바꾸기」 in 「문항 수정하기」: the revision takes the item's place (same id, kind, 배점; practice record emptied). */
  const replaceWithRevision = (itemId: string, revision: ReconstructedItem) => {
    const targetCaseId = studentCase.id;
    onUpdateCase((prev) => ({ ...prev, reflect: applyItemRevision(prev.reflect, itemId, revision) }), targetCaseId);
    revisionRoundRef.current += 1;
    setRevisionRound(revisionRoundRef.current);
    focusReviseButton.current = true;
    setCardMode('solve');
    setHintOpen(false);
    setSolutionOpen(false);
    onToast('문항을 수정안으로 바꿨습니다. 이미 발급한 영수증은 그대로예요.');
  };

  // After 「바꾸기」 the card is new, so focus goes to its 「문항 수정하기」 (the dialog's own return lands on the old one).
  useEffect(() => {
    if (revise?.open || !focusReviseButton.current) return;
    focusReviseButton.current = false;
    document.querySelector<HTMLElement>('[data-item-revise-open] button')?.focus();
  }, [revise?.open, revisionRound]);

  const updateAttempt = (itemId: string, patch: Partial<VariantAttemptState>) => {
    onUpdateCase((prev) => ({
      ...prev,
      reflect: {
        ...prev.reflect,
        items: prev.reflect.items.map((it) =>
          it.id === itemId
            ? { ...it, attempt: { ...(it.attempt || emptyAttempt()), ...patch } }
            : it,
        ),
      },
    }));
  };

  /** Voice answer: essays append to the latest text, short answers are replaced (one answer per field). */
  const setAttemptFromVoice = (itemId: string, transcript: string, kind: 'essay' | 'short') =>
    onUpdateCase((prev) => ({
      ...prev,
      reflect: {
        ...prev.reflect,
        items: prev.reflect.items.map((it) => {
          if (it.id !== itemId) return it;
          const attempt = it.attempt || emptyAttempt();
          const value =
            kind === 'essay' ? mergeTranscriptIntoField(attempt.value || '', transcript, true) : transcript.trim();
          return {
            ...it,
            attempt: { ...attempt, value, ...(kind === 'short' ? { checked: false, correct: null } : {}) },
          };
        }),
      },
    }));

  const deleteItem = (id: string) => {
    onUpdateCase((prev) => {
      const nextItems = prev.reflect.items.filter((x) => x.id !== id);
      return {
        ...prev,
        reflect: {
          ...prev.reflect,
          items: nextItems,
          selectedItemId: nextItems[0]?.id || null,
        },
      };
    });
    setCardMode('solve');
    onToast('문항을 삭제했습니다.');
  };

  const createManualVariant = () => {
    const orig = resolveCoreProblem(studentCase, 'reflect').text;
    const chosenKind: VariantResponseKind = responseKindPref === 'auto' ? 'math-input' : responseKindPref;
    const draftPoints = pointsForNewItem(includePoints, rf.difficulty);
    const blank: ReconstructedItem = {
      id: crypto.randomUUID(),
      title: `${curUnit ? curUnit.name : '새'} 동형문항`,
      conceptTag: curUnit ? `${curUnit.gradeLabel} ${curUnit.name}` : '직접 저작',
      difficulty: rf.difficulty,
      responseKind: chosenKind,
      originalProblem: orig,
      prompt: orig || '새 문항 본문을 입력하세요. 수식은 $...$ 로 작성합니다.',
      choices:
        chosenKind === 'multiple-choice'
          ? [
              { id: '1', text: '' },
              { id: '2', text: '' },
              { id: '3', text: '' },
              { id: '4', text: '' },
              { id: '5', text: '' },
            ]
          : [],
      ...(draftPoints ? { points: draftPoints } : {}),
      answer: { choiceId: chosenKind === 'multiple-choice' ? '1' : '', canonical: '', acceptable: [] },
      hint: '',
      explanation: '',
      analysis: { strategy: '', commonMistake: '' },
      solutionSteps: [''],
      keptCondition: '교사 직접 저작 문항',
      checkExpr: '',
      figure: null,
      attempt: emptyAttempt(),
      createdAt: new Date().toISOString(),
    };
    onUpdateCase((prev) => ({
      ...prev,
      reflect: {
        ...prev.reflect,
        items: [blank, ...prev.reflect.items].slice(0, 20),
        selectedItemId: blank.id,
      },
    }));
    setCardMode('author');
    onToast('새 동형문항 초안을 열었습니다. 바로 편집해 보세요.');
  };

  const runReconstruct = async () => {
    if (!curUnit) {
      onToast('먼저 단원을 선택해 주세요.');
      onOpenUnitPicker();
      return;
    }
    // The problem as every stage sees it (words and figure), and the photo only when the words are missing.
    const core = resolveCoreProblem(studentCase, 'reflect');
    const orig = core.text;
    const sourcePhoto = photoForProblem(core, fallbackPhoto, null);
    if (!hasCoreProblem(core) && !fallbackPhoto) {
      onToast('처음 문제를 적거나 E·S 단계에 문제·풀이 사진을 넣어 주세요.');
      return;
    }
    const targetCaseId = studentCase.id;
    const request = teacherRequest.trim();
    setSentRequest(request);
    setLoading(true);
    setError(null);
    try {
      const existingSummaries = rf.items.map((it) => `${it.title}: ${it.prompt.slice(0, 90)}`);
      const { original, items, meta } = await callReconstructAi({
        caseId: targetCaseId,
        unitId: studentCase.unitId,
        standardIds: studentCase.standardIds,
        unitLabel: `${curUnit.gradeLabel} ${curUnit.name}`,
        originalProblem: orig,
        diagnosis: studentCase.express.result?.diagnosis,
        correctAnswer: studentCase.express.result?.correctAnswer,
        difficulty: rf.difficulty,
        responseKind: responseKindPref,
        count: rf.batchCount,
        existingSummaries,
        image: sourcePhoto ? { base64: sourcePhoto.base64, mimeType: sourcePhoto.mimeType } : null,
        originalFigure: core.figure,
        originalFigureText: core.figureText,
        includePoints,
        teacherRequest: request,
      });
      const initialized = items.map((it) => ({ ...it, attempt: emptyAttempt() }));
      onUpdateCase((prev) => {
        const merged = [...initialized, ...prev.reflect.items].slice(0, 20);
        return {
          ...prev,
          reflect: {
            ...prev.reflect,
            originalProblem: orig || original,
            ...(prev.reflect.originalProblem.trim() ? {} : { originalFigure: core.figure, originalFigureText: core.figureText }),
            items: merged,
            selectedItemId: initialized[0]?.id || merged[0]?.id || null,
          },
        };
      }, targetCaseId);
      if (mountedRef.current) {
        setCardMode('solve');
        setHintOpen(false);
        setSolutionOpen(false);
      }
      onToast(`동형문항 ${initialized.length}개 생성 완료${request ? ' · 요청 사항 반영' : ''} (Tier ${meta.tier} · ${meta.model})`);
    } catch (err) {
      if (err instanceof PersonalKeyRequiredClientError) {
        onPersonalKeyRequired(err.tiersAttempted, err.message);
      } else if (mountedRef.current) {
        setError(err instanceof Error ? err.message : '문항 재구성 중 오류가 발생했습니다.');
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  // Atimath VariantBatchPanel pattern: sequential 3-tier batch (same -> similar -> harder) with Stop & Resume
  const executeBatchSlots = async (initialSlots: BatchSlot[]) => {
    if (!curUnit) {
      onToast('먼저 단원을 선택해 주세요.');
      onOpenUnitPicker();
      return;
    }
    // The problem as every stage sees it (words and figure), and the photo only when the words are missing.
    const core = resolveCoreProblem(studentCase, 'reflect');
    const orig = core.text;
    const sourcePhoto = photoForProblem(core, fallbackPhoto, null);
    if (!hasCoreProblem(core) && !fallbackPhoto) {
      onToast('처음 문제를 적거나 E·S 단계에 문제·풀이 사진을 넣어 주세요.');
      return;
    }

    const targetCaseId = studentCase.id;
    // One request for the whole batch: the field as it was when the batch (or 「이어서 만들기」) started.
    const request = teacherRequest.trim();
    setSentRequest(request);
    batchAbortRef.current = false;
    setBatchRunning(true);
    setBatchInterrupted(false);
    setBatchStopReason(null);
    setBatchExpanded(true);

    let slots = [...initialSlots];
    const runningSummaries = rf.items.map((it) => `${it.title}: ${it.prompt.slice(0, 90)}`);

    for (let i = 0; i < slots.length; i += 1) {
      if (slots[i].state === 'done') continue;
      if (batchAbortRef.current || !mountedRef.current) {
        if (mountedRef.current) {
          setBatchInterrupted(true);
          setBatchStopReason('사용자 요청으로 배치 생성을 잠시 멈췄습니다.');
        }
        break;
      }

      slots = slots.map((s, idx) => (idx === i ? { ...s, state: 'working', message: undefined } : s));
      if (mountedRef.current) setBatchSlots(slots);

      try {
        const { original, items } = await callReconstructAi({
          caseId: targetCaseId,
          unitId: studentCase.unitId,
          standardIds: studentCase.standardIds,
          unitLabel: `${curUnit.gradeLabel} ${curUnit.name}`,
          originalProblem: orig,
          diagnosis: studentCase.express.result?.diagnosis,
          correctAnswer: studentCase.express.result?.correctAnswer,
          difficulty: slots[i].difficulty,
          responseKind: responseKindPref,
          count: 1,
          existingSummaries: runningSummaries,
          image: sourcePhoto ? { base64: sourcePhoto.base64, mimeType: sourcePhoto.mimeType } : null,
          originalFigure: core.figure,
          originalFigureText: core.figureText,
          includePoints,
          teacherRequest: request,
        });
        if (!mountedRef.current) break;
        const created = items[0] ? { ...items[0], attempt: emptyAttempt() } : null;
        if (created) {
          runningSummaries.push(`${created.title}: ${created.prompt.slice(0, 90)}`);
          onUpdateCase((prev) => {
            const merged = [created, ...prev.reflect.items].slice(0, 20);
            return {
              ...prev,
              reflect: {
                ...prev.reflect,
                originalProblem: orig || original,
                ...(prev.reflect.originalProblem.trim() ? {} : { originalFigure: core.figure, originalFigureText: core.figureText }),
                items: merged,
                selectedItemId: prev.reflect.selectedItemId || created.id,
              },
            };
          }, targetCaseId);
          slots = slots.map((s, idx) =>
            idx === i ? { ...s, state: 'done', title: created.title, createdItemId: created.id } : s,
          );
          if (mountedRef.current) setBatchSlots(slots);
        } else {
          slots = slots.map((s, idx) =>
            idx === i ? { ...s, state: 'failed', message: '생성 결과가 비어 있습니다.' } : s,
          );
          if (mountedRef.current) setBatchSlots(slots);
        }
      } catch (err) {
        if (!mountedRef.current) break;
        if (err instanceof PersonalKeyRequiredClientError) {
          onPersonalKeyRequired(err.tiersAttempted, err.message);
          slots = slots.map((s, idx) =>
            idx === i ? { ...s, state: 'failed', message: 'AI 크레딧 한도 도달' } : s,
          );
          setBatchSlots(slots);
          setBatchInterrupted(true);
          setBatchStopReason(err.message);
          break;
        }
        const msg = err instanceof Error ? err.message : '생성 실패';
        slots = slots.map((s, idx) => (idx === i ? { ...s, state: 'failed', message: msg } : s));
        setBatchSlots(slots);
      }
    }

    if (mountedRef.current) setBatchRunning(false);
  };

  const startThreeTierBatch = () => {
    const initial: BatchSlot[] = (['numbers', 'same', 'similar', 'harder'] as VariantDifficulty[]).map((diff) => ({
      id: `batch_${diff}_${Date.now()}`,
      difficulty: diff,
      title: `${DIFF_META[diff].label} 동형문항`,
      state: 'waiting',
    }));
    setBatchSlots(initial);
    void executeBatchSlots(initial);
  };

  const resumeBatch = () => {
    if (!batchSlots.length) return;
    const retryable = batchSlots.map((s) => (s.state === 'failed' ? { ...s, state: 'waiting' as const } : s));
    setBatchSlots(retryable);
    void executeBatchSlots(retryable);
  };

  const loadSample = () => {
    const hasCustomItems = rf.items.some((it) => !it.__sample);
    if (
      hasCustomItems &&
      !window.confirm('현재 목록에 직접 만들거나 AI로 생성한 문항이 있습니다. 예시 문항으로 교체할까요?')
    ) {
      return;
    }
    const samples: ReconstructedItem[] = (JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.reconstructed)) as ReconstructedItem[]).map(
      (it) => ({ ...it, attempt: emptyAttempt() }),
    );
    onUpdateCase((prev) => ({
      ...prev,
      unitId: prev.unitId || SAMPLE_CASE_DATA.unitId,
      reflect: {
        ...prev.reflect,
        originalProblem: SAMPLE_CASE_DATA.problem,
        items: samples,
        selectedItemId: samples[0].id,
      },
    }));
    setCardMode('solve');
    onToast('동형문항과 SVG 그래프 예시 2종을 불러왔습니다.');
  };

  const scheduleFollowup = (item: ReconstructedItem, checkpoint: 'immediate' | 'delayed_7d') => {
    const days = checkpoint === 'delayed_7d' ? 7 : 0;
    // The same text is the same booking: a booking made before 「바꾸기」 (same id, old text) does not block the revision.
    const { refused, message } = followupBookingMessage(checkpoint, followupBookingFor(studentCase.followups, item, checkpoint));
    if (refused) {
      onToast(message);
      return;
    }
    const fu = createDelayedFollowup(studentCase.id, checkpoint, item.prompt, days, { itemId: item.id });
    onUpdateCase((prev) => ({
      ...prev,
      followups: [fu, ...prev.followups],
    }));
    onToast(message);
  };

  const handleConfirmAndIssue = (item: ReconstructedItem) => {
    const warnings: string[] = [];
    if (item.checkWarning) warnings.push(`- ${item.checkWarning}`);
    if (item.figureGuardWarning) warnings.push(`- ${item.figureGuardWarning}`);
    if (item.needsRecheck) warnings.push('- 문항 본문을 수정했습니다. 정답, 검산, 도형 일치 여부를 확인해 주세요.');
    if (warnings.length > 0) {
      const ok = window.confirm(
        `영수증 발급 전 교사 확인이 필요합니다:\n\n${warnings.join('\n')}\n\n내용을 확인했고 학생용 영수증을 발급할까요?`,
      );
      if (!ok) return;
    }
    const issued = onIssueReceipt(item);
    if (issued && item.needsRecheck) {
      updateItem(item.id, { needsRecheck: false });
    }
  };

  const handleCheckAnswer = (item: ReconstructedItem) => {
    const current = item.attempt || emptyAttempt();
    const verdict = gradeAttempt(item, current);
    if (verdict === null) {
      onToast(item.responseKind === 'multiple-choice' ? '보기를 하나 선택해 주세요.' : '답안을 입력해 주세요.');
      return;
    }
    updateAttempt(item.id, {
      checked: true,
      correct: verdict,
      checkedAt: new Date().toISOString(),
    });
    onToast(verdict ? '정답입니다.' : '다시 확인해 보세요. 힌트나 단계별 풀이를 열어 볼 수 있습니다.');
  };

  const batchDone = batchSlots.filter((s) => s.state === 'done').length;
  const batchFailed = batchSlots.filter((s) => s.state === 'failed').length;
  const batchRemaining = batchSlots.filter((s) => s.state === 'waiting' || s.state === 'failed').length;
  const batchProcessed = batchSlots.filter((s) => s.state === 'done' || s.state === 'failed').length;

  const activeAttempt = activeItem?.attempt || emptyAttempt();

  // 연습장 종이 (SHEET-CONTRACT 4.5, 5.6): the item printed at the top of the practice pad's paper. It is laid out in
  // solve mode only: the editor changes the item with every key, and the paper follows once the teacher is back.
  const activePosition = activeItem ? rf.items.findIndex((it) => it.id === activeItem.id) + 1 : 0;
  const sheetNumber = practiceSheetNumber(activeAttempt.sheet, activePosition);
  const practiceSource = useMemo<SheetItem | null>(
    () =>
      activeItem && cardMode === 'solve'
        ? sheetItemFromVariant(activeItem, { heading: practiceSheetHeading(activeItem.difficulty), number: sheetNumber })
        : null,
    // The printed fields only: the item object is replaced with every stroke written on its pad.
    [
      cardMode,
      sheetNumber,
      activeItem?.id,
      activeItem?.difficulty,
      activeItem?.prompt,
      activeItem?.box,
      activeItem?.points,
      activeItem?.figure,
      activeItem?.figurePresentation,
      activeItem?.figureText,
      activeItem?.choices,
      activeItem?.responseKind,
    ],
  );
  const practice = usePracticeSheet(practiceSource, activeAttempt);
  const practiceHash = useMemo(() => (practiceSource ? sheetItemHash(practiceSource) : null), [practiceSource]);
  // A paper emptied to nothing drops its record and is laid out again (4.5). Meanwhile the paper it had stays on
  // screen when it prints the same item, so the pad is not unmounted and 「되돌리기」 still brings the ink back.
  const lastSheetRef = useRef<{ itemId: string; sheet: SheetNote } | null>(null);
  if (activeItem && practice.sheet) lastSheetRef.current = { itemId: activeItem.id, sheet: practice.sheet };
  const heldSheet = lastSheetRef.current;
  const practiceSheet: SheetNote | null =
    practice.sheet ??
    (practice.mode === 'preparing' && activeItem && heldSheet?.itemId === activeItem.id && heldSheet.sheet.hash === practiceHash
      ? heldSheet.sheet
      : null);
  /** The card of 5.6: the pad comes before the answer box and, once the paper prints the item, replaces the item card. */
  const sheetCard = scratchpadOpen && cardMode === 'solve' && (practice.mode === 'sheet' || practice.mode === 'preparing');
  const sheetOnPaper = sheetCard && practiceSheet !== null;
  const printedChoices = sheetOnPaper && practiceSheet ? practiceSheet.item.choices ?? [] : [];

  const renewPracticePaper = (itemId: string) => {
    if (!window.confirm(PRACTICE_SHEET_TEXT.renewConfirm)) return;
    updateAttempt(itemId, practice.reset());
  };

  return (
    <div>
      <div className="stage-banner">
        <HStepsIcon stage="reflect" size={48} className="stage-banner-hsteps-icon" />
        <div>
          <h2>S · 메타인지 성찰·문항 재구성 (Self-reflection)</h2>
          <p>
            계통도 배움 지도로 선행·현재·후속 단원을 되짚고, 학생이 스스로 점검할 동형·유사·심화 문항(수식·SVG 도형)을
            재구성해 영수증과 QR로 배부합니다.
          </p>
          <span className="meta-tag">재구성 문항의 숫자, 정답, 도형은 교사가 최종 확인</span>
        </div>
      </div>

      {/* 1. Reflect 배움 지도 */}
      <div className="card" style={{ padding: 18 }}>
        <h3>
          <span className="step-num">1</span>배움 지도
          <span className="hint" style={{ fontWeight: 450 }}>선행, 현재, 후속 단원과 배움잇다 계통도 맵</span>
        </h3>
        <LineageMap
          core={core}
          unitId={studentCase.unitId}
          onSelectUnit={onSelectUnit}
          focusedTypeId={rf.focusedTypeId}
          onSelectType={(tid) =>
            onUpdateCase((prev) => ({ ...prev, reflect: { ...prev.reflect, focusedTypeId: tid } }))
          }
        />
      </div>

      {/* 2. 문항 재구성: 동형·유사·심화 생성과 배치 */}
      <div className="card">
        <h3>
          <span className="step-num">2</span>문항 재구성
          <span className="hint" style={{ fontWeight: 450 }}>동형·유사·심화 문항 만들기, 편집, 풀이 확인</span>
        </h3>

        <div className="field-label">
          원본 문제 <span className="hint">(비어 있으면 E 단계 풀이 사진 속 문제를 사용합니다)</span>
        </div>
        <EditableMathField
          value={rf.originalProblem}
          onChange={(next) =>
            onUpdateCase((prev) => ({
              ...prev,
              reflect: { ...prev.reflect, originalProblem: next },
            }))
          }
          label="원본 문제"
          rows={2}
          placeholder="예: (-2/3) ÷ (4/9) 를 계산하시오. 또는 일차함수 y = -2x + 4의 그래프와 두 축으로 둘러싸인 넓이를 구하시오."
        />
        <OriginalProblemPreview
          studentCase={studentCase}
          onUpdateCase={onUpdateCase}
          onToast={onToast}
          photo={fallbackPhoto}
          unitLabel={curUnit ? `${curUnit.gradeLabel} ${curUnit.name}` : ''}
        />

        <div className="variant-toolbar-grid">
          <div>
            <div className="field-label">재구성 난이도</div>
            <SegmentedControl
              label="재구성 난이도 선택"
              size="lg"
              layout="fill"
              value={rf.difficulty}
              onChange={(val) =>
                onUpdateCase((prev) => ({
                  ...prev,
                  reflect: { ...prev.reflect, difficulty: val as VariantDifficulty },
                }))
              }
            >
              {(['numbers', 'same', 'similar', 'harder'] as VariantDifficulty[]).map((d) => (
                <SegmentedControlItem key={d} value={d} label={DIFF_META[d].short} />
              ))}
            </SegmentedControl>
          </div>

          <div>
            <label htmlFor="reflect-response-kind" className="field-label">문항 형식</label>
            <select
              id="reflect-response-kind"
              value={responseKindPref}
              onChange={(e) =>
                onUpdateCase((prev) => ({
                  ...prev,
                  reflect: { ...prev.reflect, responseKind: e.target.value as VariantResponseKind | 'auto' },
                }))
              }
            >
              {(['auto', 'multiple-choice', 'math-input', 'text-input', 'essay'] as const).map((k) => (
                <option key={k} value={k}>{RESPONSE_KIND_LABELS[k]}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="reflect-batch-count" className="field-label">생성 개수</label>
            <select
              id="reflect-batch-count"
              value={rf.batchCount}
              onChange={(e) =>
                onUpdateCase((prev) => ({
                  ...prev,
                  reflect: { ...prev.reflect, batchCount: Number(e.target.value) || 1 },
                }))
              }
            >
              {[1, 2, 3].map((n) => (
                <option key={n} value={n}>{n}문항 생성</option>
              ))}
            </select>
          </div>

          {/* 배점은 기본으로 넣지 않는다. 켜면 그 뒤에 만드는 문항(AI·배치·직접 저작)에만 붙는다. */}
          <div style={{ gridColumn: '1 / -1' }}>
            <Switch
              label="배점 넣기"
              description="켜면 지금부터 만드는 문항에 배점(2점·3점·4점)이 붙습니다. 이미 만든 문항은 「문항 편집 · 저작」의 배점에서 넣거나 뺄 수 있습니다."
              value={includePoints}
              onChange={(checked) =>
                onUpdateCase((prev) => ({
                  ...prev,
                  reflect: { ...prev.reflect, includePoints: checked },
                }))
              }
            />
          </div>

          {/* 「요청 사항」: what the teacher wants of the items made from here (AI·배치), kept per case, sent as teacherRequest. */}
          <div className="reflect-request" style={{ gridColumn: '1 / -1', minWidth: 0 }}>
            <label htmlFor="reflect-teacher-request" className="field-label">
              요청 사항 <span className="hint">(선택)</span>
            </label>
            <textarea
              id="reflect-teacher-request"
              name="teacherRequest"
              rows={2}
              maxLength={GENERATION_REQUEST_MAX}
              value={teacherRequest}
              aria-describedby="reflect-teacher-request-hint reflect-teacher-request-figure"
              placeholder="예: 실생활 상황으로 바꾸고 그림에 반지름을 표시 / 그래프 눈금을 1 간격으로, 색칠한 부분만 칠하기 / 선택지는 분수로"
              onChange={(e) => {
                const next = e.target.value;
                setTeacherRequest(() => next);
              }}
            />
            <p
              id="reflect-teacher-request-hint"
              className="hint"
              style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 12px', margin: '4px 0 0', fontSize: 12.5 }}
            >
              <span style={{ minWidth: 0 }}>
                「AI 동형문항 만들기」와 「배치 미리 만들기 (4종)」 모두 이 요청을 반영해요. 비워 두면 지금처럼 만들어요. 고른
                재구성 난이도와 정답 검사가 요청보다 먼저이고, 따르지 못한 부분은 문항의 「난이도·조건 유지」에 적혀요.
              </span>
              <span aria-hidden="true" style={{ marginLeft: 'auto', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                {teacherRequest.length}/{GENERATION_REQUEST_MAX}
              </span>
            </p>
            <p id="reflect-teacher-request-figure" className="hint" style={{ margin: '2px 0 0', fontSize: 12.5 }}>
              그림은 평면도형, 좌표평면의 그래프, 각기둥·각뿔 같은 입체의 겨냥도만 그릴 수 있어요. 사람·사물·장면 같은
              일러스트는 그리지 못해서, 그릴 수 있는 도형·그래프로 바꾸거나 말로 적어 둬요.
            </p>
            <div
              role="group"
              aria-label="자주 쓰는 요청 (누르면 칸에 적혀요)"
              style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}
            >
              {GENERATION_REQUEST_SUGGESTIONS.map((s) => (
                <Button key={s} label={s} variant="secondary" size="sm" onClick={() => setTeacherRequest((now) => withSuggestion(now, s))} />
              ))}
            </div>
          </div>
        </div>

        <div className="row hsteps-action-row reflect-gen-actions">
          <Button
            label={loading ? `동형문항 ${rf.batchCount}개 생성·검산 중` : 'AI 동형문항 만들기'}
            variant="primary"
            size="lg"
            icon={<Layers size={16} />}
            isLoading={loading}
            isDisabled={batchRunning}
            onClick={runReconstruct}
          />
          <Button
            label={batchRunning ? '4종 배치 생성 중' : '배치 미리 만들기 (4종)'}
            variant="secondary"
            size="lg"
            icon={<RefreshCw size={15} />}
            isLoading={batchRunning}
            isDisabled={loading}
            onClick={startThreeTierBatch}
          />
          <Button
            label="새 문항 직접 저작"
            variant="secondary"
            size="lg"
            icon={<Plus size={15} />}
            onClick={createManualVariant}
          />
          <Button
            label="E·S 처음 문제 가져오기"
            variant="ghost"
            size="lg"
            icon={<ArrowDown size={15} />}
            isDisabled={loading || batchRunning}
            onClick={pullOriginal}
          />
          <Button
            label="예시 불러오기"
            variant="ghost"
            size="lg"
            isDisabled={loading || batchRunning}
            onClick={loadSample}
          />
        </div>

        <AiProgressBanner
          active={loading || batchRunning}
          feature="reconstruct"
          title={
            batchRunning
              ? 'AI가 4종(숫자만·같은 난이도·유사·심화) 동형문항을 생성·검산 중입니다...'
              : 'AI가 동형문항을 생성·검산 중입니다...'
          }
          subtitle={sentRequest ? `요청 사항: ${sentRequest}` : undefined}
          stageHint="수식·정답 BigInt 검산과 SVG 도형 좌표 검증까지 자동으로 처리하고 있습니다. (보통 25~60초, 최대 약 3분 30초)"
        />

        {/* Atimath VariantBatchPanel: 4종 순차 배치 진행 상태판 */}
        {batchSlots.length > 0 && (
          <section className="variant-batch-panel" aria-label="AI 동형문제 미리 만들기 진행 현황">
            <div className="variant-batch-head">
              <div>
                <strong>AI 동형문제 미리 만들기 (숫자만 · 같은 난이도 · 유사 변형 · 조금 어렵게)</strong>
                <div className="hint" role="status">
                  {batchDone}/{batchSlots.length} 완료
                  {batchFailed > 0 ? ` · 실패 ${batchFailed}개` : ''}
                  {batchRunning ? ' · 순차 생성 및 검산 중' : batchInterrupted ? ` · 멈춤 (남은 ${batchRemaining}개)` : ' · 완료'}
                </div>
              </div>
              <div className="row" style={{ gap: 6 }}>
                {batchRunning && (
                  <Button
                    label="멈추기"
                    variant="secondary"
                    size="md"
                    icon={<Square size={13} />}
                    onClick={() => {
                      batchAbortRef.current = true;
                    }}
                  />
                )}
                {!batchRunning && batchRemaining > 0 && (
                  <Button
                    label={`남은 ${batchRemaining}개 이어서 만들기`}
                    variant="primary"
                    size="md"
                    onClick={resumeBatch}
                  />
                )}
                {!batchRunning && (
                  <Button
                    label="닫기"
                    variant="ghost"
                    size="md"
                    onClick={() => setBatchSlots([])}
                  />
                )}
                <Button
                  label={batchExpanded ? '접기' : '자세히'}
                  variant="ghost"
                  size="md"
                  icon={batchExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                  onClick={() => setBatchExpanded((v) => !v)}
                />
              </div>
            </div>
            <progress
              className="variant-batch-progress"
              max={batchSlots.length}
              value={batchProcessed}
              aria-label={`${batchSlots.length}개 중 ${batchProcessed}개 처리`}
            />
            {batchStopReason && !batchRunning && (
              <div className="hint" role="alert" style={{ color: 'var(--warn)', marginTop: 6 }}>
                {batchStopReason}
              </div>
            )}
            {batchExpanded && (
              <ol className="variant-batch-list">
                {batchSlots.map((slot) => (
                  <li key={slot.id} className={`variant-batch-item state-${slot.state}`}>
                    <span className="meta-tag muted">{DIFF_META[slot.difficulty].short}</span>
                    <span style={{ fontWeight: 650, flex: '1 1 160px' }}>{slot.title}</span>
                    <Badge
                      label={BATCH_STATE_LABELS[slot.state]}
                      variant={
                        slot.state === 'done'
                          ? 'success'
                          : slot.state === 'failed'
                            ? 'error'
                            : slot.state === 'working'
                              ? 'info'
                              : 'neutral'
                      }
                    />
                    {slot.message && <span className="hint">{slot.message}</span>}
                    {slot.state === 'done' && slot.createdItemId && (
                      <Button
                        label="열기"
                        variant="secondary"
                        size="md"
                        onClick={() => {
                          selectItem(slot.createdItemId!);
                          setCardMode('solve');
                        }}
                      />
                    )}
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}

        {error && (
          <div style={{ marginTop: 14 }}>
            <Banner status="error" title="문항 재구성 오류" description={error} />
          </div>
        )}

        {/* 문항 탭 스트립 + 활성 문항 작업 영역 */}
        <div style={{ marginTop: 18 }}>
          {rf.items.length === 0 ? (
            <EmptyState
              title="아직 저작·재구성된 동형문항이 없습니다"
              description="AI 동형문항 만들기, 4종 배치 미리 만들기, 또는 새 문항 직접 저작으로 시작해 보세요."
              isCompact
              actions={<Button label="동형·SVG 예시 보기" variant="secondary" size="lg" onClick={loadSample} />}
            />
          ) : (
            <>
              <div ref={pillStripRef} className="variant-pill-strip" role="group" aria-label="생성된 동형문항 목록">
                {rf.items.map((item, idx) => {
                  const selected = activeItem?.id === item.id;
                  const pill = verdictPill(item.attempt);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={selected}
                      className={`variant-pill-btn ${selected ? 'active' : ''}`}
                      onClick={() => selectItem(item.id)}
                    >
                      <span className="variant-pill-idx">{idx + 1}</span>
                      <span>{DIFF_META[item.difficulty]?.short || item.difficulty}</span>
                      <span className="variant-pill-title">{item.title}</span>
                      {pill && (
                        <span className={`variant-verdict-dot ${pill === '○' ? 'ok' : 'err'}`}>
                          <span aria-hidden="true">{pill}</span>
                          <span className="sr-only">{pill === '○' ? '정답 확인됨' : '오답 재확인 필요'}</span>
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {activeItem && (
                <article key={revisionRound} className="variant-card selected variant-active-card">
                  <div className="row variant-card-head variant-card-head--revise">
                    <div className="row variant-card-meta">
                      <Badge label={DIFF_META[activeItem.difficulty]?.label || activeItem.difficulty} variant="info" />
                      <span className="meta-tag muted">
                        {RESPONSE_KIND_LABELS[activeItem.responseKind] || activeItem.responseKind}
                      </span>
                      <strong className="variant-card-title">{activeItem.title}</strong>
                      {activeItem.__sample && <Badge label="예시" variant="warning" />}
                    </div>
                    <div className="variant-mode-switch">
                      <SegmentedControl
                        label="문항 보기 모드 전환"
                        size="md"
                        layout="fill"
                        value={cardMode}
                        onChange={(val) => setCardMode(val === 'author' ? 'author' : 'solve')}
                      >
                        <SegmentedControlItem value="solve" label="문제 풀기 · 연습장" />
                        <SegmentedControlItem value="author" label="문항 편집 · 저작" />
                      </SegmentedControl>
                    </div>
                    {/* 「문항 수정하기」 at the card's top right: AI revises the whole item as asked (ItemReviseDialog). */}
                    <div className="variant-card-revise" data-item-revise-open="">
                      <Button
                        label="문항 수정하기"
                        variant="secondary"
                        size="md"
                        icon={<Wand2 size={15} />}
                        onClick={() => setRevise({ caseId: studentCase.id, itemId: activeItem.id, open: true })}
                      />
                    </div>
                  </div>

                  {cardMode === 'author' ? (
                    <VariantAuthorEditor
                      key={activeItem.id}
                      item={activeItem}
                      onChange={(patch) => updateItem(activeItem.id, patch)}
                      onDone={() => setCardMode('solve')}
                      onDelete={() => deleteItem(activeItem.id)}
                      originalFigure={resolveCoreProblem(studentCase, 'reflect').figure}
                      unitLabel={curUnit ? `${curUnit.gradeLabel} ${curUnit.name}` : ''}
                      caseId={studentCase.id}
                      onToast={onToast}
                    />
                  ) : (
                    <>
                      {/* 수능형 문항: 번호·발문·[배점]·조건/보기 상자·그림이 한 문항 (src/components/exam/ExamItem.tsx).
                          When the practice pad's paper prints the item, the paper is the item card (5.6). */}
                      {!sheetOnPaper && (
                        <ExamItem
                          className="variant-exam-item"
                          number={rf.items.findIndex((it) => it.id === activeItem.id) + 1}
                          points={activeItem.points}
                          stem={activeItem.prompt}
                          box={activeItem.box}
                          figure={activeItem.figure}
                          figurePresentation={activeItem.figurePresentation}
                          figureText={activeItem.figureText}
                          choiceMode="none"
                          label="재구성 문항"
                        />
                      )}
                      <VariantFigureTools
                        item={activeItem}
                        originalFigure={resolveCoreProblem(studentCase, 'reflect').figure}
                        unitLabel={curUnit ? `${curUnit.gradeLabel} ${curUnit.name}` : ''}
                        caseId={studentCase.id}
                        onChange={patchItemThisRound(activeItem.id)}
                        onToast={toastThisRound()}
                      />

                      {/* 문제지 연습장 (5.6): the notice of an item edited after the paper was printed, then the pad
                          with the item on its paper (a stand-in while the paper is laid out), above the answer box. */}
                      {sheetCard && (
                        <div className="variant-sheet-area" data-practice-paper={practice.mode}>
                          {sheetOnPaper && practice.changed && (
                            <div className="variant-sheet-note is-changed" role="status" data-sheet-changed="practice">
                              <p className="variant-sheet-note-text">{PRACTICE_SHEET_TEXT.changed}</p>
                              <Button
                                label={PRACTICE_SHEET_TEXT.renew}
                                variant="secondary"
                                size="md"
                                icon={<RefreshCw size={14} />}
                                onClick={() => renewPracticePaper(activeItem.id)}
                              />
                            </div>
                          )}
                          {practiceSheet ? (
                            <div className="variant-scratchpad-wrap variant-sheet-pad">
                              <VariantScratchpadCanvas
                                key={`${activeItem.id}:sheet-${practiceSheet.hash}`}
                                sheet={practiceSheet}
                                exportName={`${(activeItem.title || '').trim() || '재구성 문항'} 풀이`}
                                strokes={activeAttempt.strokes || []}
                                onChange={(nextStrokes: VariantStroke[]) =>
                                  updateAttempt(activeItem.id, practice.commit(nextStrokes))
                                }
                                pages={practice.pages}
                                onAddPage={() => updateAttempt(activeItem.id, practice.addPage())}
                                disabled={!practice.canWrite}
                              />
                            </div>
                          ) : (
                            <div className="variant-sheet-placeholder" data-paper-placeholder="practice">
                              <div className="variant-sheet-placeholder-paper" role="status" aria-live="polite">
                                {PRACTICE_SHEET_TEXT.preparing}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Atimath 방식 즉석 풀이 및 자동 채점 / 자가 판정 */}
                      <div className="variant-solve-box">
                        {activeItem.responseKind === 'multiple-choice' && activeItem.choices && activeItem.choices.length > 0 ? (
                          <div className="exam-item variant-exam-choices">
                            {/* The paper prints ①~⑤ with their texts: here only the marks, the answer (5.5). */}
                            <ExamChoices
                              label={printedChoices.length > 0 ? undefined : '객관식 보기'}
                              marksOnly={printedChoices.length > 0}
                              choices={printedChoices.length > 0 ? printedChoices : activeItem.choices}
                              selectedId={activeAttempt.selectedId}
                              correctId={activeAttempt.checked ? (activeItem.choices.find((ch) => isCorrectChoice(activeItem, ch.id))?.id ?? null) : null}
                              wrongId={
                                activeAttempt.checked && activeAttempt.selectedId && !isCorrectChoice(activeItem, activeAttempt.selectedId)
                                  ? activeAttempt.selectedId
                                  : null
                              }
                              onSelect={(id) => updateAttempt(activeItem.id, { selectedId: id, checked: false, correct: null })}
                            />
                          </div>
                        ) : activeItem.responseKind === 'essay' ? (
                          <div>
                            <label htmlFor="variant-essay-input" className="field-label">서술형 답안 작성</label>
                            <VoiceField
                              fieldLabel="서술형 답안"
                              align="start"
                              getContext={() => ({ question: activeItem.prompt || undefined, unit: curUnit ? `${curUnit.gradeLabel} ${curUnit.name}` : undefined })}
                              onTranscript={(text) => setAttemptFromVoice(activeItem.id, text, 'essay')}
                            >
                              <textarea
                                id="variant-essay-input"
                                rows={3}
                                value={activeAttempt.value || ''}
                                onChange={(e) => updateAttempt(activeItem.id, { value: e.target.value })}
                                placeholder="풀이 과정과 결론을 작성한 뒤 해설과 비교해 자가 판정해 보세요."
                              />
                            </VoiceField>
                            <div className="row" style={{ gap: 8, marginTop: 10 }}>
                              <Button
                                label="맞았어요 (○)"
                                variant={activeAttempt.selfVerdict === 'correct' ? 'primary' : 'secondary'}
                                size="lg"
                                icon={<CheckCircle2 size={15} />}
                                onClick={() =>
                                  updateAttempt(activeItem.id, {
                                    checked: true,
                                    selfVerdict: 'correct',
                                    checkedAt: new Date().toISOString(),
                                  })
                                }
                              />
                              <Button
                                label="다시 볼게요 (×)"
                                variant={activeAttempt.selfVerdict === 'wrong' ? 'destructive' : 'secondary'}
                                size="lg"
                                icon={<XCircle size={15} />}
                                onClick={() =>
                                  updateAttempt(activeItem.id, {
                                    checked: true,
                                    selfVerdict: 'wrong',
                                    checkedAt: new Date().toISOString(),
                                  })
                                }
                              />
                            </div>
                          </div>
                        ) : (
                          <div>
                            <label htmlFor="variant-short-answer" className="field-label">
                              {activeItem.responseKind === 'math-input' ? '수식·숫자 답안 입력' : '단답 입력'}
                            </label>
                            <div className="row hsteps-inline-add variant-short-answer-row">
                              <VoiceField
                                fieldLabel={activeItem.responseKind === 'math-input' ? '수식·숫자 답안' : '단답'}
                                mode="answer"
                                getContext={() => ({ question: activeItem.prompt || undefined, unit: curUnit ? `${curUnit.gradeLabel} ${curUnit.name}` : undefined })}
                                onTranscript={(text) => setAttemptFromVoice(activeItem.id, text, 'short')}
                              >
                                <input
                                  id="variant-short-answer"
                                  type="text"
                                  value={activeAttempt.value || ''}
                                  onChange={(e) =>
                                    updateAttempt(activeItem.id, {
                                      value: e.target.value,
                                      checked: false,
                                      correct: null,
                                    })
                                  }
                                  onKeyDown={(e) => {
                                    if (isCommitEnter(e)) handleCheckAnswer(activeItem);
                                  }}
                                  placeholder="예: -3/2 또는 12"
                                  className="hsteps-inline-add-input"
                                />
                              </VoiceField>
                              <Button
                                label="채점하기"
                                variant="primary"
                                size="lg"
                                icon={<CheckCircle2 size={15} />}
                                onClick={() => handleCheckAnswer(activeItem)}
                              />
                            </div>
                            {activeAttempt.value && activeAttempt.value.includes('$') && (
                              <div className="hint" style={{ marginTop: 6 }}>
                                입력 미리보기: <MathText text={activeAttempt.value} />
                              </div>
                            )}
                          </div>
                        )}

                        <div className="row variant-solve-actions">
                          <div className="row variant-solve-actions-group">
                            {activeItem.responseKind === 'multiple-choice' && (
                              <Button
                                label="채점하기"
                                variant="primary"
                                size="lg"
                                icon={<CheckCircle2 size={15} />}
                                onClick={() => handleCheckAnswer(activeItem)}
                              />
                            )}
                            <Button
                              label="다시 풀기"
                              variant="ghost"
                              size="lg"
                              icon={<RotateCcw size={14} />}
                              onClick={() =>
                                updateAttempt(activeItem.id, {
                                  value: '',
                                  selectedId: '',
                                  checked: false,
                                  correct: null,
                                  selfVerdict: null,
                                })
                              }
                            />
                          </div>
                          <div className="row" style={{ gap: 8 }}>
                            <Button
                              label={scratchpadOpen ? '필기 연습장 접기' : '필기 연습장 열기'}
                              variant="secondary"
                              size="lg"
                              icon={<PenLine size={15} />}
                              onClick={() => setScratchpadOpen((v) => !v)}
                            />
                          </div>
                        </div>

                        {activeAttempt.checked && activeAttempt.correct !== null && (
                          <div style={{ marginTop: 10 }}>
                            <Banner
                              status={activeAttempt.correct ? 'success' : 'warning'}
                              title={activeAttempt.correct ? '정답입니다' : '다시 한 번 확인해 보세요'}
                              description={
                                activeAttempt.correct
                                  ? '스스로 풀어서 맞혔습니다. 원한다면 심화 변형이나 영수증 발급으로 이어가세요.'
                                  : '아래 힌트나 단계별 풀이를 확인하고 필기 연습장에서 다시 정리해 보세요.'
                              }
                            />
                          </div>
                        )}
                      </div>

                      {/* Atimath 펜·형광펜·지우개·도형 필기 연습장 캔버스: blank paper, exactly as before, for a pad
                          holding ink written before the item was printed on the paper (4.5) */}
                      {scratchpadOpen && !sheetCard && practice.mode !== 'reload' && (
                        <div className="variant-scratchpad-wrap">
                          <VariantScratchpadCanvas
                            key={activeItem.id}
                            strokes={activeAttempt.strokes || []}
                            onChange={(nextStrokes: VariantStroke[]) =>
                              updateAttempt(activeItem.id, practice.commit(nextStrokes))
                            }
                          />
                        </div>
                      )}
                      {/* A paper printed by a newer version of the app: no pad, nothing written on it (4.6). */}
                      {scratchpadOpen && practice.mode === 'reload' && (
                        <div className="variant-sheet-note is-reload" role="status" data-sheet-reload="practice">
                          <p className="variant-sheet-note-text">{PRACTICE_SHEET_TEXT.reload}</p>
                          <Button
                            label={PRACTICE_SHEET_TEXT.reloadButton}
                            variant="secondary"
                            size="md"
                            icon={<RefreshCw size={14} />}
                            onClick={() => window.location.reload()}
                          />
                        </div>
                      )}

                      {/* 힌트 · 정답 · 단계별 풀이 토글 (수식 완벽 렌더링) */}
                      <div className="row hsteps-action-row variant-reveal-actions">
                        {activeItem.hint && (
                          <Button
                            label={hintOpen ? '힌트 숨기기' : '학생용 힌트 보기'}
                            variant="secondary"
                            size="lg"
                            icon={hintOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                            onClick={() => setHintOpen((v) => !v)}
                          />
                        )}
                        <Button
                          label={solutionOpen ? '정답·해설 숨기기' : '교사용 정답·단계별 풀이 보기'}
                          variant="secondary"
                          size="lg"
                          icon={solutionOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                          onClick={() => setSolutionOpen((v) => !v)}
                        />
                        <Button
                          label="문항 직접 수정"
                          variant="ghost"
                          size="lg"
                          icon={<PenLine size={14} />}
                          onClick={() => setCardMode('author')}
                        />
                      </div>

                      {hintOpen && activeItem.hint && (
                        <div className="q-guide" style={{ marginTop: 10 }}>
                          <strong>학생용 힌트:</strong> <MathText text={activeItem.hint} />
                        </div>
                      )}

                      {solutionOpen && (
                        <div className="grid-2" style={{ marginTop: 10, gap: 10 }}>
                          <div className="q-guide" style={{ margin: 0 }}>
                            <div style={{ fontWeight: 750, color: 'var(--ok)', marginBottom: 6 }}>정답 및 동치 답안</div>
                            <div style={{ fontSize: 15, fontWeight: 700 }}>
                              <MathText text={activeItem.answer.canonical || '-'} />
                            </div>
                            {activeItem.answer.acceptable && activeItem.answer.acceptable.length > 0 && (
                              <div className="hint" style={{ marginTop: 4 }}>
                                동치 답안:{' '}
                                {activeItem.answer.acceptable.map((acc, ai) => (
                                  <span key={ai}>
                                    {ai > 0 ? ', ' : ''}
                                    <MathText text={acc} />
                                  </span>
                                ))}
                              </div>
                            )}
                            {activeItem.explanation && (
                              <div style={{ marginTop: 8 }}>
                                <strong>핵심 해설:</strong> <MathText text={activeItem.explanation} />
                              </div>
                            )}
                          </div>

                          <div className="q-guide" style={{ margin: 0 }}>
                            <div style={{ fontWeight: 750, marginBottom: 6 }}>단계별 풀이 및 오답 분석</div>
                            {activeItem.solutionSteps.length > 0 && (
                              <ol style={{ margin: '0 0 8px', paddingLeft: 18 }}>
                                {activeItem.solutionSteps.map((st, si) => (
                                  <li key={si} style={{ marginBottom: 4 }}>
                                    <MathText text={st} />
                                  </li>
                                ))}
                              </ol>
                            )}
                            {activeItem.analysis?.strategy && (
                              <div className="hint">
                                <strong>전략:</strong> <MathText text={activeItem.analysis.strategy} />
                              </div>
                            )}
                            {activeItem.analysis?.commonMistake && (
                              <div className="hint" style={{ marginTop: 4 }}>
                                <strong>흔한 실수:</strong> <MathText text={activeItem.analysis.commonMistake} />
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {activeItem.keptCondition && (
                        <div className="hint" style={{ marginTop: 10 }}>
                          <strong>난이도·조건 유지:</strong> <MathText text={activeItem.keptCondition} />
                        </div>
                      )}
                      {activeItem.needsRecheck && (
                        <div style={{ marginTop: 10 }}>
                          <Banner
                            status="warning"
                            title="문항 본문 수정됨"
                            description="정답, 검산식, 도형이 새 문제와 일치하는지 확인해 주세요."
                          />
                        </div>
                      )}
                      {activeItem.checkWarning && (
                        <div style={{ marginTop: 10 }}>
                          <Banner status="warning" title="검산 경고" description={activeItem.checkWarning} />
                        </div>
                      )}

                      <div className="row hsteps-footer-actions variant-card-footer">
                        <div className="row hsteps-footer-primary-group">
                          <Button
                            label="이 문항으로 영수증 발급 (PNG · QR)"
                            variant="primary"
                            size="lg"
                            icon={<Receipt size={15} />}
                            onClick={() => handleConfirmAndIssue(activeItem)}
                          />
                          <Button
                            label="1주 후 재확인 예약"
                            variant="secondary"
                            size="lg"
                            icon={<CalendarClock size={15} />}
                            onClick={() => scheduleFollowup(activeItem, 'delayed_7d')}
                          />
                          <Button
                            label="즉시 재확인 예약"
                            variant="ghost"
                            size="lg"
                            onClick={() => scheduleFollowup(activeItem, 'immediate')}
                          />
                        </div>
                        <Button
                          label="다른 숫자로 추가 생성"
                          variant="ghost"
                          size="lg"
                          icon={<RefreshCw size={14} />}
                          isDisabled={loading || batchRunning}
                          onClick={runReconstruct}
                        />
                      </div>
                    </>
                  )}
                </article>
              )}
            </>
          )}
        </div>
      </div>

      {/* 「문항 수정하기」 → 「바꾸기」. Outside the card, which is drawn anew after 「바꾸기」. */}
      {revise && activeItem && revise.caseId === studentCase.id && revise.itemId === activeItem.id && (
        <ItemReviseDialog
          key={`${studentCase.id}:${activeItem.id}`}
          isOpen={revise.open}
          onOpenChange={(open) => setRevise((cur) => (cur ? { ...cur, open } : cur))}
          item={activeItem}
          number={rf.items.findIndex((it) => it.id === activeItem.id) + 1}
          caseId={studentCase.id}
          unitLabel={curUnit ? `${curUnit.gradeLabel} ${curUnit.name}` : ''}
          original={resolveCoreProblem(studentCase, 'reflect')}
          onReplace={(revision) => replaceWithRevision(activeItem.id, revision)}
          onEditByHand={() => setCardMode('author')}
          onPersonalKeyRequired={onPersonalKeyRequired}
        />
      )}
    </div>
  );
}
