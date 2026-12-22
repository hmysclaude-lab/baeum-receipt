import type { ReconstructedItem, VariantStroke } from '../../types/domain.ts';
import { gradeAttempt } from '../answerGrading.ts';
import {
  LIVE_MAX_PAGES,
  LIVE_MAX_POINTS_PER_ITEM,
  LIVE_MAX_STROKES_PER_ITEM,
  LIVE_PAGE_H,
  type LiveItemKey,
  type LiveItemResult,
  type LiveItemState,
  type LiveOp,
  type LiveRole,
  type LiveRoomState,
  type LiveStroke,
  type ReceiptAnswerKey,
  type StudentAnswer,
} from './protocol.ts';

/**
 * Pure room rules shared by the Durable Object (authoritative) and the browser (optimistic apply).
 * Permission model (decided 2026-12-10): the teacher may erase/move/restyle every stroke; a student only their own.
 */

export function canModify(role: LiveRole, stroke: Pick<LiveStroke, 'author'>): boolean {
  return role === 'teacher' || stroke.author === 'student';
}

export type ApplyResult = { ok: true; state: LiveItemState; op: LiveOp } | { ok: false; reason: string };

const MAX_PEN_DURATION_MS = 10 * 60_000;

function pointCount(strokes: readonly VariantStroke[]): number {
  let n = 0;
  for (const s of strokes) n += s.points.length;
  return n;
}

function pagesNeeded(strokes: VariantStroke[]): number {
  let maxY = 0;
  for (const s of strokes) for (const p of s.points) if (p.y > maxY) maxY = p.y;
  return Math.min(LIVE_MAX_PAGES, Math.max(1, Math.ceil(maxY / LIVE_PAGE_H)));
}

/**
 * Applies one op as `role` at server time `now`. Returns the new item state and the op as stored
 * (author and timestamps stamped). Never mutates `item`. `owner`: whose a new stroke is when it is not `role`'s, as the
 * room knows it (a student's stroke the teacher erased and put back); never what a client claims.
 */
export function applyLiveOp(item: LiveItemState, op: LiveOp, role: LiveRole, now: number, owner: LiveRole = role): ApplyResult {
  const touch = (s: LiveItemState): LiveItemState => (role === 'student' ? { ...s, lastStudentAt: now } : s);

  switch (op.kind) {
    case 'add': {
      const existing = item.strokes.find((s) => s.id === op.stroke.id);
      if (existing && !canModify(role, existing)) return { ok: false, reason: 'forbidden' };
      if (!existing && item.strokes.length >= LIVE_MAX_STROKES_PER_ITEM) return { ok: false, reason: 'limit' };
      const duration = Math.max(0, Math.min(MAX_PEN_DURATION_MS, op.stroke.t1 - op.stroke.t0));
      const stroke: LiveStroke = { ...op.stroke, author: existing ? existing.author : owner, t0: now - duration, t1: now };
      const strokes = existing
        ? item.strokes.map((s) => (s.id === stroke.id ? stroke : s))
        : [...item.strokes, stroke];
      if (pointCount(strokes) > LIVE_MAX_POINTS_PER_ITEM) return { ok: false, reason: 'limit' };
      const pages = Math.max(item.pages, pagesNeeded([stroke]));
      return { ok: true, state: touch({ ...item, strokes, pages }), op: { ...op, stroke } };
    }
    case 'erase': {
      const ids = new Set(op.ids);
      const targets = item.strokes.filter((s) => ids.has(s.id));
      if (targets.some((s) => !canModify(role, s))) return { ok: false, reason: 'forbidden' };
      const present = targets.map((s) => s.id);
      const strokes = item.strokes.filter((s) => !ids.has(s.id));
      return { ok: true, state: touch({ ...item, strokes }), op: { ...op, ids: present } };
    }
    case 'update': {
      const byId = new Map(item.strokes.map((s) => [s.id, s] as const));
      const applied: LiveStroke[] = [];
      for (const next of op.strokes) {
        const cur = byId.get(next.id);
        if (!cur) continue; // erased concurrently: nothing to move
        if (!canModify(role, cur)) return { ok: false, reason: 'forbidden' };
        applied.push({ ...next, author: cur.author, t0: cur.t0, t1: cur.t1 });
      }
      const patch = new Map(applied.map((s) => [s.id, s] as const));
      const strokes = item.strokes.map((s) => patch.get(s.id) ?? s);
      if (pointCount(strokes) > LIVE_MAX_POINTS_PER_ITEM) return { ok: false, reason: 'limit' };
      const pages = Math.max(item.pages, pagesNeeded(applied));
      return { ok: true, state: touch({ ...item, strokes, pages }), op: { ...op, strokes: applied } };
    }
    case 'page': {
      // Paper only grows, so a page can never hide the other person's ink.
      const pages = Math.max(item.pages, Math.min(LIVE_MAX_PAGES, op.pages));
      return { ok: true, state: { ...item, pages }, op: { ...op, pages } };
    }
    default:
      return { ok: false, reason: 'unknown_op' };
  }
}

