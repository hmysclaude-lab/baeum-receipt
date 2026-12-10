import { describe, expect, it } from 'vitest';
import type { VariantStroke } from '../src/types/domain.ts';
import { emptyItemState, sanitizeStrokeInput, type LiveItemState, type LiveStroke } from '../src/lib/live/protocol.ts';
import { applyLiveOp } from '../src/lib/live/reducer.ts';
import {
  LEGACY_HIGHLIGHTER_MAX_WIDTH,
  SELECTION_MIN_SIZE,
  STROKE_WIDTH_MAX,
  STROKE_WIDTH_MIN,
  cornerAt,
  cornerPoint,
  oppositeCorner,
  pinchSelection,
  requiresUniformScale,
  scaleFactorsFromDrag,
  scaleLimits,
  scaleStrokesAbout,
  selectionBox,
  shiftWithinPaper,
  type Bounds,
  type Corner,
} from '../src/lib/scratchpad/selectionTransform.ts';

/** Memo-pad selection resize (decided 2026-12-10): corner handles + pinch, pen width follows the size. */

const PAPER = { width: 1000, height: 600 };

const pen = (id: string, pts: Array<[number, number]>, width = 3): VariantStroke => ({
  id,
  tool: 'pen',
  color: '#111111',
  width,
  points: pts.map(([x, y]) => ({ x, y })),
});
const boundsOf = (strokes: VariantStroke[]): Bounds => {
  const xs = strokes.flatMap((s) => s.points.map((p) => p.x));
  const ys = strokes.flatMap((s) => s.points.map((p) => p.y));
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
};

/** Drags `corner` of the selection to `to` (pointer already offset-corrected) and returns the scaled strokes. */
function drag(strokes: VariantStroke[], corner: Corner, to: { x: number; y: number }, opts: { shift?: boolean; paper?: typeof PAPER } = {}) {
  const b = boundsOf(strokes);
  const fixed = cornerPoint(b, oppositeCorner(corner));
  const limits = scaleLimits(strokes, b, fixed, opts.paper ?? PAPER);
  const uniform = !opts.shift || requiresUniformScale(strokes);
  const factors = scaleFactorsFromDrag({ fixed, dragged: cornerPoint(b, corner), point: to, uniform, limits });
  return { factors, out: scaleStrokesAbout(strokes, fixed, factors), fixed };
}

describe('selection box and corner handles', () => {
  it('pads the bounds by screen pixels and keeps a grabbable minimum box', () => {
    // 1 normalized unit = 2 px wide, 4 px tall → 8 px pad = 4 × 2 units.
    expect(selectionBox({ minX: 100, minY: 100, maxX: 200, maxY: 150 }, 2, 4)).toEqual({ minX: 96, minY: 98, maxX: 204, maxY: 152 });
    // A dot still gets an 18 px box (pad 8 + 8 would be 16 px).
    const dot = selectionBox({ minX: 50, minY: 50, maxX: 50, maxY: 50 }, 1, 1);
    expect(dot.maxX - dot.minX).toBe(18);
    expect(dot.maxY - dot.minY).toBe(18);
  });

  it('finds the handle under the pointer, the nearest one when two are in reach, none elsewhere', () => {
    const box = { minX: 100, minY: 100, maxX: 300, maxY: 200 };
    expect(cornerAt(box, { x: 104, y: 97 }, 10, 10)).toBe('nw');
    expect(cornerAt(box, { x: 296, y: 205 }, 10, 10)).toBe('se');
    expect(cornerAt(box, { x: 200, y: 150 }, 10, 10)).toBeNull(); // inside the box = move, not resize
    expect(cornerAt(box, { x: 100, y: 115 }, 10, 10)).toBeNull();
    // Hit radius differs per axis when the pad is stretched (sx ≠ sy).
    expect(cornerAt(box, { x: 100, y: 115 }, 10, 20)).toBe('nw');
    const tiny = { minX: 0, minY: 0, maxX: 12, maxY: 12 };
    expect(cornerAt(tiny, { x: 10, y: 11 }, 14, 14)).toBe('se');
  });
});

