import type { KeyboardEvent } from 'react';
import type {
  ReconstructedItem,
  VariantAttemptState,
  VariantDifficulty,
  VariantResponseKind,
} from '../types/domain.ts';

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

export { gradeAttempt, isCorrectChoice, normalizeAnswerText } from './answerGrading.ts';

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
