import type { VariantResponseKind, VariantStroke } from '../../types/domain.ts';
import type { SheetLayout, SheetNote, SheetRefusal } from '../sheet/types.ts';
import { sanitizeSheetLayoutForVersion } from '../sheet/v2.ts';

/**
 * Live solution protocol — shared by the Durable Object (worker/live/receiptRoom.ts), the browser client
 * (src/lib/live/liveClient.ts) and the UI hook (src/lib/live/useLiveSolution.ts).
 *
 * One receipt = one room. A room holds one pad per "solution item" of the receipt:
 *   - `problem`       the core problem text (snapshot.problemText)
 *   - `reconstructed` the R-stage variant problem (snapshot.reconstructedItem)
 * Coordinates are the pad's normalized space: x 0..1000, y 0..600 per page (pages stack downward).
 */

export const LIVE_ITEM_KEYS = ['problem', 'reconstructed'] as const;
export type LiveItemKey = (typeof LIVE_ITEM_KEYS)[number];
export type LiveRole = 'student' | 'teacher';

export const LIVE_PAGE_W = 1000;
export const LIVE_PAGE_H = 600;
export const LIVE_MAX_PAGES = 20;
export const LIVE_MAX_STROKES_PER_ITEM = 4_000;
export const LIVE_MAX_POINTS_PER_STROKE = 4_000;
/** Total points across one pad (keeps a room's storage well under the Durable Object value limits). */
export const LIVE_MAX_POINTS_PER_ITEM = 80_000;
export const LIVE_MAX_LOG_ENTRIES = 40_000;
export const LIVE_MAX_MESSAGE_BYTES = 256 * 1024;
/** How large a client makes one op: well under a message, and several fit into one HTTP batch. */
export const LIVE_OP_CHARS = 128 * 1024;
export const LIVE_MAX_TEXT_CHARS = 500;
export const LIVE_MAX_ANSWER_CHARS = 300;

/** A stroke as stored in a room: the pad stroke plus who drew it and when (server clock, ms epoch). */
export interface LiveStroke extends VariantStroke {
  author: LiveRole;
  /** Pen-down time. */
  t0: number;
  /** Pen-up time (t1 >= t0). Replay spreads the points linearly between t0 and t1. */
  t1: number;
}

export interface StudentAnswer {
  /** Multiple-choice answer (ReconstructedChoice.id). */
  choiceId?: string;
  /** Short answer / math input. */
  text?: string;
}

export interface LiveItemResult {
  /** null = cannot auto-grade (essay, core problem without a key) — the teacher judges. */
  correct: boolean | null;
  /** Correct answer for display, only ever sent to a student when answers are revealed. */
  expected?: string;
}

export interface LiveItemState {
  strokes: LiveStroke[];
  pages: number;
  answer: StudentAnswer | null;
  submittedAt: string | null;
  submitCount: number;
  /** Auto-grade of the last submission. Hidden from students unless `revealAnswers`. */
  result: LiveItemResult | null;
  /** Teacher's own ○/✕. Hidden from students unless `revealAnswers`. */
  teacherVerdict: 'correct' | 'wrong' | null;
  /** Last student activity (ms epoch), for "작성 중" in the teacher inbox. */
  lastStudentAt: number | null;
}

export interface LiveRoomState {
  items: Partial<Record<LiveItemKey, LiveItemState>>;
  revealAnswers: boolean;
  /**
   * The item printed on a slot's paper (src/lib/sheet), decided once per note by the room. A slot without one is
   * blank paper. Left out when no slot has one.
   */
  sheets?: Partial<Record<LiveItemKey, SheetNote>>;
  /**
   * Slots whose note may still take a sheet: a pad of this receipt whose note has no sheet, no stroke and an empty
   * replay log. Left out when there is none.
   */
  sheetOpen?: LiveItemKey[];
}

/** Edit operations. `author`/`t0`/`t1` on strokes are stamped by the server, never trusted from a client. */
export type LiveOp =
  | { kind: 'add'; item: LiveItemKey; stroke: LiveStroke }
  | { kind: 'erase'; item: LiveItemKey; ids: string[] }
  /** Replace existing strokes by id (move, restyle, text edit). Author and t0/t1 are kept from the stored stroke. */
  | { kind: 'update'; item: LiveItemKey; strokes: LiveStroke[] }
  | { kind: 'page'; item: LiveItemKey; pages: number };

/** Replay log entry (append-only, erased strokes stay in the history). */
export interface LiveLogEntry {
  ts: number;
  by: LiveRole;
  op: LiveOp;
}

export interface LiveCursor {
  item: LiveItemKey;
  x: number;
  y: number;
}

/* ------------------------------------------------------------------ client → server */