describe('corner drag: opposite corner fixed, aspect ratio kept', () => {
  const ink = [pen('a', [[100, 100], [200, 150]]), pen('b', [[150, 120], [180, 200]], 6)];

  it('doubles the selection from the top-left and doubles the pen width', () => {
    const { factors, out } = drag(ink, 'se', { x: 300, y: 300 });
    expect(factors).toEqual({ sx: 2, sy: 2 });
    expect(out[0].points).toEqual([{ x: 100, y: 100 }, { x: 300, y: 200 }]);
    expect(out[1].points).toEqual([{ x: 200, y: 140 }, { x: 260, y: 300 }]);
    expect(out.map((s) => s.width)).toEqual([6, 12]);
  });

  it('halves it and halves the pen width', () => {
    const { out } = drag(ink, 'se', { x: 150, y: 150 });
    expect(boundsOf(out)).toEqual({ minX: 100, minY: 100, maxX: 150, maxY: 150 });
    expect(out.map((s) => s.width)).toEqual([1.5, 3]);
  });

  it('keeps the opposite corner in place whichever handle is dragged', () => {
    const b = boundsOf(ink);
    for (const corner of ['nw', 'ne', 'sw', 'se'] as const) {
      const start = cornerPoint(b, corner);
      const fixed = cornerPoint(b, oppositeCorner(corner));
      // Pull the handle 20% further away from the fixed corner along the diagonal.
      const to = { x: fixed.x + (start.x - fixed.x) * 1.2, y: fixed.y + (start.y - fixed.y) * 1.2 };
      const { out, factors } = drag(ink, corner, to);
      expect(factors.sx).toBeCloseTo(1.2, 6);
      expect(factors.sy).toBe(factors.sx);
      const after = boundsOf(out);
      expect(cornerPoint(after, oppositeCorner(corner))).toEqual(fixed);
    }
  });

  it('keeps the aspect ratio when the pointer leaves the diagonal', () => {
    const { factors } = drag(ink, 'se', { x: 400, y: 100 }); // far right, no vertical movement
    expect(factors.sx).toBe(factors.sy);
    expect(factors.sx).toBeGreaterThan(1);
  });

  it('never flips or collapses: dragging past the fixed corner stops at the minimum size', () => {
    const { out, factors } = drag(ink, 'se', { x: -500, y: -500 });
    expect(factors.sx).toBeGreaterThan(0);
    const after = boundsOf(out);
    expect(Math.max(after.maxX - after.minX, after.maxY - after.minY)).toBeCloseTo(SELECTION_MIN_SIZE, 0);
    expect(out.every((s) => s.width >= STROKE_WIDTH_MIN)).toBe(true);
  });

  it('stops growing at the paper edge', () => {
    const { out } = drag(ink, 'se', { x: 5000, y: 5000 });
    const after = boundsOf(out);
    expect(after.maxY).toBeLessThanOrEqual(PAPER.height);
    expect(after.maxX).toBeLessThanOrEqual(PAPER.width);
    expect(after.maxY).toBeCloseTo(PAPER.height, 0); // height is the tighter limit here
    // A taller paper (more pages) lets it grow further.
    const tall = drag(ink, 'se', { x: 5000, y: 5000 }, { paper: { width: 1000, height: 6000 } });
    expect(boundsOf(tall.out).maxX).toBeCloseTo(1000, 0);
  });

  it('does nothing to a single dot', () => {
    const dot = [pen('d', [[40, 40]])];
    const { factors, out } = drag(dot, 'se', { x: 300, y: 300 });
    expect(factors).toEqual({ sx: 1, sy: 1 });
    expect(out[0].points).toEqual([{ x: 40, y: 40 }]);
  });
});

describe('Shift: the two axes scale separately', () => {
  it('stretches one way only and scales the width by the geometric mean', () => {
    const ink = [pen('a', [[100, 100], [200, 200]], 4)];
    const { factors, out } = drag(ink, 'se', { x: 500, y: 200 }, { shift: true });
    expect(factors).toEqual({ sx: 4, sy: 1 });
    expect(out[0].points).toEqual([{ x: 100, y: 100 }, { x: 500, y: 200 }]);
    expect(out[0].width).toBe(8); // 4 × √(4 × 1)
  });

  it('locks the axis a straight line has no extent on', () => {
    const vertical = [pen('v', [[300, 100], [300, 250]])];
    const { factors } = drag(vertical, 'se', { x: 700, y: 400 }, { shift: true });
    expect(factors).toEqual({ sx: 1, sy: 2 });
  });

  it('is ignored when the selection has text (text only scales uniformly)', () => {
    const withText: VariantStroke[] = [
      pen('a', [[100, 100], [200, 200]]),
      { id: 't', tool: 'text', color: '#111111', width: 3, points: [{ x: 100, y: 100 }, { x: 160, y: 135 }], text: 'x=3', fontSize: 27 },
    ];
    expect(requiresUniformScale(withText)).toBe(true);
    const { factors } = drag(withText, 'se', { x: 400, y: 200 }, { shift: true });
    expect(factors.sx).toBe(factors.sy);
  });
});

