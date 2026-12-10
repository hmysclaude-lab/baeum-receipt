import type { ReconstructedItem, VariantAttemptState } from '../types/domain.ts';
import { parseRationalAnswer } from './rationalVerify.ts';

/**
 * Answer grading without DOM/React dependencies, shared by the browser (variant attempts) and the Worker
 * (live receipt submissions, worker/live/receiptRoom.ts). Re-exported from ./variant.ts.
 */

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