export type ClientMsg =
  /**
   * `sv`: the version of the sheet this client draws on; absent when it draws none. On a note with a sheet the room
   * refuses an op unless `sv` equals the sheet's version (a tab running old code would write on the item).
   */
  | { t: 'op'; cid: string; op: LiveOp; sv?: number }
  /** A sheet proposed for a note that never held ink: the numbers only, the room prints its own copy of the item. */
  | { t: 'sheet'; item: LiveItemKey; v: number; hash: string; layout: SheetLayout }
  | { t: 'cursor'; item: LiveItemKey; x: number; y: number }
  | { t: 'cursor-hide' }
  /**
   * Student only. With a `cid` the room answers `ack` once it is stored, or `reject`; a tab running old code sends
   * none and hears only the `item` update, as before.
   */
  | { t: 'answer'; item: LiveItemKey; answer: StudentAnswer; cid?: string }
  /**
   * Student only. Grades on the server and stamps submittedAt (re-submission allowed). `cid` as for `answer`; the
   * same one sent again (its `ack` was lost) is acknowledged without counting a second submission.
   */
  | { t: 'submit'; item: LiveItemKey; cid?: string }
  /** Teacher only. */
  | { t: 'verdict'; item: LiveItemKey; verdict: 'correct' | 'wrong' | null }
  /** Teacher only. */
  | { t: 'reveal'; value: boolean }
  | { t: 'ping' };

/* ------------------------------------------------------------------ server → client */

export interface LivePresence {
  teachers: number;
  students: number;
}

export type ServerMsg =
  /** `acks`: this room answers a numbered `answer` or `submit` with `ack` (left out by rooms running old code). */
  | { t: 'hello'; role: LiveRole; clientId: string; serverNow: number; state: LiveRoomState; presence: LivePresence; acks?: true }
  | { t: 'op'; ts: number; by: LiveRole; from: string; cid?: string; op: LiveOp }
  /** The server refused an op; the client must drop its optimistic change and adopt `item`. */
  | { t: 'reject'; cid: string; reason: string; item?: LiveItemKey; state?: LiveItemState }
  /** The room stored the `answer` or `submit` of this number. */
  | { t: 'ack'; cid: string; item: LiveItemKey }
  | { t: 'item'; item: LiveItemKey; state: LiveItemState }
  | { t: 'presence'; presence: LivePresence }
  | { t: 'cursor'; from: string; by: LiveRole; item: LiveItemKey; x: number; y: number }
  | { t: 'cursor-hide'; from: string }
  | { t: 'reveal'; value: boolean }
  /**
   * The note's sheet, decided once by the room: the answer to a proposal, and to every viewer when a note gets its
   * sheet. `sheet: null` with a `reason`: this proposal was refused; `closed` also goes to every viewer when an open
   * note takes its first ink without a sheet (it stays blank paper for ever).
   */
  | { t: 'sheet'; item: LiveItemKey; sheet: SheetNote | null; reason?: SheetRefusal }
  | { t: 'error'; reason: string }
  | { t: 'pong'; serverNow: number };

/* ------------------------------------------------------------------ answer key (server only) */

/** Stored in receipts.answer_key; never sent to a student except `expected` after reveal. */
export interface ReceiptAnswerKey {
  reconstructed?: {
    responseKind: VariantResponseKind;
    choiceId?: string;
    canonical: string;
    acceptable?: string[];
    choices?: Array<{ id: string; text: string }>;
  };
}

/** Receipt facts the worker hands the room on every request (internal header, never from a browser). */
export interface LiveRoomMeta {
  receiptId: string;
  teacherId: string;
  expiresAt: string;
  memoEnabled: boolean;
  revealAnswers: boolean;
  /** The receipt's pad slots, as the browser knows them. */
  items: LiveItemKey[];
  answerKey: ReceiptAnswerKey | null;
  /**
   * Slot → note in the room. A case-scoped room (one per student case) shares a note between receipts:
   * `problem` for the core problem (S·E·F), `variant:<hash>` per reconstructed problem. Omitted = slot name
   * (receipt-scoped rooms, including receipts issued before case notes).
   */
  notes?: Partial<Record<LiveItemKey, string>>;
  /**
   * Case-scoped rooms only: the student case. Before a note would be deleted, the room re-reads the case's
   * active receipts from the DB, so a receipt that was issued but never opened still keeps its notes.
   */
  caseId?: string;
}

/** Per-receipt pad status shown on the student's stage tabs. */
export type ReceiptPadStatus = 'none' | 'writing' | 'submitted';

/** Another receipt of the same student case, for the student's stage tabs. */
export interface ReceiptSibling {
  token: string;
  url: string;
  stage: 'scan' | 'express' | 'feedback' | 'reflect';
  serialNo: string;
  issuedAt: string;
  current: boolean;
  hasPad: boolean;
  status: ReceiptPadStatus;
}

