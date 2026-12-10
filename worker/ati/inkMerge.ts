import type { VariantStroke } from '../../src/types/domain.ts';
import { sanitizeStrokeInput, type LiveRole, type LiveStroke } from '../../src/lib/live/protocol.ts';

/**
 * Ink exchange with ATIMATH (docs/integration/ATI-BAEUM-LINK-v1.md §6-1, §7): "옮길 때 주고받기".
 *
 * ATIMATH always sends the whole exchangeable notes layer of one slide. 배움잇다 remembers, per stroke id, a hash
 * of what ATIMATH last SENT (`known`) and merges three ways:
 *   only ATIMATH changed → take ATIMATH's          only 배움잇다 changed → keep ours (ATIMATH gets it at next open)
 *   both changed         → ATIMATH wins (default)  known but missing    → ATIMATH erased it → erase here
 *   never sent by ATIMATH, only here → keep        sent before, erased here, unchanged there → stays erased
 *
 * `known` is learned from ATIMATH's request bodies only, never from what we answered: an `open` answer can be
 * dropped on the way (ATIMATH waits 3 s), and a stroke ATIMATH never received must never look "erased there".
 */

/** A stroke as exchanged: 배움잇다 pad units, plus who drew it and (optionally) when. */
export interface ExStroke extends VariantStroke {
  author: LiveRole;
  t0?: number;
  t1?: number;
}

export const EX_MAX_STROKES = 4_000;
export const EX_MAX_POINTS = 80_000;
/** Ids both apps accept (no ':' because our storage keys split on it, and at most 64 characters). */
export const EX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Only strokes that lie wholly on the first nine 5:3 pages travel; ATIMATH cannot hold anything lower. */
export const EX_MAX_X = 1_000;
export const EX_MAX_Y = 5_400;
/** Coordinates this close (pad units) count as the same point: format round trips must not look like edits. */
export const EX_POINT_TOLERANCE = 0.2;

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** True when a stroke may cross between the two apps: exchange id rule, every point inside the shared pages. */
export function exchangeable(s: Pick<VariantStroke, 'id' | 'points'>): boolean {
  if (!EX_ID_RE.test(s.id)) return false;
  for (const p of s.points) if (p.x < 0 || p.x > EX_MAX_X || p.y < 0 || p.y > EX_MAX_Y) return false;
  return true;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * ATIMATH also writes colours as `rgb(10%, 20%, 30%)` or `rgba(10.5, 20, 30, 50%)`; our pads only store whole
 * channel numbers and a 0–1 alpha. Same colour, our spelling. Anything else is returned as it came (and refused
 * by the stroke validator if it is not a colour we store).
 */
export function normalizeExColor(color: unknown): unknown {
  if (typeof color !== 'string') return color;
  const c = color.trim();
  const m = /^rgba?\(\s*(\d{1,3}(?:\.\d+)?%?)\s*,\s*(\d{1,3}(?:\.\d+)?%?)\s*,\s*(\d{1,3}(?:\.\d+)?%?)\s*(?:,\s*(0|1|0?\.\d+|\d{1,3}%)\s*)?\)$/i.exec(c);
  if (!m) return c;
  const channel = (v: string) => Math.max(0, Math.min(255, Math.round(v.endsWith('%') ? Number.parseFloat(v) * 2.55 : Number.parseFloat(v))));
  const [r, g, b] = [channel(m[1]), channel(m[2]), channel(m[3])];
  if (m[4] === undefined) return `rgb(${r}, ${g}, ${b})`;
  const alpha = Math.max(0, Math.min(1, m[4].endsWith('%') ? Number.parseFloat(m[4]) / 100 : Number.parseFloat(m[4])));
  return `rgba(${r}, ${g}, ${b}, ${round3(alpha)})`;
}

/**
 * Clean copy of one exchanged stroke, or null when malformed or not exchangeable. Unknown fields are dropped.
 * Width and text size keep three decimals (our own pads round to 0.1 and whole numbers): what ATIMATH sent is
 * what it gets back, so a stroke it did not touch never looks edited to it.
 */
export function parseExStroke(raw: unknown): ExStroke | null {
  const input = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>), color: normalizeExColor((raw as { color?: unknown }).color) } : raw;
  const clean = sanitizeStrokeInput(input);
  if (!clean || !exchangeable(clean)) return null;
  const r = input as { author?: unknown; t0?: unknown; t1?: unknown; width?: unknown; fontSize?: unknown };
  if (finite(r.width)) clean.width = Math.max(0.001, round3(r.width)); // already checked to be in (0, 120]
  if (clean.tool === 'text' && finite(r.fontSize)) clean.fontSize = Math.max(8, Math.min(120, round3(r.fontSize)));
  const out: ExStroke = { ...clean, author: r.author === 'teacher' ? 'teacher' : 'student' };
  if (finite(r.t0) && finite(r.t1) && r.t0 > 0 && r.t1 >= r.t0) {
    out.t0 = Math.round(r.t0);
    out.t1 = Math.round(r.t1);
  }
  return out;
}

