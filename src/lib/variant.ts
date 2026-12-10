import type { KeyboardEvent } from 'react';
import type {
  ExamPoints,
  ReceiptSnapshot,
  ReconstructedItem,
  VariantAttemptState,
  VariantDifficulty,
  VariantResponseKind,
} from '../types/domain.ts';

export const DIFF_META: Record<
  VariantDifficulty,
  { label: string; short: string; receiptLabel: string; desc: string }
> = {
  numbers: {
    label: '숫자만 바꾸기',
    short: '숫자만',
    receiptLabel: '숫자 바꾼 문제',
    desc: '문장과 상황은 그대로, 숫자와 그에 맞는 그림만 바꾼 문제',
  },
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
  { value: 'numbers', label: DIFF_META.numbers.label },
  { value: 'same', label: DIFF_META.same.label },
  { value: 'similar', label: DIFF_META.similar.label },
  { value: 'harder', label: DIFF_META.harder.label },
];

/** 수능 style: five-choice items and short answers. Essays only when the teacher picks them. */
export const RESPONSE_KIND_LABELS: Record<VariantResponseKind | 'auto', string> = {
  auto: '자동(5지선다·단답형)',
  'multiple-choice': '5지선다',
  'math-input': '단답형(수·식)',
  'text-input': '단답형(낱말)',
  essay: '서술형',
};

export const RESPONSE_KIND_OPTIONS: ReadonlyArray<{ value: VariantResponseKind; label: string }> = [
  { value: 'multiple-choice', label: RESPONSE_KIND_LABELS['multiple-choice'] },
  { value: 'math-input', label: RESPONSE_KIND_LABELS['math-input'] },
  { value: 'text-input', label: RESPONSE_KIND_LABELS['text-input'] },
  { value: 'essay', label: RESPONSE_KIND_LABELS.essay },
];

// ----- 배점 ([3점]) -----
// Off by default: an item shows [3점] only when it has `points` of its own, and nothing fills one in when the
// item is shown. 「배점 넣기」 (`ReflectState.includePoints`) makes the items made from then on start with one, and
// the item editor's 배점 choice adds or removes it on one item.

/** The 배점 a new item starts with when 「배점 넣기」 is on: [4점] for the harder kind, [3점] otherwise. */
export function defaultPoints(difficulty: VariantDifficulty): ExamPoints {
  return difficulty === 'harder' ? 4 : 3;
}

/**
 * 2, 3 or 4: as a number, or as that one digit in a string ("3", a select's value) with or without 점 ("3점").
 * Anything else is not a 배점. The Worker reads a model's `points` by the same rule (worker/routes/ai.ts).
 */
export function parseExamPoints(raw: unknown): ExamPoints | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*[234]\s*점?\s*$/.test(raw) ? parseInt(raw, 10) : NaN;
  return n === 2 || n === 3 || n === 4 ? n : undefined;
}

/**
 * The 배점 of an item that is being made now, by AI or by hand. None unless 「배점 넣기」 is on. When it is on:
 * what was written for the item (the model's `points`) if that is a 배점, otherwise the default for its kind.
 */
export function pointsForNewItem(
  includePoints: boolean | undefined,
  difficulty: VariantDifficulty,
  written?: unknown,
): ExamPoints | undefined {
  if (includePoints !== true) return undefined;
  const own = parseExamPoints(written);
  return own === undefined ? defaultPoints(difficulty) : own;
}

/** The item editor's 배점 choices: 「없음」 first, then the three values. */
export const POINTS_OPTIONS: ReadonlyArray<{ value: '' | '2' | '3' | '4'; label: string }> = [
  { value: '', label: '없음' },
  { value: '2', label: '2점' },
  { value: '3', label: '3점' },
  { value: '4', label: '4점' },
];

/** Which of `POINTS_OPTIONS` an item is on: its own 배점, or 「없음」. Never a default. */
export function pointsOptionValue(points: unknown): '' | '2' | '3' | '4' {
  const own = parseExamPoints(points);
  return own ? (String(own) as '2' | '3' | '4') : '';
}

/**
 * The variant as it goes on a receipt: what the student may see (no answer, explanation or solution steps).
 * 배점 only when the item has one of its own; a receipt never gets a default.
 */
export function receiptItemFromVariant(item: ReconstructedItem): NonNullable<ReceiptSnapshot['reconstructedItem']> {
  const points = parseExamPoints(item.points);
  return {
    title: item.title,
    difficultyLabel: DIFF_META[item.difficulty]?.receiptLabel || '동형 문제',
    originalProblem: item.originalProblem,
    prompt: item.prompt,
    choices:
      item.responseKind === 'multiple-choice'
        ? item.choices?.map(({ id, text }) => ({ id, text }))
        : undefined,
    hint: item.hint,
    figure: item.figure,
    ...(item.figure && item.figurePresentation !== undefined ? { figurePresentation: item.figurePresentation } : {}),
    figureText: item.figureText,
    ...(item.box && item.box.items.length ? { box: item.box } : {}),
    ...(points ? { points } : {}),
  };
}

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