/* ------------------------------------------------------------------ validation */

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** `sheetItemHash`: 16 lowercase hex characters. */
const SHEET_HASH_RE = /^[0-9a-f]{16}$/;
const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\))$/;
const TOOLS = new Set<VariantStroke['tool']>(['pen', 'highlighter', 'line', 'rect', 'diamond', 'ellipse', 'arrow', 'text']);

export function isLiveItemKey(v: unknown): v is LiveItemKey {
  return v === 'problem' || v === 'reconstructed';
}

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Validates a client stroke and returns a clean copy (points rounded to 0.1, clamped to the paper).
 * Returns null when the stroke is malformed. Author/time fields are NOT taken from the input.
 */
export function sanitizeStrokeInput(raw: unknown): VariantStroke | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== 'string' || !ID_RE.test(s.id)) return null;
  if (typeof s.tool !== 'string' || !TOOLS.has(s.tool as VariantStroke['tool'])) return null;
  if (typeof s.color !== 'string' || !COLOR_RE.test(s.color)) return null;
  if (!finite(s.width) || s.width <= 0 || s.width > 120) return null;
  if (!Array.isArray(s.points) || s.points.length === 0 || s.points.length > LIVE_MAX_POINTS_PER_STROKE) return null;
  const maxY = LIVE_PAGE_H * LIVE_MAX_PAGES + 200;
  const points: VariantStroke['points'] = [];
  for (const p of s.points) {
    if (!p || typeof p !== 'object') return null;
    const { x, y } = p as { x?: unknown; y?: unknown };
    if (!finite(x) || !finite(y)) return null;
    points.push({ x: round1(Math.max(-200, Math.min(LIVE_PAGE_W + 200, x))), y: round1(Math.max(-200, Math.min(maxY, y))) });
  }
  const out: VariantStroke = { id: s.id, tool: s.tool as VariantStroke['tool'], color: s.color, width: round1(s.width), points };
  if (s.tool === 'text') {
    if (typeof s.text !== 'string') return null;
    out.text = s.text.slice(0, LIVE_MAX_TEXT_CHARS);
    if (finite(s.fontSize)) out.fontSize = Math.max(8, Math.min(120, Math.round(s.fontSize)));
  }
  return out;
}

export function sanitizeAnswer(raw: unknown): StudentAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  const out: StudentAnswer = {};
  if (typeof a.choiceId === 'string' && ID_RE.test(a.choiceId)) out.choiceId = a.choiceId;
  if (typeof a.text === 'string') out.text = a.text.slice(0, LIVE_MAX_ANSWER_CHARS);
  return out.choiceId !== undefined || out.text !== undefined ? out : null;
}

/**
 * The number of a message `parseClientMsg` refused, so its sender hears which one it was. Clients write it before the
 * body, so a message that is too large is not parsed for it.
 */
export function refusedMsgId(raw: string): string | null {
  return /"cid"\s*:\s*"([A-Za-z0-9_-]{1,64})"/.exec(raw.slice(0, 256))?.[1] ?? null;
}

/** Splits a list into runs whose JSON stays within `maxChars` (one item alone may exceed it). */
export function chunkByJsonSize<T>(list: readonly T[], maxChars: number): T[][] {
  const out: T[][] = [];
  let size = Infinity;
  for (const item of list) {
    const chars = JSON.stringify(item).length + 1;
    if (size + chars > maxChars) {
      out.push([]);
      size = 0;
    }
    out[out.length - 1].push(item);
    size += chars;
  }
  return out;
}

/** Parses and validates one client message. Unknown or malformed messages return null. */
export function parseClientMsg(raw: string): ClientMsg | null {
  if (typeof raw !== 'string' || raw.length > LIVE_MAX_MESSAGE_BYTES) return null;
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object') return null;
  switch (m.t) {
    case 'ping':
    case 'cursor-hide':
      return { t: m.t };
    case 'cursor':
      if (!isLiveItemKey(m.item) || !finite(m.x) || !finite(m.y)) return null;
      return { t: 'cursor', item: m.item, x: round1(m.x), y: round1(m.y) };
    case 'answer': {
      const answer = sanitizeAnswer(m.answer);
      if (!isLiveItemKey(m.item) || !answer) return null;
      return { t: 'answer', item: m.item, answer, ...parseCid(m.cid) };
    }
    case 'submit':
      return isLiveItemKey(m.item) ? { t: 'submit', item: m.item, ...parseCid(m.cid) } : null;
    case 'verdict':
      if (!isLiveItemKey(m.item)) return null;
      if (m.verdict !== 'correct' && m.verdict !== 'wrong' && m.verdict !== null) return null;
      return { t: 'verdict', item: m.item, verdict: m.verdict };
    case 'reveal':
      return typeof m.value === 'boolean' ? { t: 'reveal', value: m.value } : null;
    case 'op': {
      if (typeof m.cid !== 'string' || !ID_RE.test(m.cid)) return null;
      const op = parseOpInput(m.op);
      if (!op) return null;
      const sv = parseSheetVersion(m.sv);
      return sv === undefined ? { t: 'op', cid: m.cid, op } : { t: 'op', cid: m.cid, op, sv };
    }
    case 'sheet':
      return parseSheetProposal(m);
    default:
      return null;
  }
}