/** Parses a pushed stroke list. Null when it is not a list, is over the limits, or repeats an id. */
export function parseExStrokes(raw: unknown): ExStroke[] | null {
  if (!Array.isArray(raw) || raw.length > EX_MAX_STROKES) return null;
  const out: ExStroke[] = [];
  const seen = new Set<string>();
  let points = 0;
  for (const item of raw) {
    const s = parseExStroke(item);
    if (!s || seen.has(s.id)) return null;
    seen.add(s.id);
    points += s.points.length;
    if (points > EX_MAX_POINTS) return null;
    out.push(s);
  }
  return out;
}

export function toExStroke(s: LiveStroke): ExStroke {
  const out: ExStroke = { id: s.id, tool: s.tool, color: s.color, width: s.width, points: s.points.map((p) => ({ x: p.x, y: p.y })), author: s.author };
  if (s.tool === 'text') {
    out.text = s.text ?? '';
    if (finite(s.fontSize)) out.fontSize = s.fontSize;
  }
  if (finite(s.t0) && finite(s.t1)) {
    out.t0 = s.t0;
    out.t1 = s.t1;
  }
  return out;
}

/**
 * Hash of a stroke's look on a half-unit grid (two FNV-1a lanes, 16 hex). Coarser than the stored 0.1 so a
 * harmless rounding difference after a format round trip keeps the same hash.
 */
export function strokeHash(s: VariantStroke): string {
  const q = (n: number) => Math.round(n * 2);
  const parts: Array<string | number> = [s.tool, s.color.toLowerCase(), Math.round(s.width * 10), s.text ?? '', s.fontSize ?? 0];
  for (const p of s.points) parts.push(q(p.x), q(p.y));
  const text = parts.join('|');
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x01000193 ^ 0x2f) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

/** Same stroke for the user: same tool, colour, text and size, every point within the tolerance. */
export function nearSame(a: VariantStroke, b: VariantStroke): boolean {
  if (a.tool !== b.tool || a.color.toLowerCase() !== b.color.toLowerCase()) return false;
  if ((a.text ?? '') !== (b.text ?? '') || (a.fontSize ?? 0) !== (b.fontSize ?? 0)) return false;
  if (Math.abs(a.width - b.width) > 0.11 || a.points.length !== b.points.length) return false;
  const limit = EX_POINT_TOLERANCE + 1e-9; // 100.3 − 100.1 is 0.2000000000000028 in floating point
  for (let i = 0; i < a.points.length; i += 1) {
    if (Math.abs(a.points[i].x - b.points[i].x) > limit || Math.abs(a.points[i].y - b.points[i].y) > limit) return false;
  }
  return true;
}

export interface InkMergeInput {
  /** The note here, now. */
  current: readonly LiveStroke[];
  /** Stroke id → hash of what ATIMATH had after the last exchange. */
  known: Readonly<Record<string, string>>;
  /** ATIMATH's whole notes layer. */
  incoming: readonly ExStroke[];
  /** Ids ATIMATH received from us but does not hold (out of its range): not erased, just not there. */
  keepIds?: ReadonlySet<string>;
}

export interface InkMergePlan {
  /** New here, oldest first. */
  adds: ExStroke[];
  /** Replace our version with ATIMATH's. */
  updates: ExStroke[];
  /** Erased in ATIMATH → erase here. */
  erases: string[];
  /** What ATIMATH has after this push (id → hash). */
  known: Record<string, string>;
  /** Strokes here that ATIMATH does not have in this form yet. */
  pending: number;
}

export function planInkMerge({ current, known, incoming, keepIds }: InkMergeInput): InkMergePlan {
  const curById = new Map(current.map((s) => [s.id, s] as const));
  const incomingIds = new Set<string>();
  const next: Record<string, string> = {};
  const adds: ExStroke[] = [];
  const updates: ExStroke[] = [];
  const erases: string[] = [];
  const keptOurs = new Set<string>();

  for (const inc of incoming) {
    incomingIds.add(inc.id);
    const hash = strokeHash(inc);
    next[inc.id] = hash;
    const was = known[inc.id];
    const cur = curById.get(inc.id);
    if (!cur) {
      // Exchanged before, unchanged in ATIMATH, gone here: we erased it and that stands.
      if (was === undefined || was !== hash) adds.push(inc);
      continue;
    }
    if (nearSame(cur, inc)) continue;
    const theirsChanged = was === undefined || was !== hash;
    const oursChanged = was === undefined || strokeHash(cur) !== was;
    if (!theirsChanged && oursChanged) keptOurs.add(inc.id);
    else updates.push(inc);
  }

  for (const id of Object.keys(known)) {
    if (incomingIds.has(id)) continue;
    if (keepIds?.has(id)) {
      next[id] = known[id];
      continue;
    }
    if (curById.has(id)) erases.push(id);
  }

  const erased = new Set(erases);
  let pending = keptOurs.size;
  for (const s of current) if (!(s.id in next) && !erased.has(s.id)) pending += 1;

  const time = (s: ExStroke) => s.t1 ?? Number.MAX_SAFE_INTEGER;
  adds.sort((a, b) => time(a) - time(b));
  return { adds, updates, erases, known: next, pending };
}

/** The `known` map for a set of strokes ATIMATH sent (id → hash). */
export function knownFrom(strokes: readonly VariantStroke[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of strokes) out[s.id] = strokeHash(s);
  return out;
}