describe('what scales with the size', () => {
  it('scales text size and keeps it inside what the server accepts', () => {
    const text: VariantStroke[] = [{ id: 't', tool: 'text', color: '#111111', width: 3, points: [{ x: 100, y: 100 }, { x: 200, y: 135 }], text: '답', fontSize: 27 }];
    expect(drag(text, 'se', { x: 300, y: 170 }).out[0].fontSize).toBe(54);
    // 27 → at most 120 (× 4.44) and at least 8 (× 0.296): the factor range follows the font range.
    const b = boundsOf(text);
    const limits = scaleLimits(text, b, { x: 100, y: 100 }, { width: 1000, height: 6000 });
    expect(limits.uniform.max).toBeCloseTo(120 / 27, 6);
    expect(limits.uniform.min).toBeCloseTo(8 / 27, 6);
    const big = drag(text, 'se', { x: 5000, y: 1850 }, { paper: { width: 1000, height: 6000 } }).out[0];
    expect(big.fontSize).toBe(120);
    expect(drag(text, 'se', { x: 101, y: 100 }).out[0].fontSize).toBe(8);
  });

  it('keeps old and new highlighters on their own side of the legacy width line', () => {
    const legacy: VariantStroke = { ...pen('h1', [[100, 100], [300, 100]], 4), tool: 'highlighter' };
    const modern: VariantStroke = { ...pen('h2', [[100, 200], [300, 200]], 18), tool: 'highlighter' };
    const grown = scaleStrokesAbout([legacy, modern], { x: 100, y: 100 }, { sx: 4, sy: 4 });
    expect(grown[0].width).toBeLessThan(LEGACY_HIGHLIGHTER_MAX_WIDTH); // would have become 16 = a different look
    expect(grown[1].width).toBe(72);
    const shrunk = scaleStrokesAbout([legacy, modern], { x: 100, y: 100 }, { sx: 0.25, sy: 0.25 });
    expect(shrunk[0].width).toBe(1);
    expect(shrunk[1].width).toBe(LEGACY_HIGHLIGHTER_MAX_WIDTH); // 4.5 would have turned it into a legacy one
  });

  it('clamps pen width to the range the server accepts', () => {
    const thick = scaleStrokesAbout([pen('a', [[0, 0], [10, 10]], 100)], { x: 0, y: 0 }, { sx: 3, sy: 3 });
    expect(thick[0].width).toBe(STROKE_WIDTH_MAX);
    const thin = scaleStrokesAbout([pen('a', [[0, 0], [900, 500]], 1)], { x: 0, y: 0 }, { sx: 0.1, sy: 0.1 });
    expect(thin[0].width).toBe(STROKE_WIDTH_MIN);
  });

  it('scales shapes by their two anchor points', () => {
    const rect: VariantStroke = { id: 'r', tool: 'rect', color: '#dc2626', width: 3, points: [{ x: 200, y: 200 }, { x: 300, y: 260 }] };
    const out = scaleStrokesAbout([rect], { x: 200, y: 200 }, { sx: 1.5, sy: 1.5 });
    expect(out[0].points).toEqual([{ x: 200, y: 200 }, { x: 350, y: 290 }]);
    expect(out[0].width).toBe(4.5);
  });

  it('never mutates its input and keeps identity fields', () => {
    const src: LiveStroke[] = [{ ...pen('a', [[10, 10], [20, 30]]), author: 'student', t0: 5, t1: 9 }];
    const snapshot = JSON.stringify(src);
    const out = scaleStrokesAbout(src, { x: 10, y: 10 }, { sx: 2, sy: 2 });
    expect(JSON.stringify(src)).toBe(snapshot);
    expect(out[0]).toMatchObject({ id: 'a', author: 'student', t0: 5, t1: 9, color: '#111111', tool: 'pen' });
    // Factor 1 still returns fresh objects.
    const same = scaleStrokesAbout(src, { x: 0, y: 0 }, { sx: 1, sy: 1 });
    expect(same[0]).not.toBe(src[0]);
    expect(same[0].points[0]).not.toBe(src[0].points[0]);
    expect(same).toEqual(src);
  });
});