/** The number of an `answer` or `submit`; none for a tab running old code. */
function parseCid(raw: unknown): { cid?: string } {
  return typeof raw === 'string' && ID_RE.test(raw) ? { cid: raw } : {};
}

/** `sv` of an op: a layout version (a whole number 1..999); anything else counts as "draws no sheet". */
function parseSheetVersion(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 999 ? raw : undefined;
}

/**
 * A sheet proposal: the slot, the version, the item's hash and the layout rebuilt from its known keys
 * (`sanitizeSheetLayout`). Only an unknown slot makes it unreadable. A proposal whose numbers are malformed is
 * still a proposal, so the room can answer it (`version` or `mismatch`) and its sender stops waiting: a version
 * that is not a whole number reads as 0, a malformed hash as '', a malformed layout as one with `h` 0, and the room
 * never accepts any of them.
 */
function parseSheetProposal(m: Record<string, unknown>): ClientMsg | null {
  if (!isLiveItemKey(m.item)) return null;
  const v = typeof m.v === 'number' && Number.isInteger(m.v) && m.v >= 0 && m.v <= 999 ? m.v : 0;
  const hash = typeof m.hash === 'string' && SHEET_HASH_RE.test(m.hash) ? m.hash : '';
  const layout = sanitizeSheetLayoutForVersion(m.layout, v === 2 ? 2 : 1) ?? { h: 0, runs: [] };
  return { t: 'sheet', item: m.item, v, hash, layout };
}

/** Whether a proposal's own numbers can be a sheet at all (before the room compares them with its item). */
export function sheetProposalWellFormed(msg: { v?: number; hash: string; layout: SheetLayout }): boolean {
  const v = msg.v === 2 ? 2 : 1;
  return SHEET_HASH_RE.test(msg.hash) && sanitizeSheetLayoutForVersion(msg.layout, v) !== null;
}

/**
 * Validates an op from a client. Strokes come back with placeholder author/time, which the server overwrites
 * (`applyLiveOp` stamps author, and for `add` turns the carried pen duration — parked in `t1` here, `t0` = 0 —
 * into server-clock `t0`/`t1`).
 */
export function parseOpInput(raw: unknown): LiveOp | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!isLiveItemKey(o.item)) return null;
  const stamp = (s: VariantStroke): LiveStroke => ({ ...s, author: 'student', t0: 0, t1: 0 });
  switch (o.kind) {
    case 'add': {
      const s = sanitizeStrokeInput(o.stroke);
      if (!s) return null;
      const r = o.stroke as Record<string, unknown>;
      const live = stamp(s);
      // Client-measured pen duration is kept (bounded) so replay shows the real writing speed.
      if (finite(r.t0) && finite(r.t1) && r.t1 >= r.t0) live.t1 = Math.min(r.t1 - r.t0, 10 * 60_000);
      return { kind: 'add', item: o.item, stroke: live };
    }
    case 'erase': {
      if (!Array.isArray(o.ids) || o.ids.length === 0 || o.ids.length > LIVE_MAX_STROKES_PER_ITEM) return null;
      const ids = o.ids.filter((x): x is string => typeof x === 'string' && ID_RE.test(x));
      return ids.length === o.ids.length ? { kind: 'erase', item: o.item, ids } : null;
    }
    case 'update': {
      if (!Array.isArray(o.strokes) || o.strokes.length === 0 || o.strokes.length > LIVE_MAX_STROKES_PER_ITEM) return null;
      const strokes: LiveStroke[] = [];
      for (const r of o.strokes) {
        const s = sanitizeStrokeInput(r);
        if (!s) return null;
        strokes.push(stamp(s));
      }
      return { kind: 'update', item: o.item, strokes };
    }
    case 'page':
      if (!finite(o.pages) || o.pages < 1 || o.pages > LIVE_MAX_PAGES) return null;
      return { kind: 'page', item: o.item, pages: Math.round(o.pages) };
    default:
      return null;
  }
}

export function emptyItemState(): LiveItemState {
  return {
    strokes: [],
    pages: 1,
    answer: null,
    submittedAt: null,
    submitCount: 0,
    result: null,
    teacherVerdict: null,
    lastStudentAt: null,
  };
}
