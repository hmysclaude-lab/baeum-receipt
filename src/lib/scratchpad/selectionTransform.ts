import type { VariantStroke, VariantStrokePoint } from '../../types/domain.ts';

/**
 * Resizing a memo-pad selection (decided 2026-12-10): drag a corner handle (opposite corner fixed, aspect ratio
 * kept; Shift frees the two axes) or pinch with two fingers inside the selection box. Pen width, highlighter
 * width and text size scale with the selection.
 *
 * Pure geometry in the pad's normalized space (1000 × 600 per page). The canvas owns pointers, preview and the
 * `update` op; everything here returns new strokes and never mutates its input.
 */

export type Corner = 'nw' | 'ne' | 'sw' | 'se';
export const CORNERS: readonly Corner[] = ['nw', 'ne', 'sw', 'se'];

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface ScaleFactors {
  sx: number;
  sy: number;
}

export interface Paper {
  width: number;
  height: number;
}

type Pt = VariantStrokePoint;

/** Highlighters saved before the Atimath palette are narrower than this and are drawn 4.2× wider (canvas rule). */
export const LEGACY_HIGHLIGHTER_MAX_WIDTH = 10;
/** The live server rejects widths above 120 and keeps font sizes inside 8–120 (src/lib/live/protocol.ts). */
export const STROKE_WIDTH_MIN = 0.5;
export const STROKE_WIDTH_MAX = 120;
export const TEXT_FONT_MIN = 8;
export const TEXT_FONT_MAX = 120;
export const TEXT_FONT_DEFAULT = 27;
/** A selection cannot be shrunk below this many normalized units on its longer side. */
export const SELECTION_MIN_SIZE = 8;
/** One resize never grows a selection more than this (the paper edge usually stops it first). */
export const SCALE_MAX = 40;

const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const EPS = 1e-6;

export function oppositeCorner(corner: Corner): Corner {
  return ({ nw: 'se', ne: 'sw', sw: 'ne', se: 'nw' } as const)[corner];
}

export function cornerPoint(b: Bounds, corner: Corner): Pt {
  return { x: corner === 'nw' || corner === 'sw' ? b.minX : b.maxX, y: corner === 'nw' || corner === 'ne' ? b.minY : b.maxY };
}

export function boundsCenter(b: Bounds): Pt {
  return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
}

export function pointInBounds(p: Pt, b: Bounds): boolean {
  return p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY;
}

/**
 * The dashed box the canvas draws around a selection, in normalized units: the stroke bounds padded by `padPx`
 * screen pixels, never smaller than `minPx` (a dot still gets a box that can be grabbed). `unitX`/`unitY` are the
 * screen pixels one normalized unit covers (`sx * zoom`, `sy * zoom`).
 */
export function selectionBox(bounds: Bounds, unitX: number, unitY: number, padPx = 8, minPx = 18): Bounds {
  const padX = padPx / unitX;
  const padY = padPx / unitY;
  const minX = bounds.minX - padX;
  const minY = bounds.minY - padY;
  return {
    minX,
    minY,
    maxX: minX + Math.max(minPx / unitX, bounds.maxX - bounds.minX + padX * 2),
    maxY: minY + Math.max(minPx / unitY, bounds.maxY - bounds.minY + padY * 2),
  };
}

/** The corner handle of `box` under `p`, or null. `radiusX`/`radiusY` are the hit radius in normalized units. */
export function cornerAt(box: Bounds, p: Pt, radiusX: number, radiusY: number): Corner | null {
  let best: Corner | null = null;
  let bestDist = Infinity;
  for (const corner of CORNERS) {
    const c = cornerPoint(box, corner);
    const dx = (p.x - c.x) / radiusX;
    const dy = (p.y - c.y) / radiusY;
    const dist = dx * dx + dy * dy;
    if (dist <= 1 && dist < bestDist) {
      best = corner;
      bestDist = dist;
    }
  }
  return best;
}

/** Text keeps its shape only under a uniform scale, so a selection with text never scales its axes separately. */
export function requiresUniformScale(strokes: readonly VariantStroke[]): boolean {
  return strokes.some((s) => s.tool === 'text');
}

