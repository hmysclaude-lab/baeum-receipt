import type { LiveItemKey, LiveLogEntry, LiveStroke } from './protocol.ts';

/**
 * Stroke-order replay of one solution item from the room's append-only log.
 * Erased strokes appear and disappear at the moment they did; pen strokes grow point by point between t0 and t1.
 */

export interface ReplayTimeline {
  item: LiveItemKey;
  /** Replay clock length (ms) after idle gaps are compressed. */
  duration: number;
  /** Events on the replay clock, ascending. */
  events: ReplayEvent[];
  /** Number of strokes ever drawn (including later-erased ones). */
  strokeCount: number;
}

type ReplayEvent =
  | { at: number; kind: 'add'; stroke: LiveStroke; drawFrom: number; drawTo: number }
  | { at: number; kind: 'erase'; ids: string[] }
  | { at: number; kind: 'update'; strokes: LiveStroke[] };

export interface ReplayOptions {
  /** Idle gaps longer than this are shortened to it (default 1.5 s). 0 = real time. */
  maxGapMs?: number;
}

export function buildReplay(log: readonly LiveLogEntry[], item: LiveItemKey, opts: ReplayOptions = {}): ReplayTimeline {
  const maxGap = opts.maxGapMs ?? 1_500;
  const entries = log.filter((e) => e.op.item === item && e.op.kind !== 'page').slice().sort((a, b) => a.ts - b.ts);

  // Real-time anchors: an add starts at its pen-down time, others at their log time.
  const startOf = (e: LiveLogEntry) => (e.op.kind === 'add' ? Math.min(e.op.stroke.t0, e.ts) : e.ts);
  const events: ReplayEvent[] = [];
  let clock = 0;
  let prevReal: number | null = null;
  let strokeCount = 0;

  for (const e of entries) {
    const realStart = startOf(e);
    if (prevReal !== null) {
      const gap = Math.max(0, realStart - prevReal);
      clock += maxGap > 0 ? Math.min(gap, maxGap) : gap;
    }
    const op = e.op;
    if (op.kind === 'add') {
      const draw = Math.max(0, op.stroke.t1 - op.stroke.t0);
      events.push({ at: clock, kind: 'add', stroke: op.stroke, drawFrom: clock, drawTo: clock + draw });
      clock += draw;
      prevReal = Math.max(realStart + draw, e.ts);
      strokeCount += 1;
    } else if (op.kind === 'erase') {
      events.push({ at: clock, kind: 'erase', ids: op.ids });
      prevReal = e.ts;
    } else if (op.kind === 'update') {
      events.push({ at: clock, kind: 'update', strokes: op.strokes });
      prevReal = e.ts;
    }
  }
  return { item, duration: clock, events, strokeCount };
}

/** Strokes visible at replay time `t` (ms from the start); an in-progress pen stroke is cut to its drawn part. */
export function strokesAt(timeline: ReplayTimeline, t: number): LiveStroke[] {
  const shown = new Map<string, LiveStroke>();
  for (const ev of timeline.events) {
    if (ev.at > t) break;
    if (ev.kind === 'add') {
      let s = ev.stroke;
      if (t < ev.drawTo && ev.drawTo > ev.drawFrom && (s.tool === 'pen' || s.tool === 'highlighter') && s.points.length > 1) {
        const frac = (t - ev.drawFrom) / (ev.drawTo - ev.drawFrom);
        const n = Math.max(1, Math.ceil(s.points.length * frac));
        s = { ...s, points: s.points.slice(0, n) };
      }
      shown.set(s.id, s);
    } else if (ev.kind === 'erase') {
      for (const id of ev.ids) shown.delete(id);
    } else {
      for (const s of ev.strokes) if (shown.has(s.id)) shown.set(s.id, s);
    }
  }
  return [...shown.values()];
}

/** Replay-clock times where something happened, for tick marks on the scrubber. */
export function replayMarks(timeline: ReplayTimeline): Array<{ at: number; kind: 'add' | 'erase' | 'update'; by?: string }> {
  return timeline.events.map((e) => ({ at: e.at, kind: e.kind, ...(e.kind === 'add' ? { by: e.stroke.author } : {}) }));
}