describe('two-finger pinch on the selection', () => {
  const ink = [pen('a', [[400, 200], [600, 300]], 4)];
  const base = { strokes: ink, bounds: boundsOf(ink), mid0: { x: 500, y: 250 }, paper: PAPER };

  it('scales about the selection centre by the finger distance', () => {
    const { strokes, factor } = pinchSelection({ ...base, mid: { x: 500, y: 250 }, dist0: 100, dist: 150 });
    expect(factor).toBe(1.5);
    expect(strokes[0].points).toEqual([{ x: 350, y: 175 }, { x: 650, y: 325 }]);
    expect(strokes[0].width).toBe(6);
    const small = pinchSelection({ ...base, mid: { x: 500, y: 250 }, dist0: 100, dist: 50 });
    expect(small.strokes[0].points).toEqual([{ x: 450, y: 225 }, { x: 550, y: 275 }]);
    expect(small.strokes[0].width).toBe(2);
  });

  it('follows the midpoint of the fingers', () => {
    const { strokes } = pinchSelection({ ...base, mid: { x: 530, y: 210 }, dist0: 100, dist: 100 });
    expect(strokes[0].points).toEqual([{ x: 430, y: 160 }, { x: 630, y: 260 }]);
  });

  it('stays on the paper', () => {
    const grown = pinchSelection({ ...base, mid: { x: 500, y: 250 }, dist0: 10, dist: 10_000 });
    const b = boundsOf(grown.strokes);
    expect(b.minY).toBeGreaterThanOrEqual(0);
    expect(b.maxY).toBeLessThanOrEqual(PAPER.height);
    const pushed = pinchSelection({ ...base, mid: { x: 5000, y: -5000 }, dist0: 100, dist: 100 });
    expect(boundsOf(pushed.strokes)).toEqual({ minX: 800, minY: 0, maxX: 1000, maxY: 100 });
    expect(shiftWithinPaper({ minX: 10, minY: 10, maxX: 30, maxY: 30 }, -50, 700, PAPER)).toEqual({ dx: -10, dy: 570 });
  });

  it('ignores a broken distance', () => {
    expect(pinchSelection({ ...base, mid: base.mid0, dist0: 0, dist: 80 }).factor).toBe(1);
    expect(pinchSelection({ ...base, mid: base.mid0, dist0: 100, dist: Number.NaN }).factor).toBe(1);
  });
});

describe('the live server stores exactly what the pad sends', () => {
  it('passes the stroke validator unchanged and applies as one update op', () => {
    const mine: LiveStroke[] = [
      { ...pen('s1', [[120.3, 80.7], [333.3, 291.1], [401.9, 77.7]], 3), author: 'student', t0: 1, t1: 2 },
      { id: 's2', tool: 'text', color: '#111111', width: 3, points: [{ x: 150, y: 120 }, { x: 260, y: 155 }], text: 'x=3', fontSize: 27, author: 'student', t0: 3, t1: 4 },
      { ...pen('s3', [[200, 200], [340, 200]], 18), tool: 'highlighter', author: 'student', t0: 5, t1: 6 },
    ];
    const { out } = drag(mine, 'se', { x: 650, y: 470 });
    for (const s of out) {
      const { author: _a, t0: _t0, t1: _t1, ...sent } = s as LiveStroke;
      expect(sanitizeStrokeInput(sent)).toEqual(sent);
    }
    const item: LiveItemState = { ...emptyItemState(), strokes: mine };
    const res = applyLiveOp(item, { kind: 'update', item: 'problem', strokes: out as LiveStroke[] }, 'student', 100);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.state.strokes.map((s) => [s.id, s.author, s.width, s.fontSize ?? null])).toEqual(out.map((s) => [s.id, 'student', s.width, s.fontSize ?? null]));
  });

  it('still refuses a student resizing the teacher’s ink', () => {
    const teacher: LiveStroke[] = [{ ...pen('t1', [[100, 100], [200, 200]]), author: 'teacher', t0: 1, t1: 2 }];
    const out = scaleStrokesAbout(teacher, { x: 100, y: 100 }, { sx: 2, sy: 2 });
    const item: LiveItemState = { ...emptyItemState(), strokes: teacher };
    expect(applyLiveOp(item, { kind: 'update', item: 'problem', strokes: out as LiveStroke[] }, 'student', 100)).toEqual({ ok: false, reason: 'forbidden' });
    expect(applyLiveOp(item, { kind: 'update', item: 'problem', strokes: out as LiveStroke[] }, 'teacher', 100).ok).toBe(true);
  });
});
