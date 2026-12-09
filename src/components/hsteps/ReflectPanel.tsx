import { useRef, useState } from 'react';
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
  XCircle,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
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
import { callReconstructAi, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { createDelayedFollowup } from '../../lib/reviewQueue.ts';
import { SAMPLE_CASE_DATA } from '../../lib/offlineHsteps.ts';
import { parseRationalAnswer } from '../../lib/math.ts';
import { LineageMap } from '../LineageMap.tsx';
import { MathText } from '../MathText.tsx';
import { FigureView } from '../../lib/figure/FigureView.tsx';
import { EditableMathField } from '../EditableMathField.tsx';
import { VariantScratchpadCanvas } from './VariantScratchpadCanvas.tsx';
import { VariantAuthorEditor } from './VariantAuthorEditor.tsx';
import type { CroppedImageResult } from '../ImageCropModal.tsx';

const DIFF_META: Record<VariantDifficulty, { label: string; short: string; desc: string }> = {
  same: { label: '같은 난이도', short: '같은 난이도', desc: '숫자와 조건만 바꾼 기본 동형문제' },
  similar: { label: '유사 변형', short: '유사 변형', desc: '핵심 개념은 유지하고 조건 표현을 변형' },
  harder: { label: '조금 어렵게', short: '조금 어렵게', desc: '같은 개념에 한 단계 응용을 더한 문제' },
};

const RESPONSE_KIND_LABELS: Record<VariantResponseKind | 'auto', string> = {
  auto: '자동 선택',
  'multiple-choice': '객관식',
  'math-input': '수식 입력',
  'text-input': '단답형',
  essay: '서술형',
};

type BatchSlotState = 'waiting' | 'working' | 'done' | 'failed' | 'skipped';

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
  skipped: '건너뜀',
};

function emptyAttempt(): VariantAttemptState {
  return {
    value: '',
    selectedId: '',
    checked: false,
    correct: null,
    selfVerdict: null,
    checkedAt: null,
    strokes: [],
  };
}

function normalizeAnswerText(raw: string): string {
  return raw
    .replace(/\$/g, '')
    .replace(/\\text\{[^}]*\}/g, '')
    .replace(/\s+/g, '')
    .replace(/−/g, '-')
    .toLowerCase();
}

function gradeAttempt(item: ReconstructedItem, attempt: VariantAttemptState): boolean | null {
  if (item.responseKind === 'essay') return null;
  if (item.responseKind === 'multiple-choice') {
    const selected = (attempt.selectedId || '').trim();
    if (!selected) return null;
    const expectedChoiceId = (item.answer.choiceId || '').trim();
    if (expectedChoiceId) return selected === expectedChoiceId;
    const chosen = (item.choices || []).find((c) => c.id === selected);
    if (!chosen) return false;
    return normalizeAnswerText(chosen.text) === normalizeAnswerText(item.answer.canonical);
  }

  const submitted = (attempt.value || '').trim();
  if (!submitted) return null;

  const candidates = [item.answer.canonical, ...(item.answer.acceptable || [])].filter((s) => s.trim());
  const subNorm = normalizeAnswerText(submitted);
  for (const cand of candidates) {
    if (normalizeAnswerText(cand) === subNorm) return true;
  }

  const subRat = parseRationalAnswer(submitted);
  if (subRat) {
    for (const cand of candidates) {
      const candRat = parseRationalAnswer(cand);
      if (candRat && candRat.value[0] === subRat.value[0] && candRat.value[1] === subRat.value[1]) {
        return true;
      }
    }
  }
  return false;
}