function textFontRange(strokes: readonly VariantStroke[]): { min: number; max: number } {
  let min = 0;
  let max = Infinity;
  for (const s of strokes) {
    if (s.tool !== 'text') continue;
    const font = s.fontSize ?? TEXT_FONT_DEFAULT;
    min = Math.max(min, TEXT_FONT_MIN / font);
    max = Math.min(max, TEXT_FONT_MAX / font);
  }
  // Text already outside the range (hand-edited data) may still move toward it.
  return { min: Math.min(min, 1), max: Math.max(max, 1) };
}

/** Largest factor that keeps [lo, hi] inside [0, limit] when scaled about `fixed` (1 when it already sticks out). */
function axisMax(lo: number, hi: number, fixed: number, limit: number): number {
  let max = SCALE_MAX;
  if (hi - fixed > EPS) max = Math.min(max, (limit - fixed) / (hi - fixed));
  if (fixed - lo > EPS) max = Math.min(max, fixed / (fixed - lo));
  return Math.max(1, max);
}

export interface ScaleLimits {
  /** Uniform scaling: allowed range of the single factor. */
  uniform: { min: number; max: number };
  /** Free scaling: allowed range per axis. An axis with no extent (a straight vertical line) is locked at 1. */
  x: { min: number; max: number };
  y: { min: number; max: number };
}

/**
 * How far `strokes` (bounds `b`) may scale about `fixed`: stay on the paper, keep the longer side at least
 * SELECTION_MIN_SIZE, keep text sizes the server accepts. A range always contains 1.
 */
export function scaleLimits(strokes: readonly VariantStroke[], b: Bounds, fixed: Pt, paper: Paper): ScaleLimits {
  const w = b.maxX - b.minX;
  const h = b.maxY - b.minY;
  const font = textFontRange(strokes);
  const maxX = axisMax(b.minX, b.maxX, fixed.x, paper.width);
  const maxY = axisMax(b.minY, b.maxY, fixed.y, paper.height);
  const longer = Math.max(w, h);
  const uniformMin = Math.max(longer > SELECTION_MIN_SIZE ? SELECTION_MIN_SIZE / longer : 1, font.min);
  const axis = (extent: number, max: number) =>
    extent <= EPS
      ? { min: 1, max: 1 }
      : { min: Math.min(1, Math.max(extent > SELECTION_MIN_SIZE ? SELECTION_MIN_SIZE / extent : 1, font.min)), max: Math.max(1, Math.min(max, font.max)) };
  return {
    uniform: { min: Math.min(1, uniformMin), max: Math.max(1, Math.min(maxX, maxY, font.max)) },
    x: axis(w, maxX),
    y: axis(h, maxY),
  };
}

export interface CornerDrag {
  /** The corner that stays put (opposite the grabbed one), on the stroke bounds. */
  fixed: Pt;
  /** Where the grabbed corner of the stroke bounds was when the drag started. */
  dragged: Pt;
  /** Pointer now, minus the offset between the pointer and `dragged` at pointer-down (so the size never jumps). */
  point: Pt;
  /** Keep the aspect ratio (default). False = Shift held, axes scale separately. */
  uniform: boolean;
  limits: ScaleLimits;
}

/** Scale factors for a corner-handle drag. Never flips the selection and never leaves `limits`. */
export function scaleFactorsFromDrag({ fixed, dragged, point, uniform, limits }: CornerDrag): ScaleFactors {
  const vx = dragged.x - fixed.x;
  const vy = dragged.y - fixed.y;
  const len2 = vx * vx + vy * vy;
  if (len2 <= EPS) return { sx: 1, sy: 1 }; // a single dot has no size to change
  if (uniform) {
    // Follow the pointer along the box diagonal.
    const raw = ((point.x - fixed.x) * vx + (point.y - fixed.y) * vy) / len2;
    const s = clamp(Number.isFinite(raw) ? raw : 1, limits.uniform.min, limits.uniform.max);
    return { sx: s, sy: s };
  }
  const axis = (v: number, p: number, range: { min: number; max: number }) => {
    if (Math.abs(v) <= EPS) return 1;
    const raw = p / v;
    return clamp(Number.isFinite(raw) ? raw : 1, range.min, range.max);
  };
  return { sx: axis(vx, point.x - fixed.x, limits.x), sy: axis(vy, point.y - fixed.y, limits.y) };
}

