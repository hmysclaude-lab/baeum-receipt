import type { VariantStroke } from '../../types/domain.ts';

/**
 * Per-user operation history for live co-writing mode.
 * Unlike whole-array snapshots, undoing or redoing one of my ops mutates only the
 * strokes touched by that op inside the CURRENT strokes array, so strokes drawn by
 * the other participant in the meantime are never overwritten or deleted.
 */
export type LiveHistoryOp =
  | { kind: 'add'; strokes: VariantStroke[] }
  | { kind: 'erase'; strokes: VariantStroke[] }
  | { kind: 'update'; before: VariantStroke[]; after: VariantStroke[] };

function cloneStroke(s: VariantStroke): VariantStroke {
  return {
    ...s,
    points: s.points.map((p) => ({ x: p.x, y: p.y })),
  };
}

export function cloneHistoryOp(op: LiveHistoryOp): LiveHistoryOp {
  if (op.kind === 'add') return { kind: 'add', strokes: op.strokes.map(cloneStroke) };
  if (op.kind === 'erase') return { kind: 'erase', strokes: op.strokes.map(cloneStroke) };
  return {
    kind: 'update',
    before: op.before.map(cloneStroke),
    after: op.after.map(cloneStroke),
  };
}

/** Apply the inverse (undo) of one of my own live ops onto the current strokes array. */
export function undoLiveHistoryOp(
  current: readonly VariantStroke[],
  op: LiveHistoryOp,
  isEditable: (stroke: VariantStroke) => boolean,
): VariantStroke[] {
  if (op.kind === 'add') {
    const ids = new Set(op.strokes.map((s) => s.id));
    return current.filter((s) => !(ids.has(s.id) && isEditable(s)));
  }
  if (op.kind === 'erase') {
    const present = new Set(current.map((s) => s.id));
    const restore = op.strokes.filter((s) => !present.has(s.id)).map(cloneStroke);
    return restore.length ? [...current, ...restore] : [...current];
  }
  const byId = new Map(op.before.map((s) => [s.id, s] as const));
  return current.map((s) => {
    const prev = byId.get(s.id);
    return prev && isEditable(s) ? cloneStroke(prev) : s;
  });
}

/** Re-apply (redo) one of my own live ops onto the current strokes array. */
export function redoLiveHistoryOp(
  current: readonly VariantStroke[],
  op: LiveHistoryOp,
  isEditable: (stroke: VariantStroke) => boolean,
): VariantStroke[] {
  if (op.kind === 'add') {
    const present = new Set(current.map((s) => s.id));
    const add = op.strokes.filter((s) => !present.has(s.id)).map(cloneStroke);
    return add.length ? [...current, ...add] : [...current];
  }
  if (op.kind === 'erase') {
    const ids = new Set(op.strokes.map((s) => s.id));
    return current.filter((s) => !(ids.has(s.id) && isEditable(s)));
  }
  const byId = new Map(op.after.map((s) => [s.id, s] as const));
  return current.map((s) => {
    const next = byId.get(s.id);
    return next && isEditable(s) ? cloneStroke(next) : s;
  });
}

/**
 * A stroke with more points than the room takes (the pen stayed down for a long time), as several that look like one:
 * each starts at the point where the one before ended, and they share its writing time.
 */
export function splitLongStroke(stroke: VariantStroke, maxPoints: number, newId: () => string): VariantStroke[] {
  const total = stroke.points.length;
  if (total <= maxPoints) return [stroke];
  const t0 = stroke.t0 ?? 0;
  const span = (stroke.t1 ?? t0) - t0;
  const pieces: VariantStroke[] = [];
  for (let from = 0; from < total - 1; from += maxPoints - 1) {
    const to = Math.min(total, from + maxPoints);
    pieces.push({
      ...stroke,
      id: pieces.length ? newId() : stroke.id,
      points: stroke.points.slice(from, to),
      t0: Math.round(t0 + (span * from) / (total - 1)),
      t1: Math.round(t0 + (span * (to - 1)) / (total - 1)),
    });
  }
  return pieces;
}
