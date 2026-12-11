import type { ReconstructedItem, ReflectState } from '../types/domain.ts';
import { emptyAttempt } from './variant.ts';

const json = (value: unknown) => JSON.stringify(value ?? null);

/**
 * The revision as it goes in the item's place: the same id, kind (difficulty), 배점, original problem and creation
 * time as the item (the item editor never changes `createdAt` either), a fresh practice record (the old answer and
 * ink belong to the old item), label positions only for the very same figure, and no 「예시」 or 「본문 수정됨」 marks
 * (a revision made by AI is checked like a new item; a revised sample is the teacher's own).
 */
export function revisedItemFor(current: ReconstructedItem, revision: ReconstructedItem): ReconstructedItem {
  const {
    __sample: _sample,
    needsRecheck: _recheck,
    attempt: _attempt,
    points: _points,
    figurePresentation: _labels,
    createdAt: revisionCreatedAt,
    ...content
  } = revision;
  const sameFigure = Boolean(revision.figure) && json(revision.figure) === json(current.figure);
  const createdAt = current.createdAt ?? revisionCreatedAt;
  return {
    ...content,
    id: current.id,
    difficulty: current.difficulty,
    originalProblem: current.originalProblem,
    ...(current.points !== undefined ? { points: current.points } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(sameFigure && current.figurePresentation !== undefined ? { figurePresentation: current.figurePresentation } : {}),
    attempt: emptyAttempt(),
  };
}

/**
 * 「바꾸기」 on the case: the item with `itemId` becomes the revision, in the same place of the list, and stays
 * selected if it was. An item that is no longer there (deleted meanwhile) changes nothing: the same state comes back.
 */
export function applyItemRevision(reflect: ReflectState, itemId: string, revision: ReconstructedItem): ReflectState {
  const index = reflect.items.findIndex((it) => it.id === itemId);
  if (index < 0) return reflect;
  const items = reflect.items.slice();
  items[index] = revisedItemFor(reflect.items[index], revision);
  return { ...reflect, items };
}