/** Uniform factor for a two-finger pinch on the selection (`dist0` at touch-down, `dist` now, in any one unit). */
export function pinchFactor(dist0: number, dist: number, limits: ScaleLimits): number {
  if (!(dist0 > 0) || !Number.isFinite(dist)) return 1;
  return clamp(dist / dist0, limits.uniform.min, limits.uniform.max);
}

function scaledWidth(stroke: VariantStroke, factor: number): number {
  const next = stroke.width * factor;
  if (stroke.tool === 'highlighter') {
    // Width below 10 means "legacy highlighter" to the canvas: keep each stroke on its side of that line.
    return stroke.width < LEGACY_HIGHLIGHTER_MAX_WIDTH
      ? round1(clamp(next, STROKE_WIDTH_MIN, LEGACY_HIGHLIGHTER_MAX_WIDTH - 0.1))
      : round1(clamp(next, LEGACY_HIGHLIGHTER_MAX_WIDTH, STROKE_WIDTH_MAX));
  }
  return round1(clamp(next, STROKE_WIDTH_MIN, STROKE_WIDTH_MAX));
}

/**
 * Scales strokes about `origin`. Line width follows the size (geometric mean of the two factors); text follows
 * the vertical factor. Ids, colours, authors and times are kept, so the result can go out as one `update` op.
 */
export function scaleStrokesAbout(strokes: readonly VariantStroke[], origin: Pt, factors: ScaleFactors): VariantStroke[] {
  const { sx, sy } = factors;
  if (sx === 1 && sy === 1) return strokes.map((s) => ({ ...s, points: s.points.map((p) => ({ ...p })) }));
  const widthFactor = Math.sqrt(Math.abs(sx * sy));
  return strokes.map((stroke) => {
    const points = stroke.points.map((p) => ({ x: round1(origin.x + (p.x - origin.x) * sx), y: round1(origin.y + (p.y - origin.y) * sy) }));
    if (stroke.tool === 'text') {
      const font = clamp(Math.round((stroke.fontSize ?? TEXT_FONT_DEFAULT) * Math.abs(sy)), TEXT_FONT_MIN, TEXT_FONT_MAX);
      return { ...stroke, points, fontSize: font };
    }
    return { ...stroke, points, width: scaledWidth(stroke, widthFactor) };
  });
}

/** Moves strokes by (dx, dy) without leaving the paper; returns the shift actually applied with the strokes. */
export function shiftWithinPaper(b: Bounds, dx: number, dy: number, paper: Paper): { dx: number; dy: number } {
  return {
    dx: round1(clamp(dx, Math.min(0, -b.minX), Math.max(0, paper.width - b.maxX))),
    dy: round1(clamp(dy, Math.min(0, -b.minY), Math.max(0, paper.height - b.maxY))),
  };
}

export interface PinchInput {
  strokes: readonly VariantStroke[];
  /** Bounds of `strokes` at touch-down. */
  bounds: Bounds;
  /** Midpoint of the two fingers at touch-down and now, and their distance apart (normalized units). */
  mid0: Pt;
  mid: Pt;
  dist0: number;
  dist: number;
  paper: Paper;
}

/**
 * Two-finger pinch on a selection: scale about the selection centre, then follow the fingers' midpoint. The result
 * stays on the paper (the scale gives way first, then the shift).
 */
export function pinchSelection({ strokes, bounds, mid0, mid, dist0, dist, paper }: PinchInput): { strokes: VariantStroke[]; factor: number } {
  const center = boundsCenter(bounds);
  const factor = pinchFactor(dist0, dist, scaleLimits(strokes, bounds, center, paper));
  const scaled = scaleStrokesAbout(strokes, center, { sx: factor, sy: factor });
  const halfW = ((bounds.maxX - bounds.minX) / 2) * factor;
  const halfH = ((bounds.maxY - bounds.minY) / 2) * factor;
  const scaledBounds = { minX: center.x - halfW, maxX: center.x + halfW, minY: center.y - halfH, maxY: center.y + halfH };
  const shift = shiftWithinPaper(scaledBounds, mid.x - mid0.x, mid.y - mid0.y, paper);
  if (!shift.dx && !shift.dy) return { strokes: scaled, factor };
  return {
    strokes: scaled.map((s) => ({ ...s, points: s.points.map((p) => ({ x: round1(p.x + shift.dx), y: round1(p.y + shift.dy) })) })),
    factor,
  };
}
