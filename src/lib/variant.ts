import type { KeyboardEvent } from 'react';
import type {
  ReconstructedItem,
  VariantAttemptState,
  VariantDifficulty,
  VariantResponseKind,
} from '../types/domain.ts';
import { parseRationalAnswer } from './math.ts';

export const DIFF_META: Record<
  VariantDifficulty,
  { label: string; short: string; receiptLabel: string; desc: string }
> = {
  same: {
    label: '같은 난이도',
    short: '같은 난이도',
    receiptLabel: '동형 문제',
    desc: '숫자와 조건만 바꾼 기본 동형문제',
  },
  similar: {
    label: '유사 변형',
    short: '유사 변형',
    receiptLabel: '유사 변형 문제',
    desc: '핵심 개념은 유지하고 조건 표현을 변형',
  },
  harder: {
    label: '조금 어렵게',
    short: '조금 어렵게',
    receiptLabel: '심화 응용 문제',
    desc: '같은 개념에 한 단계 응용을 더한 문제',
  },
};

export const DIFF_OPTIONS: ReadonlyArray<{ value: VariantDifficulty; label: string }> = [
  { value: 'same', label: DIFF_META.same.label },
  { value: 'similar', label: DIFF_META.similar.label },
  { value: 'harder', label: DIFF_META.harder.label },
];

export const RESPONSE_KIND_LABELS: Record<VariantResponseKind | 'auto', string> = {
  auto: '자동 선택',
  'multiple-choice': '객관식',
  'math-input': '수식 입력',
  'text-input': '단답형',
  essay: '서술형',
};

export const RESPONSE_KIND_OPTIONS: ReadonlyArray<{ value: VariantResponseKind; label: string }> = [
  { value: 'multiple-choice', label: RESPONSE_KIND_LABELS['multiple-choice'] },
  { value: 'math-input', label: RESPONSE_KIND_LABELS['math-input'] },
  { value: 'text-input', label: RESPONSE_KIND_LABELS['text-input'] },
  { value: 'essay', label: RESPONSE_KIND_LABELS.essay },
];

export function emptyAttempt(): VariantAttemptState {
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

/**
 * Normalizes a student or canonical answer string for equality checks.
 * Unwraps `\text{...}`, `\mathrm{...}`, and `\operatorname{...}` instead of deleting their contents,
 * so `12\text{cm}` matches `12cm` and `\text{예}` does NOT match `\text{아니오}`.
 */
export function normalizeAnswerText(raw: string): string {
  return String(raw ?? '')
    .replace(/\$/g, '')
    .replace(/\\(?:text|mathrm|operatorname)\{([^}]*)\}/g, '$1')
    .replace(/[−–]/g, '-')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * Determines whether a given choice ID represents the correct option for a multiple-choice item.
 * Guards against blank canonical/choice texts matching each other when choiceId is unset.
 */
export function isCorrectChoice(item: ReconstructedItem, choiceId: string): boolean {
  const id = (choiceId || '').trim();
  if (!id) return false;
  const expectedChoiceId = (item.answer.choiceId || '').trim();
  if (expectedChoiceId) return id === expectedChoiceId;
  const chosen = (item.choices || []).find((c) => c.id === id);
  if (!chosen) return false;
  const chosenNorm = normalizeAnswerText(chosen.text);
  const canonNorm = normalizeAnswerText(item.answer.canonical);
  if (!chosenNorm || !canonNorm) return false;
  return chosenNorm === canonNorm;
}

/**
 * Auto-grades a student attempt against a reconstructed item.
 * Returns `null` when essay-type or when no answer has been entered/selected.
 */
export function gradeAttempt(item: ReconstructedItem, attempt: VariantAttemptState): boolean | null {
  if (item.responseKind === 'essay') return null;
  if (item.responseKind === 'multiple-choice') {
    const selected = (attempt.selectedId || '').trim();
    if (!selected) return null;
    return isCorrectChoice(item, selected);
  }

  const submitted = (attempt.value || '').trim();
  if (!submitted) return null;

  const candidates = [item.answer.canonical, ...(item.answer.acceptable || [])].filter((s) => s.trim());
  if (candidates.length === 0) return null;
  const subNorm = normalizeAnswerText(submitted);
  if (subNorm) {
    for (const cand of candidates) {
      const candNorm = normalizeAnswerText(cand);
      if (candNorm && candNorm === subNorm) return true;
    }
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

export function verdictPill(attempt?: VariantAttemptState): '' | '○' | '×' {
  if (!attempt) return '';
  if (attempt.correct === true || attempt.selfVerdict === 'correct') return '○';
  if (attempt.correct === false || attempt.selfVerdict === 'wrong') return '×';
  return '';
}

/**
 * Korean/CJK IME-safe Enter key check: ignores Enter pressed to confirm IME composition.
 */
export function isCommitEnter(e: KeyboardEvent): boolean {
  if (e.key !== 'Enter') return false;
  const native = e.nativeEvent as globalThis.KeyboardEvent & { keyCode?: number };
  if (native.isComposing || native.keyCode === 229) return false;
  return true;
}
