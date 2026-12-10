import type { ReceiptSnapshot, ReconstructedItem } from '../../types/domain.ts';
import type { LiveItemKey, ReceiptAnswerKey } from './protocol.ts';

/**
 * Teacher-side helpers for issuing a receipt with live solution pads.
 * The answer key travels only teacher → server (stored in receipts.answer_key) and is never in the student snapshot.
 */
export function buildReceiptAnswerKey(item: ReconstructedItem | null | undefined): ReceiptAnswerKey | null {
  if (!item?.answer) return null;
  return {
    reconstructed: {
      responseKind: item.responseKind,
      ...(item.answer.choiceId ? { choiceId: item.answer.choiceId } : {}),
      canonical: String(item.answer.canonical || ''),
      ...(item.answer.acceptable?.length ? { acceptable: item.answer.acceptable.map(String) } : {}),
      ...(item.choices?.length ? { choices: item.choices.map((c) => ({ id: c.id, text: c.text })) } : {}),
    },
  };
}

/** Which solution pads a receipt gets: one per problem the student actually solves. */
export function liveItemsForSnapshot(
  snapshot: Pick<ReceiptSnapshot, 'problemText' | 'reconstructedItem'> | { problemText?: unknown; reconstructedItem?: unknown },
): LiveItemKey[] {
  const items: LiveItemKey[] = [];
  const problem = snapshot.problemText;
  const prompt = (snapshot.reconstructedItem as { prompt?: unknown } | null | undefined)?.prompt;
  if (typeof problem === 'string' && problem.trim()) items.push('problem');
  if (typeof prompt === 'string' && prompt.trim()) items.push('reconstructed');
  return items;
}