/* ------------------------------------------------------------------ grading */

export function gradeStudentAnswer(
  key: ReceiptAnswerKey | null,
  itemKey: LiveItemKey,
  answer: StudentAnswer | null,
): LiveItemResult {
  const k = itemKey === 'reconstructed' ? key?.reconstructed : undefined;
  if (!k) return { correct: null };
  const pseudo = {
    responseKind: k.responseKind,
    choices: k.choices,
    answer: { choiceId: k.choiceId, canonical: k.canonical, acceptable: k.acceptable },
  } as unknown as ReconstructedItem;
  const attempt = {
    value: answer?.text || '',
    selectedId: answer?.choiceId || '',
    checked: true,
    correct: null,
    strokes: [],
  };
  const correct = gradeAttempt(pseudo, attempt);
  const choiceText = k.choiceId ? k.choices?.find((c) => c.id === k.choiceId)?.text : undefined;
  const expected = k.responseKind === 'essay' ? undefined : choiceText || k.canonical || undefined;
  return { correct, ...(expected ? { expected } : {}) };
}

/* ------------------------------------------------------------------ role views */

/** What a role may see of one item: students never see grading unless answers are revealed. */
export function itemViewForRole(item: LiveItemState, role: LiveRole, revealAnswers: boolean): LiveItemState {
  if (role === 'teacher' || revealAnswers) return item;
  return { ...item, result: null, teacherVerdict: null };
}

export function roomViewForRole(state: LiveRoomState, role: LiveRole): LiveRoomState {
  const items: LiveRoomState['items'] = {};
  for (const [k, v] of Object.entries(state.items) as Array<[LiveItemKey, LiveItemState]>) {
    items[k] = itemViewForRole(v, role, state.revealAnswers);
  }
  // The printed item is the same for both roles: it never holds an answer, a hint or an explanation.
  return {
    items,
    revealAnswers: state.revealAnswers,
    ...(state.sheets ? { sheets: state.sheets } : {}),
    ...(state.sheetOpen ? { sheetOpen: state.sheetOpen } : {}),
  };
}

/* ------------------------------------------------------------------ pad diff */

export interface StrokeDiff {
  added: VariantStroke[];
  erased: string[];
  updated: VariantStroke[];
}

function geometryKey(s: VariantStroke): string {
  return JSON.stringify([s.tool, s.color, s.width, s.text ?? null, s.fontSize ?? null, s.points]);
}

/**
 * Turns the pad's `onChange(next)` array into ops against what the pad was last given (`prev`).
 * Ordering inside the array is ignored; only presence and geometry/style count.
 */
export function diffStrokes(prev: readonly VariantStroke[], next: readonly VariantStroke[]): StrokeDiff {
  const before = new Map(prev.map((s) => [s.id, s] as const));
  const after = new Map(next.map((s) => [s.id, s] as const));
  const added: VariantStroke[] = [];
  const updated: VariantStroke[] = [];
  const erased: string[] = [];
  for (const [id, s] of after) {
    const old = before.get(id);
    if (!old) added.push(s);
    else if (geometryKey(old) !== geometryKey(s)) updated.push(s);
  }
  for (const id of before.keys()) if (!after.has(id)) erased.push(id);
  return { added, erased, updated };
}