function verdictPill(attempt?: VariantAttemptState): '' | '○' | '×' {
  if (!attempt) return '';
  if (attempt.correct === true || attempt.selfVerdict === 'correct') return '○';
  if (attempt.correct === false || attempt.selfVerdict === 'wrong') return '×';
  return '';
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
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase) => void;
  onOpenUnitPicker: () => void;
  onIssueReceipt: (item: ReconstructedItem) => void;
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
  const batchAbortRef = useRef(false);

  const unitMap = new Map(core.units.map((u) => [u.id, u]));
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const rf = studentCase.reflect;
  const responseKindPref: VariantResponseKind | 'auto' = rf.responseKind || 'auto';

  const activeItem: ReconstructedItem | null =
    rf.items.find((x) => x.id === rf.selectedItemId) || rf.items[0] || null;

  const pullOriginal = () => {
    const p = studentCase.express.problem.trim() || studentCase.scan.problem.trim();
    if (!p) {
      onToast('E 또는 S 단계에 적힌 문제가 없습니다.');
      return;
    }
    onUpdateCase((prev) => ({
      ...prev,
      reflect: { ...prev.reflect, originalProblem: p },
    }));
    onToast('이전 단계의 처음 문제를 가져왔습니다.');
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

  const updateAttempt = (item: ReconstructedItem, patch: Partial<VariantAttemptState>) => {
    const next: VariantAttemptState = {
      ...(item.attempt || emptyAttempt()),
      ...patch,
    };
    updateItem(item.id, { attempt: next });
  };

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
    const orig = rf.originalProblem.trim() || studentCase.express.problem.trim() || studentCase.scan.problem.trim();
    const chosenKind: VariantResponseKind = responseKindPref === 'auto' ? 'math-input' : responseKindPref;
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
            ]
          : [],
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
    const orig = rf.originalProblem.trim() || studentCase.express.problem.trim() || studentCase.scan.problem.trim();
    if (!orig && !fallbackPhoto) {
      onToast('처음 문제를 적거나 E·S 단계에 문제·풀이 사진을 넣어 주세요.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const existingSummaries = rf.items.map((it) => `${it.title}: ${it.prompt.slice(0, 90)}`);
      const { original, items, meta } = await callReconstructAi({
        caseId: studentCase.id,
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
        image: !orig && fallbackPhoto ? { base64: fallbackPhoto.base64, mimeType: fallbackPhoto.mimeType } : null,
      });
      const initialized = items.map((it) => ({ ...it, attempt: emptyAttempt() }));
      onUpdateCase((prev) => {
        const merged = [...initialized, ...prev.reflect.items].slice(0, 20);
        return {
          ...prev,
          reflect: {
            ...prev.reflect,
            originalProblem: orig || original,
            items: merged,
            selectedItemId: initialized[0]?.id || merged[0]?.id || null,
          },
        };
      });
      setCardMode('solve');
      setHintOpen(false);
      setSolutionOpen(false);
      onToast(`동형문항 ${initialized.length}개 생성 완료 (Tier ${meta.tier} · ${meta.model})`);
    } catch (err) {
      if (err instanceof PersonalKeyRequiredClientError) {
        onPersonalKeyRequired(err.tiersAttempted, err.message);
      } else {
        setError(err instanceof Error ? err.message : '문항 재구성 중 오류가 발생했습니다.');
      }
    } finally {
      setLoading(false);
    }
  };

  // Atimath VariantBatchPanel pattern: sequential 3-tier batch (same -> similar -> harder) with Stop & Resume
  const executeBatchSlots = async (initialSlots: BatchSlot[]) => {
    if (!curUnit) {
      onToast('먼저 단원을 선택해 주세요.');
      onOpenUnitPicker();
      return;
    }
    const orig = rf.originalProblem.trim() || studentCase.express.problem.trim() || studentCase.scan.problem.trim();
    if (!orig && !fallbackPhoto) {
      onToast('처음 문제를 적거나 E·S 단계에 문제·풀이 사진을 넣어 주세요.');
      return;
    }

    batchAbortRef.current = false;
    setBatchRunning(true);
    setBatchInterrupted(false);
    setBatchStopReason(null);
    setBatchExpanded(true);

    let slots = [...initialSlots];
    const runningSummaries = rf.items.map((it) => `${it.title}: ${it.prompt.slice(0, 90)}`);

    for (let i = 0; i < slots.length; i += 1) {
      if (slots[i].state === 'done') continue;
      if (batchAbortRef.current) {
        setBatchInterrupted(true);
        setBatchStopReason('사용자 요청으로 배치 생성을 잠시 멈췄습니다.');
        break;
      }

      slots = slots.map((s, idx) => (idx === i ? { ...s, state: 'working', message: undefined } : s));
      setBatchSlots(slots);

      try {
        const { original, items } = await callReconstructAi({
          caseId: studentCase.id,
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
          image: !orig && fallbackPhoto ? { base64: fallbackPhoto.base64, mimeType: fallbackPhoto.mimeType } : null,
        });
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
                items: merged,
                selectedItemId: prev.reflect.selectedItemId || created.id,
              },
            };
          });
          slots = slots.map((s, idx) =>
            idx === i ? { ...s, state: 'done', title: created.title, createdItemId: created.id } : s,
          );
          setBatchSlots(slots);
        } else {
          slots = slots.map((s, idx) =>
            idx === i ? { ...s, state: 'failed', message: '생성 결과가 비어 있습니다.' } : s,
          );
          setBatchSlots(slots);
        }
      } catch (err) {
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

    setBatchRunning(false);
  };

  const startThreeTierBatch = () => {
    const initial: BatchSlot[] = (['same', 'similar', 'harder'] as VariantDifficulty[]).map((diff) => ({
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
    const alreadyExists = studentCase.followups.some(
      (f) => f.checkpoint === checkpoint && !f.completedAt && (f.itemId === item.id || f.promptText === item.prompt),
    );
    if (alreadyExists) {
      onToast(
        checkpoint === 'delayed_7d'
          ? '이 문항은 이미 1주 후 지연 재확인에 예약되어 있습니다.'
          : '이 문항은 이미 즉시 재확인에 예약되어 있습니다.',
      );
      return;
    }
    const fu = createDelayedFollowup(studentCase.id, checkpoint, item.prompt, days, { itemId: item.id });
    onUpdateCase((prev) => ({
      ...prev,
      followups: [fu, ...prev.followups],
    }));
    onToast(
      checkpoint === 'delayed_7d'
        ? '1주 후 지연 재확인 일정에 예약했습니다. 기록·검토큐에서 확인할 수 있습니다.'
        : '즉시 재확인 일정에 추가했습니다. 기록·검토큐에서 확인할 수 있습니다.',
    );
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
      if (item.needsRecheck) updateItem(item.id, { needsRecheck: false });
    }
    onIssueReceipt(item);
  };

  const handleCheckAnswer = (item: ReconstructedItem) => {
    const current = item.attempt || emptyAttempt();
    const verdict = gradeAttempt(item, current);
    if (verdict === null) {
      onToast(item.responseKind === 'multiple-choice' ? '보기를 하나 선택해 주세요.' : '답안을 입력해 주세요.');
      return;
    }
    updateAttempt(item, {
      checked: true,
      correct: verdict,
      checkedAt: new Date().toISOString(),
    });
    onToast(verdict ? '정답입니다.' : '다시 확인해 보세요. 힌트나 단계별 풀이를 열어 볼 수 있습니다.');
  };

  const batchDone = batchSlots.filter((s) => s.state === 'done').length;
  const batchFailed = batchSlots.filter((s) => s.state === 'failed').length;
  const batchRemaining = batchSlots.filter((s) => s.state === 'waiting' || s.state === 'failed').length;
  const batchProcessed = batchSlots.filter((s) => s.state === 'done' || s.state === 'failed' || s.state === 'skipped').length;

  const activeAttempt = activeItem?.attempt || emptyAttempt();

  return (
    <div>
      <div className="stage-banner">
        <div className="stage-banner-icon" aria-hidden="true">S</div>
        <div>
          <h2>메타인지 성찰과 Atimath 동형문항 저작</h2>
          <p>
            배움 계통도 지도로 선행·현재·후속을 잇고, Atimath 방식의 동형·유사·심화 문항 생성, 직접 편집,
            자동 채점, 펜·지우개 필기 연습장까지 한 화면에서 운영합니다.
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

      {/* 2. Atimath 동형문항 저작 및 배치 생성 */}
      <div className="card">
        <h3><span className="step-num">2</span>Atimath 동형문항 저작 · 재구성</h3>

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

        <div className="variant-toolbar-grid">
          <div>
            <div className="field-label">재구성 난이도</div>
            <SegmentedControl
              label="재구성 난이도 선택"
              size="lg"
              value={rf.difficulty}
              onChange={(val) =>
                onUpdateCase((prev) => ({
                  ...prev,
                  reflect: { ...prev.reflect, difficulty: val as VariantDifficulty },
                }))
              }
            >
              {(['same', 'similar', 'harder'] as VariantDifficulty[]).map((d) => (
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
        </div>

        <div className="row" style={{ marginTop: 14, gap: 8 }}>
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
            label={batchRunning ? '3단계 배치 생성 중' : '배치 미리 만들기 (3난이도)'}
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

        {/* Atimath VariantBatchPanel: 3난이도 순차 배치 진행 상태판 */}
        {batchSlots.length > 0 && (
          <section className="variant-batch-panel" aria-label="AI 동형문제 미리 만들기 진행 현황">
            <div className="variant-batch-head">
              <div>
                <strong>AI 동형문제 미리 만들기 (같은 난이도 · 유사 변형 · 조금 어렵게)</strong>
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
              description="AI 동형문항 만들기, 3난이도 배치 미리 만들기, 또는 새 문항 직접 저작으로 시작해 보세요."
              isCompact
              actions={<Button label="동형·SVG 예시 보기" variant="secondary" size="lg" onClick={loadSample} />}
            />
          ) : (
            <>
              <div className="variant-pill-strip" role="tablist" aria-label="생성된 동형문항 목록">
                {rf.items.map((item, idx) => {
                  const selected = activeItem?.id === item.id;
                  const pill = verdictPill(item.attempt);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={`variant-pill-btn ${selected ? 'active' : ''}`}
                      onClick={() => selectItem(item.id)}
                    >
                      <span className="variant-pill-idx">{idx + 1}</span>
                      <span>{DIFF_META[item.difficulty]?.short || item.difficulty}</span>
                      <span className="variant-pill-title">{item.title}</span>
                      {pill && (
                        <span
                          className={`variant-verdict-dot ${pill === '○' ? 'ok' : 'err'}`}
                          aria-label={pill === '○' ? '정답 확인됨' : '오답 재확인 필요'}
                        >
                          {pill}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {activeItem && (
                <article className="variant-card selected" style={{ marginTop: 12 }}>
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 14, gap: 10 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <Badge label={DIFF_META[activeItem.difficulty]?.label || activeItem.difficulty} variant="info" />
                      <span className="meta-tag muted">
                        {RESPONSE_KIND_LABELS[activeItem.responseKind] || activeItem.responseKind}
                      </span>
                      <strong style={{ fontSize: 16 }}>{activeItem.title}</strong>
                      {activeItem.__sample && <Badge label="예시" variant="warning" />}
                    </div>
                    <SegmentedControl
                      label="문항 보기 모드 전환"
                      size="md"
                      value={cardMode}
                      onChange={(val) => setCardMode(val === 'author' ? 'author' : 'solve')}
                    >
                      <SegmentedControlItem value="solve" label="문제 풀기 · 연습장" />
                      <SegmentedControlItem value="author" label="문항 편집 · 저작" />
                    </SegmentedControl>
                  </div>

                  {cardMode === 'author' ? (
                    <VariantAuthorEditor
                      item={activeItem}
                      onChange={(patch) => updateItem(activeItem.id, patch)}
                      onDone={() => setCardMode('solve')}
                      onDelete={() => deleteItem(activeItem.id)}
                    />
                  ) : (
                    <>
                      {/* 문제 본문 (렌더링된 수식만 깔끔하게 표시) */}
                      <div className="variant-prompt-box">
                        <MathText text={activeItem.prompt} />
                      </div>

                      {activeItem.figure && (
                        <FigureView
                          figure={activeItem.figure}
                          fallbackUrl=""
                          caption={activeItem.figure.caption || '자동 검증된 수학 도형/그래프 (ati-figure/1)'}
                        />
                      )}
                      {activeItem.figureGuardWarning && (
                        <div style={{ marginTop: 10 }}>
                          <Banner status="warning" title="도형 정답 노출 차단" description={activeItem.figureGuardWarning} />
                        </div>
                      )}
                      {!activeItem.figure && activeItem.figureText && (
                        <pre className="variant-figure-text">{activeItem.figureText}</pre>
                      )}

                      {/* Atimath 방식 즉석 풀이 및 자동 채점 / 자가 판정 */}
                      <div className="variant-solve-box">
                        {activeItem.responseKind === 'multiple-choice' && activeItem.choices && activeItem.choices.length > 0 ? (
                          <div className="variant-choices-grid" role="radiogroup" aria-label="객관식 보기">
                            {activeItem.choices.map((ch) => {
                              const picked = activeAttempt.selectedId === ch.id;
                              const isCorrectChoice =
                                activeAttempt.checked &&
                                (activeItem.answer.choiceId
                                  ? activeItem.answer.choiceId === ch.id
                                  : normalizeAnswerText(ch.text) === normalizeAnswerText(activeItem.answer.canonical));
                              const isWrongPicked = activeAttempt.checked && picked && !isCorrectChoice;
                              return (
                                <button
                                  key={ch.id}
                                  type="button"
                                  role="radio"
                                  aria-checked={picked}
                                  className={`variant-choice-btn ${picked ? 'picked' : ''} ${
                                    isCorrectChoice ? 'is-correct' : isWrongPicked ? 'is-wrong' : ''
                                  }`}
                                  onClick={() =>
                                    updateAttempt(activeItem, {
                                      selectedId: ch.id,
                                      checked: false,
                                      correct: null,
                                    })
                                  }
                                >
                                  <span className="variant-choice-num">{ch.id}</span>
                                  <span><MathText text={ch.text} /></span>
                                </button>
                              );
                            })}
                          </div>
                        ) : activeItem.responseKind === 'essay' ? (
                          <div>
                            <label htmlFor="variant-essay-input" className="field-label">서술형 답안 작성</label>
                            <textarea
                              id="variant-essay-input"
                              rows={3}
                              value={activeAttempt.value || ''}
                              onChange={(e) => updateAttempt(activeItem, { value: e.target.value })}
                              placeholder="풀이 과정과 결론을 작성한 뒤 해설과 비교해 자가 판정해 보세요."
                            />
                            <div className="row" style={{ gap: 8, marginTop: 10 }}>
                              <Button
                                label="맞았어요 (○)"
                                variant={activeAttempt.selfVerdict === 'correct' ? 'primary' : 'secondary'}
                                size="lg"
                                icon={<CheckCircle2 size={15} />}
                                onClick={() =>
                                  updateAttempt(activeItem, {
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
                                  updateAttempt(activeItem, {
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
                            <div className="row" style={{ gap: 8 }}>
                              <input
                                id="variant-short-answer"
                                type="text"
                                value={activeAttempt.value || ''}
                                onChange={(e) =>
                                  updateAttempt(activeItem, {
                                    value: e.target.value,
                                    checked: false,
                                    correct: null,
                                  })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') handleCheckAnswer(activeItem);
                                }}
                                placeholder="예: -3/2 또는 12"
                                style={{ flex: '1 1 200px' }}
                              />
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

                        <div className="row" style={{ gap: 8, marginTop: 10, justifyContent: 'space-between' }}>
                          <div className="row" style={{ gap: 8 }}>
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
                                updateAttempt(activeItem, {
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

                      {/* Atimath 펜·형광펜·지우개·도형 필기 연습장 캔버스 */}
                      {scratchpadOpen && (
                        <div className="variant-scratchpad-wrap">
                          <VariantScratchpadCanvas
                            strokes={activeAttempt.strokes || []}
                            onChange={(nextStrokes: VariantStroke[]) =>
                              updateAttempt(activeItem, { strokes: nextStrokes })
                            }
                          />
                        </div>
                      )}

                      {/* 힌트 · 정답 · 단계별 풀이 토글 (수식 완벽 렌더링) */}
                      <div className="row" style={{ gap: 8, marginTop: 14 }}>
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

                      <div className="row" style={{ marginTop: 16, justifyContent: 'space-between', gap: 8 }}>
                        <div className="row" style={{ gap: 8 }}>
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
    </div>
  );
}
