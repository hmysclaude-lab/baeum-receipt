import type { ExamPoints, VariantDifficulty } from '../types/domain.ts';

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
