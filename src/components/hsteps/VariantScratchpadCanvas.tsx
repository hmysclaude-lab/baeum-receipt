import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowRight,
  Circle,
  CircleHelp,
  Copy,
  Diamond,
  Ellipsis,
  Eraser,
  File as FileIcon,
  FilePlus2,
  Grid3x3,
  Hand,
  Highlighter,
  ImageDown,
  Lock,
  LockOpen,
  Maximize2,
  Minimize2,
  Minus,
  MousePointer2,
  Palette,
  PenLine,
  PenTool,
  Redo2,
  Rows3,
  Square,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import type { VariantStroke, VariantStrokePoint } from '../../types/domain.ts';
import { SHEET_FULLSCREEN_MAX_CSS_W, SHEET_LOGICAL_W, SHEET_MAX_CSS_W, type SheetNote } from '../../lib/sheet/types.ts';
import { SHEET_V1, sheetGridTop, sheetStartPages } from '../../lib/sheet/v1.ts';
import { exportSheetPng } from '../../lib/sheet/exportPng.ts';
import { ExamSheet } from '../sheet/ExamSheet.tsx';
import {
  AUTO_SWITCH_TOOLS,
  ERASER_SIZE_DEFAULT,
  ERASER_SIZE_MAX,
  ERASER_SIZE_MIN,
  HIGHLIGHTER_ALPHA,
  HIGHLIGHTER_COLORS,
  HIGHLIGHTER_WIDTHS,
  HIGHLIGHTER_WIDTH_DEFAULT,
  MORE_TOOLS,
  PAD_TOOLS,
  PEN_COLORS,
  PEN_WIDTHS,
  PEN_WIDTH_DEFAULT,
  PRIMARY_TOOLS,
  RGB_HIGHLIGHTER_COLORS,
  RGB_HIGHLIGHTER_NAMES,
  RGB_KEYS,
  RGB_PEN_COLORS,
  RGB_PEN_NAMES,
  SHAPE_TOOLS,
  SHORTCUT_SHEET,
  STYLED_TOOLS,
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STEP,
  chordLetter,
  isTypingTarget,
  readInkMemory,
  rgbChannelOf,
  rgbKey,
  shortcutTool,
  widthPreviewHeight,
  writeInkMemory,
  type PadTool,
  type PaperMode,
} from '../../lib/scratchpad/atimathShortcuts.ts';
import {
  cloneHistoryOp,
  redoLiveHistoryOp,
  splitLongStroke,
  undoLiveHistoryOp,
  type LiveHistoryOp,
} from '../../lib/scratchpad/liveHistory.ts';
import { claimGesture, type GestureOwner } from '../../lib/scratchpad/gestureOwner.ts';
import { LIVE_MAX_POINTS_PER_STROKE } from '../../lib/live/protocol.ts';
import {
  CORNERS,
  LEGACY_HIGHLIGHTER_MAX_WIDTH,
  cornerAt,
  cornerPoint,
  oppositeCorner,
  pinchSelection,
  pointInBounds,
  requiresUniformScale,
  scaleFactorsFromDrag,
  scaleLimits,
  scaleStrokesAbout,
  selectionBox,
  type Bounds,
  type Corner,
  type Paper,
  type ScaleFactors,
  type ScaleLimits,
} from '../../lib/scratchpad/selectionTransform.ts';
import '../../styles/atimath-scratchpad.css';

export interface RemoteCursorPoint {
  from: string;
  by: 'student' | 'teacher';
  x: number;
  y: number;
}

export interface VariantScratchpadCanvasProps {
  strokes: VariantStroke[];
  onChange: (next: VariantStroke[]) => void;
  height?: number;
  disabled?: boolean;
  /** Co-writing mode: op-based undo/redo that only reverts my own operations without erasing remote strokes. */
  liveMode?: boolean;
  /** Returns false for strokes this user cannot erase, select, move, or edit (e.g. teacher strokes on student pad). */
  isStrokeEditable?: (stroke: VariantStroke) => boolean;
  /** Number of vertically stacked 1000×600 pages (default 1, max 20). */
  pages?: number;
  /** Adds one vertical page below the paper; renders the [종이 추가] button when provided. */
  onAddPage?: () => void;
  /** Other participants' pointers in normalized space (0..1000 × 0..pages*600). */
  remoteCursors?: RemoteCursorPoint[];
  /** Called with normalized pointer coordinates on pointer move/down. */
  onCursorMove?: (x: number, y: number) => void;
  /** Called when the pointer leaves the canvas. */
  onCursorLeave?: () => void;
  /** Initial pen color for this pad (takes precedence over remembered Reflect ink color, e.g. red for teachers). */
  defaultPenColor?: string;
  /** Read-only viewer mode (e.g. replay): hides editing toolbars while keeping paper/zoom/fullscreen. */
  readOnly?: boolean;
  /** Pen-only mode (Apple Pencil / S-Pen): when true, only pen/mouse draws and touch scrolls/pinches. */
  penOnly?: boolean;
  /** Called when pen-only mode changes via toolbar toggle or first stylus auto-detection. */
  onPenOnlyChange?: (next: boolean) => void;
  /** Accessible label override for the canvas. */
  ariaLabel?: string;
  /**
   * The item printed on the paper (src/lib/sheet, contract section 1). With it: 5:3 pages with one scale for x and
   * y, the item drawn under a transparent canvas and following zoom and pan, `height` ignored. Without it the pad
   * is exactly today's blank pad.
   */
  sheet?: SheetNote | null;
  /** File name without extension for 「그림으로 저장」. */
  exportName?: string;
}

/* Stored strokes live in a fixed 1000 × 600 space per page so every saved stroke renders the same at any canvas size. */
const NORM_W = 1000;
const NORM_H = 600;
const MAX_PAGES = 20;
const MAX_UNDO_DEPTH = 80;
const MIN_POINT_STEP = 1.6;
const PASTE_OFFSET = 20;
const TEXT_FONT_SIZE = 27;
const HANDLE_HIT_PX = 13;
const HANDLE_HIT_TOUCH_PX = 22;
const PINCH_SELECT_MARGIN_PX = 12;
const DOUBLE_TAP_MS = 350;
const DOUBLE_TAP_RADIUS_PX = 24;
const TAP_MOVE_SLOP_PX = 4;

type Pt = VariantStrokePoint;
type View = { zoom: number; panX: number; panY: number };
type DrawTool = VariantStroke['tool'];
type SelectCursor = null | 'nwse' | 'nesw' | 'move';

type Gesture =
  | { kind: 'pan'; id: number; cx0: number; cy0: number; panX0: number; panY0: number }
  | { kind: 'draw'; id: number; stroke: VariantStroke; origin: Pt }
  | { kind: 'erase'; id: number; last: Pt; hits: Set<string> }
  | {
      kind: 'move';
      id: number;
      start: Pt;
      cx0: number;
      cy0: number;
      dx: number;
      dy: number;
      bounds: Bounds;
      moved: boolean;
      tapTextId?: string;
    }
  | {
      kind: 'resize';
      id: number;
      corner: Corner;
      fixed: Pt;
      dragged: Pt;
      offset: Pt;
      lastRaw: Pt;
      shift: boolean;
      before: VariantStroke[];
      bounds: Bounds;
      limits: ScaleLimits;
      forceUniform: boolean;
      factors: ScaleFactors;
      preview: VariantStroke[];
    }
  | { kind: 'marquee'; id: number; start: Pt; current: Pt; additive: boolean; base: string[] }
  | { kind: 'pinch'; ids: [number, number]; z0: number; px: number; py: number; dist0: number }
  | {
      kind: 'pinch-select';
      ids: [number, number];
      before: VariantStroke[];
      bounds: Bounds;
      mid0: Pt;
      dist0: number;
      paper: Paper;
      factor: number;
      preview: VariantStroke[];
    };

interface TextEditorState {
  x: number;
  y: number;
  value: string;
  color: string;
  fontSize: number;
  editingId?: string;
  openedAt?: number;
}

/** Tab-wide object clipboard, so Ctrl+C on one problem's pad pastes into the next one. */
let padClipboard: VariantStroke[] = [];
/** The pad touched last answers editing chords while focus sits on the page body. */
let lastActivePad: string | null = null;
let padSeq = 0;

const TOOL_ICONS: Record<PadTool, typeof PenLine> = {
  hand: Hand,
  select: MousePointer2,
  rect: Square,
  diamond: Diamond,
  ellipse: Circle,
  arrow: ArrowRight,
  line: Minus,
  pen: PenLine,
  highlighter: Highlighter,
  text: Type,
  eraser: Eraser,
};

const PAPER_ITEMS: ReadonlyArray<{ id: PaperMode; label: string; icon: typeof PenLine }> = [
  { id: 'grid', label: '모눈', icon: Grid3x3 },
  { id: 'lined', label: '줄노트', icon: Rows3 },
  { id: 'blank', label: '백지', icon: FileIcon },
];

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const roundCoord = (n: number) => Math.round(n * 10) / 10;
const newId = () => `st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const isShapeTool = (tool: string) => tool === 'line' || tool === 'rect' || tool === 'diamond' || tool === 'ellipse' || tool === 'arrow';
const isLegacyHighlighter = (stroke: VariantStroke) => stroke.tool === 'highlighter' && stroke.width < LEGACY_HIGHLIGHTER_MAX_WIDTH;
const isPresetPenWidth = (width: number) => PEN_WIDTHS.some((item) => item.value === width);

/* ── Geometry (normalized space) ───────────────────────────────────────────────────────────── */

function strokeBounds(stroke: VariantStroke): Bounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of stroke.points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

function groupBounds(strokes: VariantStroke[]): Bounds | null {
  if (!strokes.length) return null;
  const out = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const s of strokes) {
    const b = strokeBounds(s);
    out.minX = Math.min(out.minX, b.minX);
    out.minY = Math.min(out.minY, b.minY);
    out.maxX = Math.max(out.maxX, b.maxX);
    out.maxY = Math.max(out.maxY, b.maxY);
  }
  return Number.isFinite(out.minX) ? out : null;
}

function segDist(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1);
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function polyDist(p: Pt, path: Pt[]): number {
  let best = Infinity;
  for (let i = 1; i < path.length; i++) best = Math.min(best, segDist(p, path[i - 1], path[i]));
  return best;
}

/** Stroke width in normalized units, as drawn (legacy highlighters were drawn 4.2× wider). */
function effectiveWidth(stroke: VariantStroke, ws: number): number {
  if (isLegacyHighlighter(stroke)) return Math.max(8 / ws, stroke.width * 4.2);
  return stroke.width;
}

function arrowHeadLength(stroke: VariantStroke, ws: number) {
  return Math.max(12, stroke.width * ws * 4) / ws;
}

/** Distance from p to the stroke's visible centre-line (0 inside a text box). */
function strokeDistance(p: Pt, stroke: VariantStroke, ws: number): number {
  const pts = stroke.points;
  if (!pts.length) return Infinity;
  if (stroke.tool === 'text') {
    const b = strokeBounds(stroke);
    return Math.hypot(Math.max(0, b.minX - p.x, p.x - b.maxX), Math.max(0, b.minY - p.y, p.y - b.maxY));
  }
  if (pts.length === 1) return Math.hypot(p.x - pts[0].x, p.y - pts[0].y);
  const first = pts[0];
  const last = pts[pts.length - 1];
  const minX = Math.min(first.x, last.x);
  const maxX = Math.max(first.x, last.x);
  const minY = Math.min(first.y, last.y);
  const maxY = Math.max(first.y, last.y);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  switch (stroke.tool) {
    case 'line':
      return segDist(p, first, last);
    case 'arrow': {
      const angle = Math.atan2(last.y - first.y, last.x - first.x);
      const len = arrowHeadLength(stroke, ws);
      const h1 = { x: last.x - len * Math.cos(angle - Math.PI / 6), y: last.y - len * Math.sin(angle - Math.PI / 6) };
      const h2 = { x: last.x - len * Math.cos(angle + Math.PI / 6), y: last.y - len * Math.sin(angle + Math.PI / 6) };
      return Math.min(segDist(p, first, last), segDist(p, last, h1), segDist(p, last, h2));
    }
    case 'rect':
      return polyDist(p, [
        { x: minX, y: minY },
        { x: maxX, y: minY },
        { x: maxX, y: maxY },
        { x: minX, y: maxY },
        { x: minX, y: minY },
      ]);
    case 'diamond':
      return polyDist(p, [
        { x: cx, y: minY },
        { x: maxX, y: cy },
        { x: cx, y: maxY },
        { x: minX, y: cy },
        { x: cx, y: minY },
      ]);
    case 'ellipse': {
      const rx = Math.max(1, (maxX - minX) / 2);
      const ry = Math.max(1, (maxY - minY) / 2);
      const steps = 48;
      const ring: Pt[] = [];
      for (let i = 0; i <= steps; i++) {
        const a = (2 * Math.PI * i) / steps;
        ring.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
      }
      return polyDist(p, ring);
    }
    default:
      return polyDist(p, pts);
  }
}

function eraserHits(
  strokes: VariantStroke[],
  from: Pt,
  to: Pt,
  radius: number,
  ws: number,
  skip: Set<string>,
  canEdit?: (stroke: VariantStroke) => boolean,
): string[] {
  const hits: string[] = [];
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const steps = Math.max(1, Math.ceil(dist / Math.max(2, radius * 0.45)));
  for (const s of strokes) {
    if (skip.has(s.id) || !s.points.length || (canEdit && !canEdit(s))) continue;
    const reach = radius + effectiveWidth(s, ws) / 2 + (s.tool === 'arrow' ? arrowHeadLength(s, ws) : 0);
    const b = strokeBounds(s);
    if (
      Math.max(from.x, to.x) < b.minX - reach ||
      Math.min(from.x, to.x) > b.maxX + reach ||
      Math.max(from.y, to.y) < b.minY - reach ||
      Math.min(from.y, to.y) > b.maxY + reach
    ) {
      continue;
    }
    const allowance = s.tool === 'text' ? 0 : effectiveWidth(s, ws) / 2;
    for (let i = 0; i <= steps; i++) {
      const r = i / steps;
      const sample = { x: from.x + (to.x - from.x) * r, y: from.y + (to.y - from.y) * r };
      if (strokeDistance(sample, s, ws) <= radius + allowance) {
        hits.push(s.id);
        break;
      }
    }
  }
  return hits;
}

function translateStroke(stroke: VariantStroke, dx: number, dy: number, id = stroke.id): VariantStroke {
  return {
    ...stroke,
    id,
    points: stroke.points.map((p) => ({ x: roundCoord(p.x + dx), y: roundCoord(p.y + dy) })),
  };
}

/* ── Painting (page CSS pixels; the caller applies the zoom/pan transform) ─────────────────── */

function drawPaper(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  paper: PaperMode,
  zoom: number,
  pageCount = 1,
  pageCssH = h,
) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  if (paper !== 'blank') {
    ctx.save();
    ctx.lineWidth = 1 / zoom;
    const vertical = (step: number) => {
      for (let x = step; x < w; x += step) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
    };
    const horizontal = (step: number, origin = step) => {
      for (let y = origin; y < h; y += step) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
    };
    if (paper === 'grid') {
      const minor = clamp(22 * zoom, 16, 34) / zoom;
      const major = minor * 4;
      ctx.setLineDash([1.5 / zoom, 3.5 / zoom]);
      ctx.strokeStyle = '#dde6f1';
      vertical(minor);
      horizontal(minor);
      ctx.setLineDash([]);
      ctx.strokeStyle = '#d6e0ed';
      vertical(major);
      horizontal(major);
    } else {
      ctx.strokeStyle = '#e7edf4';
      horizontal(34, 42);
    }
    ctx.restore();
  }
  if (pageCount > 1) {
    ctx.save();
    ctx.strokeStyle = '#b4c3d8';
    ctx.lineWidth = 1.25 / zoom;
    ctx.setLineDash([6 / zoom, 5 / zoom]);
    const fontPx = 11 / zoom;
    ctx.font = `700 ${fontPx}px sans-serif`;
    ctx.fillStyle = '#5c6b82';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    for (let p = 1; p < pageCount; p += 1) {
      const py = p * pageCssH;
      ctx.beginPath();
      ctx.moveTo(0, py);
      ctx.lineTo(w, py);
      ctx.stroke();
      ctx.fillText(`${p + 1}쪽`, w - 10 / zoom, py + 6 / zoom);
    }
    ctx.restore();
  }
}

/**
 * The paper of a sheet pad, drawn on the transparent canvas over the printed item (contract 1.1, section 2): no
 * fill (the paper is the sheet layer's), grid or ruled lines only from `sheetGridTop(h)` down, page-break lines
 * and 「N쪽」 only at page tops at or below the item. Every position is in paper units on a lattice that is the
 * same on every device; colours and dashes are those of `drawPaper`.
 */
function drawSheetRules(
  ctx: CanvasRenderingContext2D,
  paper: PaperMode,
  zoom: number,
  pageCount: number,
  unitPx: number,
  itemH: number,
) {
  const g = SHEET_V1.grid;
  const bottom = pageCount * SHEET_V1.pageH;
  const right = SHEET_V1.pageW * unitPx;
  const top = sheetGridTop(itemH);
  const across = (y: number) => {
    ctx.beginPath();
    ctx.moveTo(0, y * unitPx);
    ctx.lineTo(right, y * unitPx);
    ctx.stroke();
  };
  if (paper !== 'blank' && top < bottom) {
    ctx.save();
    ctx.lineWidth = 1 / zoom;
    if (paper === 'grid') {
      const minor = g.minorSteps.find((step) => step * unitPx * zoom >= g.minorMinPx) ?? g.minorSteps[g.minorSteps.length - 1];
      const vertical = (step: number) => {
        for (let x = step; x < SHEET_V1.pageW; x += step) {
          ctx.beginPath();
          ctx.moveTo(x * unitPx, top * unitPx);
          ctx.lineTo(x * unitPx, bottom * unitPx);
          ctx.stroke();
        }
      };
      const horizontal = (step: number) => {
        for (let y = top; y < bottom; y += step) across(y);
      };
      ctx.setLineDash([1.5 / zoom, 3.5 / zoom]);
      ctx.strokeStyle = '#dde6f1';
      vertical(minor);
      horizontal(minor);
      ctx.setLineDash([]);
      ctx.strokeStyle = '#d6e0ed';
      vertical(minor * g.majorEvery);
      horizontal(minor * g.majorEvery);
    } else {
      ctx.strokeStyle = '#e7edf4';
      for (let y = top + g.ruledStep; y < bottom; y += g.ruledStep) across(y);
    }
    ctx.restore();
  }
  if (pageCount > 1) {
    ctx.save();
    ctx.strokeStyle = '#b4c3d8';
    ctx.lineWidth = 1.25 / zoom;
    ctx.setLineDash([6 / zoom, 5 / zoom]);
    ctx.font = `700 ${11 / zoom}px sans-serif`;
    ctx.fillStyle = '#5c6b82';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    for (let p = 1; p < pageCount; p += 1) {
      const y = p * SHEET_V1.pageH;
      if (y < itemH) continue; // a page boundary inside the item is not drawn
      across(y);
      ctx.fillText(`${p + 1}쪽`, right - 10 / zoom, y * unitPx + 6 / zoom);
    }
    ctx.restore();
  }
}

/** Device pixels per CSS px of a sheet pad's canvas: a long paper never exceeds a browser's canvas limits (1.4-3). */
function sheetCanvasDpr(cssW: number, cssH: number): number {
  return Math.min(window.devicePixelRatio || 1, 3, 16000 / cssH, Math.sqrt(16_000_000 / (cssW * cssH)));
}

/**
 * What a finger moves when the view cannot (1.6): the fullscreen scroller, else the first ancestor that scrolls
 * vertically and has room to, else the window.
 */
function touchScroller(root: HTMLElement | null, fullscreen: boolean): HTMLElement | Window {
  if (!root) return window;
  if (fullscreen) {
    const inner = root.querySelector<HTMLElement>('.atx-pad-scroll');
    if (inner) return inner;
  }
  for (let el = root.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const overflowY = getComputedStyle(el).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1) return el;
  }
  return window;
}

const sheetPaperTransform = (v: View) => `translate(${v.panX}px, ${v.panY}px) scale(${v.zoom})`;

function drawStroke(
  ctx: CanvasRenderingContext2D,
  stroke: VariantStroke,
  sx: number,
  sy: number,
  minPx: number,
  fontFamily: string,
) {
  const pts = stroke.points;
  if (!pts.length) return;
  const ws = Math.sqrt(sx * sy);
  const toPx = (pt: Pt) => ({ x: pt.x * sx, y: pt.y * sy });
  const first = toPx(pts[0]);
  const last = toPx(pts[pts.length - 1]);

  ctx.save();
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (stroke.tool === 'text') {
    if (stroke.text) {
      const fontPx = (stroke.fontSize ?? TEXT_FONT_SIZE) * sy;
      const b = strokeBounds(stroke);
      ctx.font = `600 ${fontPx}px ${fontFamily}`;
      ctx.textBaseline = 'top';
      stroke.text.split('\n').forEach((line, i) => ctx.fillText(line, b.minX * sx, b.minY * sy + i * fontPx * 1.3));
    }
    ctx.restore();
    return;
  }

  const base = stroke.width * ws;
  if (isLegacyHighlighter(stroke)) {
    // Strokes saved before the Atimath palette keep their original look.
    ctx.globalAlpha = 0.28;
    ctx.globalCompositeOperation = 'multiply';
    ctx.lineWidth = Math.max(8, Math.max(1.2, base) * 4.2);
  } else if (stroke.tool === 'highlighter') {
    ctx.globalAlpha = HIGHLIGHTER_ALPHA;
    ctx.lineWidth = Math.max(minPx, base);
  } else {
    ctx.lineWidth = Math.max(isPresetPenWidth(stroke.width) ? minPx : 1.2, base);
  }

  const left = Math.min(first.x, last.x);
  const top = Math.min(first.y, last.y);
  const rw = Math.abs(last.x - first.x);
  const rh = Math.abs(last.y - first.y);

  switch (stroke.tool) {
    case 'line':
    case 'arrow': {
      ctx.beginPath();
      ctx.moveTo(first.x, first.y);
      ctx.lineTo(last.x, last.y);
      if (stroke.tool === 'arrow') {
        const angle = Math.atan2(last.y - first.y, last.x - first.x);
        const len = Math.max(12, ctx.lineWidth * 4);
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(last.x - len * Math.cos(angle - Math.PI / 6), last.y - len * Math.sin(angle - Math.PI / 6));
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(last.x - len * Math.cos(angle + Math.PI / 6), last.y - len * Math.sin(angle + Math.PI / 6));
      }
      ctx.stroke();
      ctx.restore();
      return;
    }
    case 'rect':
      ctx.strokeRect(left, top, rw, rh);
      ctx.restore();
      return;
    case 'diamond':
      ctx.beginPath();
      ctx.moveTo(left + rw / 2, top);
      ctx.lineTo(left + rw, top + rh / 2);
      ctx.lineTo(left + rw / 2, top + rh);
      ctx.lineTo(left, top + rh / 2);
      ctx.closePath();
      ctx.stroke();
      ctx.restore();
      return;
    case 'ellipse':
      ctx.beginPath();
      ctx.ellipse(left + rw / 2, top + rh / 2, Math.max(0.5, rw / 2), Math.max(0.5, rh / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      return;
    default:
      break;
  }

  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(first.x, first.y, ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  if (pts.length === 2) {
    ctx.lineTo(last.x, last.y);
  } else {
    for (let i = 1; i < pts.length - 1; i++) {
      const cur = toPx(pts[i]);
      const next = toPx(pts[i + 1]);
      ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + next.x) / 2, (cur.y + next.y) / 2);
    }
    ctx.lineTo(last.x, last.y);
  }
  ctx.stroke();
  ctx.restore();
}

/**
 * Selection box in normalized units using `selectionBox`, clamped inside the paper rim only when a handle would
 * otherwise sit off-canvas (e.g. a stroke scaled to the edge) so all 4 handles stay visible and grabbable.
 */
function visibleSelectionBox(
  b: Bounds,
  unitX: number,
  unitY: number,
  paper: Paper,
  largeHandles: boolean,
): Bounds {
  const raw = selectionBox(b, unitX, unitY);
  const insetX = (largeHandles ? 10 : 7) / unitX;
  const insetY = (largeHandles ? 10 : 7) / unitY;
  const loX = Math.min(insetX, paper.width / 2);
  const hiX = Math.max(loX, paper.width - insetX);
  const loY = Math.min(insetY, paper.height / 2);
  const hiY = Math.max(loY, paper.height - insetY);
  let minX = clamp(raw.minX, loX, hiX);
  let maxX = clamp(raw.maxX, minX, hiX);
  let minY = clamp(raw.minY, loY, hiY);
  let maxY = clamp(raw.maxY, minY, hiY);
  const minW = Math.min(18 / unitX, Math.max(0, hiX - loX));
  const minH = Math.min(18 / unitY, Math.max(0, hiY - loY));
  if (maxX - minX < minW) {
    if (minX + minW <= hiX) maxX = minX + minW;
    else minX = Math.max(loX, maxX - minW);
  }
  if (maxY - minY < minH) {
    if (minY + minH <= hiY) maxY = minY + minH;
    else minY = Math.max(loY, maxY - minH);
  }
  return { minX, minY, maxX, maxY };
}

function strokesChanged(before: readonly VariantStroke[], after: readonly VariantStroke[]): boolean {
  if (before.length !== after.length) return true;
  for (let i = 0; i < before.length; i++) {
    const a = before[i];
    const b = after[i];
    if (a.width !== b.width || a.fontSize !== b.fontSize || a.points.length !== b.points.length) return true;
    for (let j = 0; j < a.points.length; j++) {
      if (a.points[j].x !== b.points[j].x || a.points[j].y !== b.points[j].y) return true;
    }
  }
  return false;
}

function cornerCursor(corner: Corner): 'nwse' | 'nesw' {
  return corner === 'nw' || corner === 'se' ? 'nwse' : 'nesw';
}

function drawSelectionBox(
  ctx: CanvasRenderingContext2D,
  b: Bounds,
  sx: number,
  sy: number,
  zoom: number,
  paper: Paper,
  largeHandles: boolean,
  activeCorner: Corner | null = null,
) {
  const box = visibleSelectionBox(b, sx * zoom, sy * zoom, paper, largeHandles);
  const x = box.minX * sx;
  const y = box.minY * sy;
  const w = (box.maxX - box.minX) * sx;
  const h = (box.maxY - box.minY) * sy;
  const outerR = (largeHandles ? 9 : 6.5) / zoom;
  const innerR = (largeHandles ? 7 : 5) / zoom;
  ctx.save();
  ctx.strokeStyle = '#2f65d8';
  ctx.lineWidth = 1.5 / zoom;
  ctx.setLineDash([5 / zoom, 4 / zoom]);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineDash([]);
  for (const corner of CORNERS) {
    const pt = cornerPoint(box, corner);
    const hx = pt.x * sx;
    const hy = pt.y * sy;
    const isHot = activeCorner === corner;
    const oR = isHot ? outerR * 1.15 : outerR;
    const iR = isHot ? innerR * 1.15 : innerR;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(hx, hy, oR, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#2f65d8';
    ctx.lineWidth = 1.5 / zoom;
    ctx.stroke();
    ctx.fillStyle = isHot ? '#1d4ed8' : '#2f65d8';
    ctx.beginPath();
    ctx.arc(hx, hy, iR, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/* ── Component ─────────────────────────────────────────────────────────────────────────────── */

export function VariantScratchpadCanvas({
  strokes,
  onChange,
  height,
  disabled = false,
  liveMode = false,
  isStrokeEditable,
  pages,
  onAddPage,
  remoteCursors,
  onCursorMove,
  onCursorLeave,
  defaultPenColor,
  readOnly = false,
  penOnly,
  onPenOnlyChange,
  ariaLabel,
  sheet,
  exportName,
}: VariantScratchpadCanvasProps) {
  const memory = useState(readInkMemory)[0];
  const nonEditable = disabled || readOnly;
  const isControlledPenOnly = typeof penOnly === 'boolean';
  const [penOnlyState, setPenOnlyState] = useState<boolean>(() =>
    isControlledPenOnly ? penOnly : memory.penOnly ?? false,
  );
  const penOnlyActive = isControlledPenOnly ? penOnly : penOnlyState;
  const [tool, setTool] = useState<PadTool>('pen');
  const [penColor, setPenColor] = useState<string>(() => defaultPenColor ?? memory.penColor ?? PEN_COLORS[0]);
  const [highlighterColor, setHighlighterColor] = useState<string>(memory.highlighterColor ?? HIGHLIGHTER_COLORS[0]);
  const [penWidth, setPenWidth] = useState<number>(memory.penWidth ?? PEN_WIDTH_DEFAULT);
  const [highlighterWidth, setHighlighterWidth] = useState<number>(memory.highlighterWidth ?? HIGHLIGHTER_WIDTH_DEFAULT);
  const [eraserSize, setEraserSize] = useState<number>(memory.eraserSize ?? ERASER_SIZE_DEFAULT);
  const [paper, setPaper] = useState<PaperMode>(() => (sheet ? 'blank' : memory.paper ?? 'grid'));
  const [keepToolActive, setKeepToolActive] = useState(true);
  const [view, setView] = useState<View>({ zoom: 1, panX: 0, panY: 0 });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [history, setHistory] = useState({ undo: 0, redo: 0 });
  const [moreOpen, setMoreOpen] = useState(false);
  const [panel, setPanel] = useState<null | 'style' | 'eraser'>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const [gesturing, setGesturing] = useState(false);
  const [selectCursor, setSelectCursor] = useState<SelectCursor>(null);
  const [textEditor, setTextEditorState] = useState<TextEditorState | null>(null);
  const [fullscreen, setFullscreen] = useState<'off' | 'native' | 'fallback'>('off');
  const [stageSize, setStageSize] = useState({ w: 640, h: 400 });

  const padId = useRef(`pad${++padSeq}`).current;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  /* Sheet pads only (contract section 1): the paper layer that follows the view, the item inside it. */
  const sheetPaperRef = useRef<HTMLDivElement | null>(null);
  const sheetContentRef = useRef<HTMLDivElement | null>(null);
  const touchScrollRef = useRef<{ target: HTMLElement | Window; lastY: number } | null>(null);
  const exportingRef = useRef(false);

  const strokesRef = useRef<VariantStroke[]>(strokes);
  strokesRef.current = strokes;
  const undoRef = useRef<VariantStroke[][]>([]);
  const redoRef = useRef<VariantStroke[][]>([]);
  const liveUndoRef = useRef<LiveHistoryOp[]>([]);
  const liveRedoRef = useRef<LiveHistoryOp[]>([]);
  const gestureRef = useRef<Gesture | null>(null);
  const touchesRef = useRef(new Map<number, { x: number; y: number }>());
  const penDownRef = useRef(false);
  const hasSavedPenOnlyRef = useRef(typeof memory.penOnly === 'boolean');
  const penOnlyTouchedByUserRef = useRef(false);
  const penOnlyActiveRef = useRef(penOnlyActive);
  penOnlyActiveRef.current = penOnlyActive;
  const eraserCursorRef = useRef<Pt | null>(null);
  const hoverCornerRef = useRef<Corner | null>(null);
  const lastTextTapRef = useRef<{ id: string; x: number; y: number; at: number } | null>(null);
  const largeHandlesRef = useRef<boolean>(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false,
  );
  const textEditorRef = useRef<TextEditorState | null>(null);
  const fontFamilyRef = useRef('"Pretendard", "Noto Sans KR", sans-serif');
  const frameRef = useRef(0);

  const canEditStroke = useCallback(
    (stroke: VariantStroke) => (isStrokeEditable ? isStrokeEditable(stroke) : true),
    [isStrokeEditable],
  );
  const canEditStrokeRef = useRef(canEditStroke);
  canEditStrokeRef.current = canEditStroke;

  const setPenOnlyMode = useCallback(
    (next: boolean, source: 'user' | 'auto') => {
      if (source === 'user') penOnlyTouchedByUserRef.current = true;
      hasSavedPenOnlyRef.current = true;
      penOnlyActiveRef.current = next;
      writeInkMemory({ penOnly: next });
      if (!isControlledPenOnly) setPenOnlyState(next);
      onPenOnlyChange?.(next);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent<boolean>('baeum:scratchpad-pen-only', { detail: next }));
      }
    },
    [isControlledPenOnly, onPenOnlyChange],
  );

  useEffect(() => {
    if (isControlledPenOnly || typeof window === 'undefined') return;
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail;
      if (typeof detail === 'boolean') {
        hasSavedPenOnlyRef.current = true;
        penOnlyActiveRef.current = detail;
        setPenOnlyState(detail);
      }
    };
    window.addEventListener('baeum:scratchpad-pen-only', onSync);
    return () => window.removeEventListener('baeum:scratchpad-pen-only', onSync);
  }, [isControlledPenOnly]);

  const setTextEditor = (next: TextEditorState | null) => {
    textEditorRef.current = next;
    setTextEditorState(next);
  };

  /* Size: each page is a true 1000×600 space stacked downward; inline keeps the historical single-page height rule.
     A sheet pad shows true 5:3 pages, one scale for x and y, at most 560 px wide inline and 1000 px in fullscreen,
     with at least the pages its item and working room need (1.4-2). */
  const pageCount = sheet
    ? Math.min(MAX_PAGES, Math.max(Math.round(pages ?? 1) || 1, sheetStartPages(sheet.layout.h)))
    : Math.max(1, Math.min(MAX_PAGES, Math.round(pages ?? 1)));
  const totalNormH = NORM_H * pageCount;
  const isFull = fullscreen !== 'off';
  let cssW: number;
  let pageCssH: number;
  if (sheet) {
    const availW = Math.max(240, stageSize.w);
    cssW = isFull ? Math.floor(Math.min(availW, SHEET_FULLSCREEN_MAX_CSS_W)) : Math.min(availW, SHEET_MAX_CSS_W);
    pageCssH = cssW * 0.6;
  } else if (isFull) {
    const availW = Math.max(240, stageSize.w);
    const availH = Math.max(160, stageSize.h);
    cssW = Math.floor(Math.min(availW, availH * (NORM_W / NORM_H)));
    pageCssH = Math.floor(cssW * (NORM_H / NORM_W));
  } else {
    cssW = Math.max(240, stageSize.w);
    pageCssH = height ?? Math.max(300, Math.min(460, Math.round(cssW * (NORM_H / NORM_W))));
  }
  const cssH = pageCssH * pageCount;
  const sx = cssW / NORM_W;
  const sy = sheet ? sx : pageCssH / NORM_H;
  const ws = Math.sqrt(sx * sy);

  const clampView = useCallback(
    (v: View): View => {
      const zoom = clamp(v.zoom, ZOOM_MIN / 100, ZOOM_MAX / 100);
      const spanX = cssW - cssW * zoom;
      const spanY = cssH - cssH * zoom;
      return {
        zoom,
        panX: clamp(v.panX, Math.min(0, spanX), Math.max(0, spanX)),
        panY: clamp(v.panY, Math.min(0, spanY), Math.max(0, spanY)),
      };
    },
    [cssW, cssH],
  );
  const viewRef = useRef(view);
  viewRef.current = view;
  const applyView = (next: View) => {
    const v = clampView(next);
    viewRef.current = v;
    setView(v);
  };
  useEffect(() => {
    applyView(viewRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clampView]);

  /** What a new gesture does; `effectiveTool` also shows the hand while one pans. */
  const restingTool: PadTool = readOnly || spaceHeld ? 'hand' : tool;
  const effectiveTool: PadTool = panning ? 'hand' : restingTool;
  const highlighting = tool === 'highlighter';
  const color = highlighting ? highlighterColor : penColor;
  const width = highlighting ? highlighterWidth : penWidth;
  const editableLiveIds = new Set(strokes.filter(canEditStroke).map((s) => s.id));
  const selection = selectedIds.filter((id) => editableLiveIds.has(id));
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  const updateSelectCursor = useCallback((next: SelectCursor) => {
    setSelectCursor((prev) => (prev === next ? prev : next));
  }, []);

  useEffect(() => {
    if (effectiveTool !== 'select' || !selection.length) {
      hoverCornerRef.current = null;
      updateSelectCursor(null);
    }
  }, [effectiveTool, selection.length, updateSelectCursor]);

  /* ── Rendering ─────────────────────────────────────────────────────────────── */

  const renderNow = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = sheet ? sheetCanvasDpr(cssW, cssH) : Math.min(window.devicePixelRatio || 1, 3);
    const tw = Math.max(1, Math.round(cssW * dpr));
    const th = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== tw || canvas.height !== th) {
      canvas.width = tw;
      canvas.height = th;
    }
    const v = viewRef.current;
    const paperSize: Paper = { width: NORM_W, height: totalNormH };
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    if (!sheet) {
      ctx.fillStyle = '#e9eef5';
      ctx.fillRect(0, 0, cssW, cssH);
    }
    ctx.setTransform(dpr * v.zoom, 0, 0, dpr * v.zoom, dpr * v.panX, dpr * v.panY);
    if (sheet) {
      // A sheet pad's canvas is transparent: desk and paper are the DOM's, and the item layer gets the same
      // transform as the ink in the same frame (1.2).
      drawSheetRules(ctx, paper, v.zoom, pageCount, sx, sheet.layout.h);
      if (sheetPaperRef.current) sheetPaperRef.current.style.transform = sheetPaperTransform(v);
    } else {
      drawPaper(ctx, cssW, cssH, paper, v.zoom, pageCount, pageCssH);
    }

    const g = gestureRef.current;
    const erased = g?.kind === 'erase' ? g.hits : null;
    const moving = g?.kind === 'move' ? g : null;
    const previewById =
      g?.kind === 'resize' || g?.kind === 'pinch-select'
        ? new Map(g.preview.map((s) => [s.id, s] as const))
        : null;
    const selected = new Set(selectionRef.current);
    const editingId = textEditorRef.current?.editingId;
    const minPx = 1 / (dpr * v.zoom);
    const font = fontFamilyRef.current;
    for (const s of strokesRef.current) {
      if (erased?.has(s.id) || s.id === editingId) continue;
      const shown =
        previewById?.get(s.id) ??
        (moving && selected.has(s.id) ? translateStroke(s, moving.dx, moving.dy) : s);
      drawStroke(ctx, shown, sx, sy, minPx, font);
    }
    if (g?.kind === 'draw') drawStroke(ctx, g.stroke, sx, sy, minPx, font);

    if (selected.size && tool === 'select') {
      const picked = strokesRef.current
        .filter((s) => selected.has(s.id))
        .map((s) => previewById?.get(s.id) ?? s);
      const b = groupBounds(picked);
      if (b) {
        const dx = moving?.dx ?? 0;
        const dy = moving?.dy ?? 0;
        const activeCorner = g?.kind === 'resize' ? g.corner : hoverCornerRef.current;
        drawSelectionBox(
          ctx,
          { minX: b.minX + dx, maxX: b.maxX + dx, minY: b.minY + dy, maxY: b.maxY + dy },
          sx,
          sy,
          v.zoom,
          paperSize,
          largeHandlesRef.current,
          activeCorner,
        );
      }
    }
    if (g?.kind === 'marquee') {
      const x = Math.min(g.start.x, g.current.x) * sx;
      const y = Math.min(g.start.y, g.current.y) * sy;
      const w = Math.abs(g.current.x - g.start.x) * sx;
      const h = Math.abs(g.current.y - g.start.y) * sy;
      ctx.save();
      ctx.fillStyle = 'rgba(47, 101, 216, 0.08)';
      ctx.strokeStyle = '#2f65d8';
      ctx.lineWidth = 1 / v.zoom;
      ctx.setLineDash([4 / v.zoom, 3 / v.zoom]);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }
    const cursor = eraserCursorRef.current;
    if (cursor && tool === 'eraser' && !spaceHeld) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(cursor.x * sx, cursor.y * sy, eraserSize / 2 / v.zoom, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(47, 101, 216, 0.08)';
      ctx.strokeStyle = 'rgba(47, 101, 216, 0.6)';
      ctx.lineWidth = 1.25 / v.zoom;
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  };
  const renderRef = useRef(renderNow);
  renderRef.current = renderNow;
  const scheduleRender = () => {
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      renderRef.current();
    });
  };
  useEffect(() => {
    renderRef.current();
  });
  useEffect(() => () => cancelAnimationFrame(frameRef.current), []);

  /* Resize + DPR changes. */
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0) setStageSize((prev) => (prev.w === Math.floor(r.width) && prev.h === Math.floor(r.height) ? prev : { w: Math.floor(r.width), h: Math.floor(r.height) }));
    };
    measure();
    if (rootRef.current) {
      try {
        fontFamilyRef.current = getComputedStyle(rootRef.current).fontFamily || fontFamilyRef.current;
      } catch {
        /* keep default */
      }
    }
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* ── History ───────────────────────────────────────────────────────────────── */

  const syncHistory = () =>
    setHistory(
      liveMode
        ? { undo: liveUndoRef.current.length, redo: liveRedoRef.current.length }
        : { undo: undoRef.current.length, redo: redoRef.current.length },
    );
  const commit = (next: VariantStroke[], op?: LiveHistoryOp, record = true) => {
    if (record) {
      if (liveMode) {
        if (op) {
          liveUndoRef.current = [...liveUndoRef.current.slice(-(MAX_UNDO_DEPTH - 1)), cloneHistoryOp(op)];
          liveRedoRef.current = [];
        }
      } else {
        undoRef.current = [...undoRef.current.slice(-(MAX_UNDO_DEPTH - 1)), strokesRef.current];
        redoRef.current = [];
      }
    }
    strokesRef.current = next;
    onChange(next);
    syncHistory();
  };
  const undo = () => {
    if (nonEditable) return;
    if (liveMode) {
      if (!liveUndoRef.current.length) return;
      const entry = liveUndoRef.current[liveUndoRef.current.length - 1];
      liveUndoRef.current = liveUndoRef.current.slice(0, -1);
      liveRedoRef.current = [...liveRedoRef.current, entry];
      const next = undoLiveHistoryOp(strokesRef.current, entry, canEditStrokeRef.current);
      setSelectedIds([]);
      commit(next, undefined, false);
      return;
    }
    const current = strokesRef.current;
    let prev: VariantStroke[] | undefined;
    if (undoRef.current.length) {
      prev = undoRef.current[undoRef.current.length - 1];
      undoRef.current = undoRef.current.slice(0, -1);
    } else if (current.length) {
      prev = current.slice(0, -1); // strokes saved before this session: peel the newest one
    }
    if (!prev) return;
    redoRef.current = [...redoRef.current, current];
    setSelectedIds([]);
    commit(prev, undefined, false);
  };
  const redo = () => {
    if (nonEditable) return;
    if (liveMode) {
      if (!liveRedoRef.current.length) return;
      const entry = liveRedoRef.current[liveRedoRef.current.length - 1];
      liveRedoRef.current = liveRedoRef.current.slice(0, -1);
      liveUndoRef.current = [...liveUndoRef.current, entry];
      const next = redoLiveHistoryOp(strokesRef.current, entry, canEditStrokeRef.current);
      setSelectedIds([]);
      commit(next, undefined, false);
      return;
    }
    if (!redoRef.current.length) return;
    const next = redoRef.current[redoRef.current.length - 1];
    redoRef.current = redoRef.current.slice(0, -1);
    undoRef.current = [...undoRef.current, strokesRef.current];
    setSelectedIds([]);
    commit(next, undefined, false);
  };
  const clearAll = () => {
    if (nonEditable || !strokesRef.current.length) return;
    const removable = strokesRef.current.filter(canEditStrokeRef.current);
    if (!removable.length) return;
    const removeIds = new Set(removable.map((s) => s.id));
    setSelectedIds([]);
    commit(
      strokesRef.current.filter((s) => !removeIds.has(s.id)),
      { kind: 'erase', strokes: removable },
    );
  };

  /* ── Tools, colours, widths ────────────────────────────────────────────────── */

  const closePopovers = () => {
    setMoreOpen(false);
    setPanel(null);
    setHelpOpen(false);
  };

  const chooseTool = (next: PadTool) => {
    lastTextTapRef.current = null;
    if (next !== 'select') setSelectedIds([]);
    if (next !== tool && (next === 'eraser' || tool === 'eraser' || !STYLED_TOOLS.includes(next))) setPanel(null);
    setMoreOpen(false);
    if (next !== 'eraser') eraserCursorRef.current = null;
    setTool(next);
  };

  const pickColor = (value: string) => {
    if (highlighting) {
      setHighlighterColor(value);
      writeInkMemory({ highlighterColor: value });
    } else {
      setPenColor(value);
      if (!defaultPenColor) writeInkMemory({ penColor: value });
    }
  };
  const pickWidth = (value: number) => {
    if (highlighting) {
      setHighlighterWidth(value);
      writeInkMemory({ highlighterWidth: value });
    } else {
      setPenWidth(value);
      writeInkMemory({ penWidth: value });
    }
  };
  const pickPaper = (value: PaperMode) => {
    setPaper(value);
    // A sheet pad's choice is not remembered: a blank pad's remembered paper stays as it was (1.4-6).
    if (!sheet) writeInkMemory({ paper: value });
  };
  const pickEraserSize = (value: number) => {
    const size = clamp(Math.round(value), ERASER_SIZE_MIN, ERASER_SIZE_MAX);
    setEraserSize(size);
    writeInkMemory({ eraserSize: size });
  };

  /* ── Selection, clipboard ──────────────────────────────────────────────────── */

  const deleteSelection = () => {
    const ids = new Set(selectionRef.current);
    if (!ids.size || nonEditable) return;
    const removable = strokesRef.current.filter((s) => ids.has(s.id) && canEditStrokeRef.current(s));
    if (!removable.length) return;
    const removeIds = new Set(removable.map((s) => s.id));
    setSelectedIds([]);
    commit(
      strokesRef.current.filter((s) => !removeIds.has(s.id)),
      { kind: 'erase', strokes: removable },
    );
  };
  const copySelection = () => {
    const ids = new Set(selectionRef.current);
    const picked = strokesRef.current.filter((s) => ids.has(s.id));
    if (picked.length) padClipboard = picked.map((s) => ({ ...s, points: s.points.map((p) => ({ ...p })) }));
    return picked.length;
  };
  const pasteClipboard = () => {
    if (!padClipboard.length || nonEditable) return;
    const b = groupBounds(padClipboard);
    if (!b) return;
    const dx = clamp(PASTE_OFFSET, -b.minX, NORM_W - b.maxX);
    const dy = clamp(PASTE_OFFSET, -b.minY, totalNormH - b.maxY);
    const now = Date.now();
    const pasted = padClipboard.map((s) => {
      const moved = translateStroke(s, dx, dy, newId());
      const { author: _ignored, ...rest } = moved;
      return { ...rest, t0: now, t1: now };
    });
    // Repeated pastes cascade instead of stacking on one spot.
    padClipboard = pasted.map((s) => ({ ...s, points: s.points.map((p) => ({ ...p })) }));
    commit([...strokesRef.current, ...pasted], { kind: 'add', strokes: pasted });
    setTool('select');
    setSelectedIds(pasted.map((s) => s.id));
  };
  const duplicateSelection = () => {
    if (copySelection()) pasteClipboard();
  };

  /* ── Zoom / pan ────────────────────────────────────────────────────────────── */

  const zoomAt = (nextZoom: number, anchorX = cssW / 2, anchorY = cssH / 2) => {
    const v = viewRef.current;
    const z = clamp(nextZoom, ZOOM_MIN / 100, ZOOM_MAX / 100);
    const px = (anchorX - v.panX) / v.zoom;
    const py = (anchorY - v.panY) / v.zoom;
    applyView({ zoom: z, panX: anchorX - px * z, panY: anchorY - py * z });
  };
  const changeZoom = (deltaPercent: number) => {
    const current = Math.round(viewRef.current.zoom * 100);
    const snapped = Math.round((current + deltaPercent) / ZOOM_STEP) * ZOOM_STEP;
    zoomAt(snapped / 100);
  };
  const resetZoom = () => applyView({ zoom: 1, panX: 0, panY: 0 });

  /* ── Fullscreen ────────────────────────────────────────────────────────────── */

  useEffect(() => {
    const onChangeFs = () => {
      const active = document.fullscreenElement === rootRef.current;
      setFullscreen((prev) => (active ? 'native' : prev === 'native' ? 'off' : prev));
    };
    document.addEventListener('fullscreenchange', onChangeFs);
    return () => document.removeEventListener('fullscreenchange', onChangeFs);
  }, []);
  const toggleFullscreen = async () => {
    const root = rootRef.current;
    if (!root) return;
    if (fullscreen === 'native') {
      try {
        await document.exitFullscreen();
      } catch {
        setFullscreen('off');
      }
      return;
    }
    if (fullscreen === 'fallback') {
      setFullscreen('off');
      return;
    }
    if (typeof root.requestFullscreen === 'function') {
      try {
        await root.requestFullscreen({ navigationUI: 'hide' });
        setFullscreen('native');
        return;
      } catch {
        /* fall through to the CSS overlay (iOS Safari) */
      }
    }
    setFullscreen('fallback');
  };
  useEffect(() => {
    applyView({ zoom: 1, panX: 0, panY: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullscreen]);

  /* ── Pointer input ─────────────────────────────────────────────────────────── */

  const screenPoint = (clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return { x: clientX - (rect?.left ?? 0), y: clientY - (rect?.top ?? 0) };
  };
  const toNorm = (clientX: number, clientY: number, clampToPage = true): Pt => {
    const s = screenPoint(clientX, clientY);
    const v = viewRef.current;
    let x = (s.x - v.panX) / v.zoom / sx;
    let y = (s.y - v.panY) / v.zoom / sy;
    if (clampToPage) {
      x = clamp(x, 0, NORM_W);
      y = clamp(y, 0, totalNormH);
    }
    return { x: roundCoord(x), y: roundCoord(y) };
  };
  const hitTolerance = () => 12 / (ws * viewRef.current.zoom);
  const strokeAt = (p: Pt, editableOnly = false): VariantStroke | undefined => {
    const tol = hitTolerance();
    const list = strokesRef.current;
    for (let i = list.length - 1; i >= 0; i--) {
      const s = list[i];
      if (editableOnly && !canEditStrokeRef.current(s)) continue;
      if (strokeDistance(p, s, ws) <= tol + effectiveWidth(s, ws) / 2) return s;
    }
    return undefined;
  };
  const currentEditableSelection = (): { strokes: VariantStroke[]; bounds: Bounds; box: Bounds } | null => {
    if (!selectionRef.current.length) return null;
    const ids = new Set(selectionRef.current);
    const picked = strokesRef.current.filter((s) => ids.has(s.id) && canEditStrokeRef.current(s));
    const bounds = groupBounds(picked);
    if (!bounds) return null;
    const v = viewRef.current;
    const box = visibleSelectionBox(
      bounds,
      sx * v.zoom,
      sy * v.zoom,
      { width: NORM_W, height: totalNormH },
      largeHandlesRef.current,
    );
    return { strokes: picked, bounds, box };
  };

  const insideSelection = (p: Pt) => {
    const sel = currentEditableSelection();
    if (!sel) return false;
    return pointInBounds(p, sel.box);
  };

  const updateResizePreview = (g: Extract<Gesture, { kind: 'resize' }>, rawP: Pt, shift: boolean) => {
    g.lastRaw = rawP;
    g.shift = shift;
    const point = { x: rawP.x - g.offset.x, y: rawP.y - g.offset.y };
    const uniform = g.forceUniform || !shift;
    const factors = scaleFactorsFromDrag({
      fixed: g.fixed,
      dragged: g.dragged,
      point,
      uniform,
      limits: g.limits,
    });
    g.factors = factors;
    g.preview = scaleStrokesAbout(g.before, g.fixed, factors);
  };

  const commitSelectionTransform = (beforeSnapshot: readonly VariantStroke[], preview: readonly VariantStroke[]) => {
    const currentById = new Map(strokesRef.current.map((s) => [s.id, s] as const));
    const liveBefore: VariantStroke[] = [];
    const liveAfter: VariantStroke[] = [];
    const previewById = new Map(preview.map((s) => [s.id, s] as const));
    for (const orig of beforeSnapshot) {
      const cur = currentById.get(orig.id);
      const next = previewById.get(orig.id);
      if (!cur || !next || !canEditStrokeRef.current(cur)) continue;
      liveBefore.push(cur);
      liveAfter.push(next);
    }
    if (liveBefore.length && strokesChanged(liveBefore, liveAfter)) {
      const afterById = new Map(liveAfter.map((s) => [s.id, s] as const));
      commit(
        strokesRef.current.map((s) => afterById.get(s.id) ?? s),
        { kind: 'update', before: liveBefore, after: liveAfter },
      );
    } else {
      scheduleRender();
    }
  };

  const constrainShape = (toolId: DrawTool, origin: Pt, p: Pt, shift: boolean): Pt => {
    if (!shift) return p;
    const dxPx = (p.x - origin.x) * sx;
    const dyPx = (p.y - origin.y) * sy;
    if (toolId === 'line' || toolId === 'arrow') {
      const dist = Math.hypot(dxPx, dyPx);
      const a = Math.round(Math.atan2(dyPx, dxPx) / (Math.PI / 4)) * (Math.PI / 4);
      return {
        x: roundCoord(clamp(origin.x + (dist * Math.cos(a)) / sx, 0, NORM_W)),
        y: roundCoord(clamp(origin.y + (dist * Math.sin(a)) / sy, 0, totalNormH)),
      };
    }
    const side = Math.max(Math.abs(dxPx), Math.abs(dyPx));
    return {
      x: roundCoord(clamp(origin.x + (Math.sign(dxPx || 1) * side) / sx, 0, NORM_W)),
      y: roundCoord(clamp(origin.y + (Math.sign(dyPx || 1) * side) / sy, 0, totalNormH)),
    };
  };

  /** Drop an unfinished gesture without committing it (Esc, pointercancel, or a second finger turning into a pinch). */
  const openTextEditorForStroke = (hit: VariantStroke) => {
    const b = strokeBounds(hit);
    setTextEditor({
      x: b.minX,
      y: b.minY,
      value: hit.text ?? '',
      color: hit.color,
      fontSize: hit.fontSize ?? TEXT_FONT_SIZE,
      editingId: hit.id,
      openedAt: Date.now(),
    });
  };

  const abortGesture = () => {
    const prev = gestureRef.current;
    gestureRef.current = null;
    lastTextTapRef.current = null;
    if (sheet) touchScrollRef.current = null;
    if (prev && 'id' in prev) {
      const canvas = canvasRef.current;
      if (canvas?.hasPointerCapture(prev.id)) {
        try {
          canvas.releasePointerCapture(prev.id);
        } catch {
          /* ignore */
        }
      }
    }
    setPanning(false);
    setGesturing(false);
    hoverCornerRef.current = null;
    updateSelectCursor(null);
    scheduleRender();
  };

  const gestureOwner = (): GestureOwner | null => {
    const g = gestureRef.current;
    if (!g) return null;
    if (!('id' in g) || touchesRef.current.has(g.id)) return 'fingers';
    return penDownRef.current ? 'pen' : 'mouse';
  };

  const finishTextIfOpen = () => {
    if (textEditorRef.current) commitText();
  };

  /**
   * Sheet pads (1.6): a finger that moves the paper while the view cannot move (100 %, or the edge reached)
   * scrolls what holds the pad, so a tall sheet can be read and written on without leaving it.
   */
  const scrollWithFingers = (clientY: number, panYBefore: number) => {
    const s = touchScrollRef.current;
    if (!s) return;
    const dy = clientY - s.lastY;
    s.lastY = clientY;
    if (!dy || viewRef.current.panY !== panYBefore) return;
    s.target.scrollBy(0, -dy);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    lastActivePad = padId;
    const canvas = canvasRef.current;
    const wantsLargeHandles =
      e.pointerType === 'touch' ||
      e.pointerType === 'pen' ||
      (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
    if (largeHandlesRef.current !== wantsLargeHandles) {
      largeHandlesRef.current = wantsLargeHandles;
      scheduleRender();
    }

    if (e.pointerType === 'touch') {
      touchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (penDownRef.current) return; // palm resting while the stylus writes
      if (touchesRef.current.size === 2) {
        const [tA, tB] = [...touchesRef.current.entries()];
        abortGesture();
        e.preventDefault();
        const v = viewRef.current;
        // If select tool has an active selection and BOTH fingers land inside the selection box (+12px margin),
        // pinch scales/translates the selected strokes instead of zooming the canvas (also applies in pen-only mode).
        if (!nonEditable && effectiveTool === 'select' && selectionRef.current.length > 0) {
          const sel = currentEditableSelection();
          if (sel) {
            const unitX = sx * v.zoom;
            const unitY = sy * v.zoom;
            const marginX = PINCH_SELECT_MARGIN_PX / unitX;
            const marginY = PINCH_SELECT_MARGIN_PX / unitY;
            const hitBox: Bounds = {
              minX: sel.box.minX - marginX,
              minY: sel.box.minY - marginY,
              maxX: sel.box.maxX + marginX,
              maxY: sel.box.maxY + marginY,
            };
            const pA = toNorm(tA[1].x, tA[1].y, false);
            const pB = toNorm(tB[1].x, tB[1].y, false);
            if (pointInBounds(pA, hitBox) && pointInBounds(pB, hitBox)) {
              const mid0 = { x: (pA.x + pB.x) / 2, y: (pA.y + pB.y) / 2 };
              const dist0 = Math.max(1, Math.hypot(tA[1].x - tB[1].x, tA[1].y - tB[1].y));
              gestureRef.current = {
                kind: 'pinch-select',
                ids: [tA[0], tB[0]],
                before: sel.strokes,
                bounds: sel.bounds,
                mid0,
                dist0,
                paper: { width: NORM_W, height: totalNormH },
                factor: 1,
                preview: sel.strokes,
              };
              setGesturing(true);
              scheduleRender();
              return;
            }
          }
        }
        const mid = screenPoint((tA[1].x + tB[1].x) / 2, (tA[1].y + tB[1].y) / 2);
        gestureRef.current = {
          kind: 'pinch',
          ids: [tA[0], tB[0]],
          z0: v.zoom,
          px: (mid.x - v.panX) / v.zoom,
          py: (mid.y - v.panY) / v.zoom,
          dist0: Math.max(1, Math.hypot(tA[1].x - tB[1].x, tA[1].y - tB[1].y)),
        };
        if (sheet && !penOnlyActiveRef.current) {
          touchScrollRef.current = { target: touchScroller(rootRef.current, isFull), lastY: (tA[1].y + tB[1].y) / 2 };
        }
        return;
      }
      if (touchesRef.current.size > 2) return;
      if (penOnlyActiveRef.current) {
        // Pen-only mode: single finger scrolls the page/paper at 100% zoom and pans while zoomed in; never draws.
        if (viewRef.current.zoom > 1.01) {
          e.preventDefault();
          try {
            canvas?.setPointerCapture(e.pointerId);
          } catch {
            /* capture unsupported */
          }
          const v = viewRef.current;
          gestureRef.current = {
            kind: 'pan',
            id: e.pointerId,
            cx0: e.clientX,
            cy0: e.clientY,
            panX0: v.panX,
            panY0: v.panY,
          };
          setPanning(true);
        }
        return;
      }
    }
    canvas?.focus({ preventScroll: true });
    const claim = claimGesture(e.pointerType, gestureOwner());
    if (claim === 'ignore') return;
    if (claim === 'take-over') abortGesture(); // the hand was there first; the pen is what writes
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    finishTextIfOpen();
    if (panel || moreOpen || helpOpen) closePopovers();
    if (e.pointerType === 'pen') {
      penDownRef.current = true;
      if (
        !nonEditable &&
        !penOnlyActiveRef.current &&
        !hasSavedPenOnlyRef.current &&
        !penOnlyTouchedByUserRef.current &&
        !isControlledPenOnly
      ) {
        setPenOnlyMode(true, 'auto');
      }
    }
    try {
      canvas?.setPointerCapture(e.pointerId);
    } catch {
      /* capture unsupported */
    }

    let active: PadTool = restingTool;
    if (e.pointerType === 'mouse' && e.button === 1) active = 'hand';
    if (nonEditable && active !== 'hand') return;

    const p = toNorm(e.clientX, e.clientY);
    if (!nonEditable && onCursorMove) onCursorMove(p.x, p.y);

    if (active === 'hand') {
      const v = viewRef.current;
      gestureRef.current = { kind: 'pan', id: e.pointerId, cx0: e.clientX, cy0: e.clientY, panX0: v.panX, panY0: v.panY };
      if (sheet && e.pointerType === 'touch') touchScrollRef.current = { target: touchScroller(rootRef.current, isFull), lastY: e.clientY };
      setPanning(true);
      return;
    }

    if (active === 'select') {
      const rawP = toNorm(e.clientX, e.clientY, false);
      const sel = currentEditableSelection();
      if (sel) {
        const v = viewRef.current;
        const hitPx = e.pointerType === 'touch' ? HANDLE_HIT_TOUCH_PX : HANDLE_HIT_PX;
        const hitCorner = cornerAt(sel.box, rawP, hitPx / (sx * v.zoom), hitPx / (sy * v.zoom));
        if (hitCorner) {
          lastTextTapRef.current = null;
          const fixed = cornerPoint(sel.bounds, oppositeCorner(hitCorner));
          const dragged = cornerPoint(sel.bounds, hitCorner);
          const limits = scaleLimits(sel.strokes, sel.bounds, fixed, { width: NORM_W, height: totalNormH });
          gestureRef.current = {
            kind: 'resize',
            id: e.pointerId,
            corner: hitCorner,
            fixed,
            dragged,
            offset: { x: rawP.x - dragged.x, y: rawP.y - dragged.y },
            lastRaw: rawP,
            shift: e.shiftKey,
            before: sel.strokes,
            bounds: sel.bounds,
            limits,
            forceUniform: requiresUniformScale(sel.strokes),
            factors: { sx: 1, sy: 1 },
            preview: sel.strokes,
          };
          hoverCornerRef.current = hitCorner;
          setGesturing(true);
          updateSelectCursor(cornerCursor(hitCorner));
          scheduleRender();
          return;
        }
      }

      const hit = strokeAt(p, true);
      const current = selectionRef.current;
      if (hit && e.shiftKey) {
        lastTextTapRef.current = null;
        setSelectedIds(current.includes(hit.id) ? current.filter((id) => id !== hit.id) : [...current, hit.id]);
        return;
      }
      let ids = current;
      if (hit && !current.includes(hit.id)) ids = [hit.id];
      else if (!hit && !insideSelection(rawP)) ids = [];
      if (ids.length) {
        selectionRef.current = ids;
        setSelectedIds(ids);
        const set = new Set(ids);
        const b = groupBounds(strokesRef.current.filter((s) => set.has(s.id) && canEditStrokeRef.current(s)));
        if (b) {
          gestureRef.current = {
            kind: 'move',
            id: e.pointerId,
            start: rawP,
            cx0: e.clientX,
            cy0: e.clientY,
            dx: 0,
            dy: 0,
            bounds: b,
            moved: false,
            tapTextId: hit?.tool === 'text' ? hit.id : undefined,
          };
          setGesturing(true);
          updateSelectCursor('move');
        }
      } else {
        lastTextTapRef.current = null;
        setSelectedIds([]);
        gestureRef.current = { kind: 'marquee', id: e.pointerId, start: p, current: p, additive: e.shiftKey, base: e.shiftKey ? current : [] };
        setGesturing(true);
        updateSelectCursor(null);
      }
      scheduleRender();
      return;
    }

    if (active === 'text') {
      const hit = strokeAt(p, true);
      const openedAt = Date.now();
      if (hit?.tool === 'text') {
        const b = strokeBounds(hit);
        setTextEditor({ x: b.minX, y: b.minY, value: hit.text ?? '', color: hit.color, fontSize: hit.fontSize ?? TEXT_FONT_SIZE, editingId: hit.id, openedAt });
      } else {
        setTextEditor({ x: p.x, y: p.y, value: '', color: penColor, fontSize: TEXT_FONT_SIZE, openedAt });
      }
      try {
        canvas?.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      return;
    }

    if (active === 'eraser') {
      const radius = eraserSize / 2 / (ws * viewRef.current.zoom);
      const hits = new Set(eraserHits(strokesRef.current, p, p, radius, ws, new Set(), canEditStrokeRef.current));
      eraserCursorRef.current = p;
      gestureRef.current = { kind: 'erase', id: e.pointerId, last: p, hits };
      scheduleRender();
      return;
    }

    const drawTool = active as DrawTool;
    const strokeColor = drawTool === 'highlighter' ? highlighterColor : penColor;
    const strokeWidth = drawTool === 'highlighter' ? highlighterWidth : penWidth;
    const now = Date.now();
    gestureRef.current = {
      kind: 'draw',
      id: e.pointerId,
      origin: p,
      stroke: { id: newId(), tool: drawTool, color: strokeColor, width: strokeWidth, points: isShapeTool(drawTool) ? [p, p] : [p], t0: now, t1: now },
    };
    scheduleRender();
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'touch' && touchesRef.current.has(e.pointerId)) {
      touchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (
      !nonEditable &&
      onCursorMove &&
      gestureRef.current?.kind !== 'pinch' &&
      gestureRef.current?.kind !== 'pinch-select' &&
      !(e.pointerType === 'touch' && penOnlyActiveRef.current)
    ) {
      const cp = toNorm(e.clientX, e.clientY, true);
      onCursorMove(cp.x, cp.y);
    }
    const g = gestureRef.current;
    if (!g) {
      if (tool === 'eraser' && !nonEditable && e.pointerType !== 'touch') {
        eraserCursorRef.current = toNorm(e.clientX, e.clientY, false);
        scheduleRender();
      } else if (effectiveTool === 'select' && !nonEditable && e.pointerType !== 'touch') {
        const sel = currentEditableSelection();
        if (sel) {
          const v = viewRef.current;
          const rawP = toNorm(e.clientX, e.clientY, false);
          const hc = cornerAt(sel.box, rawP, HANDLE_HIT_PX / (sx * v.zoom), HANDLE_HIT_PX / (sy * v.zoom));
          if (hoverCornerRef.current !== hc) {
            hoverCornerRef.current = hc;
            scheduleRender();
          }
          if (hc) updateSelectCursor(cornerCursor(hc));
          else if (pointInBounds(rawP, sel.box)) updateSelectCursor('move');
          else updateSelectCursor(null);
        } else {
          if (hoverCornerRef.current !== null) {
            hoverCornerRef.current = null;
            scheduleRender();
          }
          updateSelectCursor(null);
        }
      }
      return;
    }
    if (g.kind === 'pinch') {
      if (!g.ids.includes(e.pointerId)) return;
      const a = touchesRef.current.get(g.ids[0]);
      const b = touchesRef.current.get(g.ids[1]);
      if (!a || !b) return;
      e.preventDefault();
      const z = clamp((g.z0 * Math.hypot(a.x - b.x, a.y - b.y)) / g.dist0, ZOOM_MIN / 100, ZOOM_MAX / 100);
      const mid = screenPoint((a.x + b.x) / 2, (a.y + b.y) / 2);
      const panYBefore = viewRef.current.panY;
      applyView({ zoom: z, panX: mid.x - g.px * z, panY: mid.y - g.py * z });
      if (sheet) scrollWithFingers((a.y + b.y) / 2, panYBefore);
      return;
    }
    if (g.kind === 'pinch-select') {
      if (!g.ids.includes(e.pointerId)) return;
      const a = touchesRef.current.get(g.ids[0]);
      const b = touchesRef.current.get(g.ids[1]);
      if (!a || !b) return;
      e.preventDefault();
      const pA = toNorm(a.x, a.y, false);
      const pB = toNorm(b.x, b.y, false);
      const mid = { x: (pA.x + pB.x) / 2, y: (pA.y + pB.y) / 2 };
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const res = pinchSelection({
        strokes: g.before,
        bounds: g.bounds,
        mid0: g.mid0,
        mid,
        dist0: g.dist0,
        dist,
        paper: g.paper,
      });
      g.factor = res.factor;
      g.preview = res.strokes;
      scheduleRender();
      return;
    }
    if (g.id !== e.pointerId) return;
    e.preventDefault();

    if (g.kind === 'pan') {
      const v = viewRef.current;
      applyView({ zoom: v.zoom, panX: g.panX0 + (e.clientX - g.cx0), panY: g.panY0 + (e.clientY - g.cy0) });
      if (sheet && e.pointerType === 'touch') scrollWithFingers(e.clientY, v.panY);
      return;
    }
    if (g.kind === 'resize') {
      const rawP = toNorm(e.clientX, e.clientY, false);
      updateResizePreview(g, rawP, e.shiftKey);
      scheduleRender();
      return;
    }
    if (g.kind === 'move') {
      if (!g.moved && e.pointerType !== 'mouse' && Math.hypot(e.clientX - g.cx0, e.clientY - g.cy0) <= TAP_MOVE_SLOP_PX) {
        return;
      }
      const p = toNorm(e.clientX, e.clientY, false);
      g.dx = roundCoord(clamp(p.x - g.start.x, -g.bounds.minX, NORM_W - g.bounds.maxX));
      g.dy = roundCoord(clamp(p.y - g.start.y, -g.bounds.minY, totalNormH - g.bounds.maxY));
      g.moved = g.moved || g.dx !== 0 || g.dy !== 0;
      if (g.moved) lastTextTapRef.current = null;
      scheduleRender();
      return;
    }
    if (g.kind === 'marquee') {
      g.current = toNorm(e.clientX, e.clientY);
      scheduleRender();
      return;
    }
    if (g.kind === 'erase') {
      const radius = eraserSize / 2 / (ws * viewRef.current.zoom);
      const p = toNorm(e.clientX, e.clientY);
      for (const id of eraserHits(strokesRef.current, g.last, p, radius, ws, g.hits, canEditStrokeRef.current)) g.hits.add(id);
      g.last = p;
      eraserCursorRef.current = p;
      scheduleRender();
      return;
    }
    if (g.kind === 'draw') {
      const s = g.stroke;
      if (isShapeTool(s.tool)) {
        s.points = [g.origin, constrainShape(s.tool, g.origin, toNorm(e.clientX, e.clientY), e.shiftKey)];
      } else {
        const native = e.nativeEvent as PointerEvent & { getCoalescedEvents?: () => PointerEvent[] };
        let samples: PointerEvent[] = [];
        try {
          samples = native.getCoalescedEvents?.() ?? [];
        } catch {
          samples = [];
        }
        if (!samples.length) samples = [native];
        for (const sample of samples) {
          const p = toNorm(sample.clientX, sample.clientY);
          const last = s.points[s.points.length - 1];
          if (Math.hypot(p.x - last.x, p.y - last.y) * ws * viewRef.current.zoom >= MIN_POINT_STEP) s.points.push(p);
        }
      }
      scheduleRender();
    }
  };

  const onPointerEnd = (e: ReactPointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    if (e.pointerType === 'touch') touchesRef.current.delete(e.pointerId);
    if (e.pointerType === 'pen') penDownRef.current = false;
    const g = gestureRef.current;
    if (!g) return;
    if (g.kind === 'pinch') {
      if (g.ids.includes(e.pointerId)) {
        gestureRef.current = null;
        if (sheet) touchScrollRef.current = null;
      }
      return;
    }
    if (g.kind === 'pinch-select') {
      if (!g.ids.includes(e.pointerId)) return;
      gestureRef.current = null;
      setGesturing(false);
      if (!cancelled) {
        commitSelectionTransform(g.before, g.preview);
      } else {
        scheduleRender();
      }
      return;
    }
    if (g.id !== e.pointerId) return;
    gestureRef.current = null;
    setGesturing(false);
    const canvas = canvasRef.current;
    if (canvas?.hasPointerCapture(e.pointerId)) {
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }

    if (g.kind === 'pan') {
      if (sheet) touchScrollRef.current = null;
      setPanning(false);
      return;
    }
    if (g.kind === 'resize') {
      hoverCornerRef.current = null;
      updateSelectCursor(null);
      if (!cancelled && (g.factors.sx !== 1 || g.factors.sy !== 1)) {
        commitSelectionTransform(g.before, g.preview);
      } else {
        scheduleRender();
      }
      return;
    }
    if (g.kind === 'move') {
      if (!cancelled && g.moved) {
        lastTextTapRef.current = null;
        const ids = new Set(selectionRef.current);
        const before = strokesRef.current.filter((s) => ids.has(s.id) && canEditStrokeRef.current(s));
        if (before.length) {
          const after = before.map((s) => translateStroke(s, g.dx, g.dy));
          const afterById = new Map(after.map((s) => [s.id, s] as const));
          commit(
            strokesRef.current.map((s) => afterById.get(s.id) ?? s),
            { kind: 'update', before, after },
          );
        } else {
          scheduleRender();
        }
      } else {
        if (!cancelled && e.pointerType !== 'mouse' && g.tapTextId) {
          const now = Date.now();
          const prev = lastTextTapRef.current;
          if (
            prev &&
            prev.id === g.tapTextId &&
            now - prev.at <= DOUBLE_TAP_MS &&
            Math.hypot(e.clientX - prev.x, e.clientY - prev.y) <= DOUBLE_TAP_RADIUS_PX
          ) {
            lastTextTapRef.current = null;
            const targetStroke = strokesRef.current.find((s) => s.id === g.tapTextId && s.tool === 'text' && canEditStrokeRef.current(s));
            if (targetStroke) openTextEditorForStroke(targetStroke);
          } else {
            lastTextTapRef.current = { id: g.tapTextId, x: e.clientX, y: e.clientY, at: now };
          }
        } else {
          lastTextTapRef.current = null;
        }
        scheduleRender();
      }
      return;
    }
    if (g.kind === 'marquee') {
      const rect = {
        minX: Math.min(g.start.x, g.current.x),
        maxX: Math.max(g.start.x, g.current.x),
        minY: Math.min(g.start.y, g.current.y),
        maxY: Math.max(g.start.y, g.current.y),
      };
      if (!cancelled && (rect.maxX - rect.minX > 1 || rect.maxY - rect.minY > 1)) {
        const inside = strokesRef.current
          .filter((s) => {
            if (!canEditStrokeRef.current(s)) return false;
            const b = strokeBounds(s);
            return !(b.maxX < rect.minX || b.minX > rect.maxX || b.maxY < rect.minY || b.minY > rect.maxY);
          })
          .map((s) => s.id);
        setSelectedIds([...new Set([...g.base, ...inside])]);
      }
      scheduleRender();
      return;
    }
    if (g.kind === 'erase') {
      if (e.pointerType === 'touch') eraserCursorRef.current = null;
      if (!cancelled && g.hits.size) {
        const erasedStrokes = strokesRef.current.filter((s) => g.hits.has(s.id) && canEditStrokeRef.current(s));
        if (erasedStrokes.length) {
          const removeIds = new Set(erasedStrokes.map((s) => s.id));
          commit(
            strokesRef.current.filter((s) => !removeIds.has(s.id)),
            { kind: 'erase', strokes: erasedStrokes },
          );
          if (!keepToolActive) chooseTool('pen');
        } else {
          scheduleRender();
        }
      } else {
        scheduleRender();
      }
      return;
    }
    if (g.kind === 'draw') {
      const s = g.stroke;
      if (cancelled || !s.points.length) {
        scheduleRender();
        return;
      }
      if (isShapeTool(s.tool)) {
        const [a, b] = [s.points[0], s.points[s.points.length - 1]];
        if (Math.hypot((b.x - a.x) * sx, (b.y - a.y) * sy) < 3) {
          scheduleRender();
          return;
        }
      }
      const now = Date.now();
      const stamped: VariantStroke = { ...s, t0: s.t0 ?? now, t1: Math.max(s.t0 ?? now, now) };
      const pieces = liveMode ? splitLongStroke(stamped, LIVE_MAX_POINTS_PER_STROKE, newId) : [stamped];
      commit([...strokesRef.current, ...pieces], { kind: 'add', strokes: pieces });
      if (!keepToolActive && AUTO_SWITCH_TOOLS.includes(stamped.tool as PadTool) && SHAPE_TOOLS.includes(stamped.tool as PadTool)) {
        setTool('select');
        setPanel(null);
        setSelectedIds([stamped.id]);
      }
    }
  };

  const onPointerLeave = () => {
    onCursorLeave?.();
    if (!gestureRef.current) {
      let dirty = false;
      if (eraserCursorRef.current) {
        eraserCursorRef.current = null;
        dirty = true;
      }
      if (hoverCornerRef.current !== null) {
        hoverCornerRef.current = null;
        dirty = true;
      }
      updateSelectCursor(null);
      if (dirty) scheduleRender();
    }
  };

  const onCanvasDoubleClick = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (nonEditable || effectiveTool !== 'select') return;
    const rawP = toNorm(e.clientX, e.clientY, false);
    const sel = currentEditableSelection();
    if (sel) {
      const v = viewRef.current;
      if (cornerAt(sel.box, rawP, HANDLE_HIT_PX / (sx * v.zoom), HANDLE_HIT_PX / (sy * v.zoom))) return;
    }
    const hit = strokeAt(toNorm(e.clientX, e.clientY), true);
    if (hit?.tool === 'text') {
      if (textEditorRef.current?.editingId === hit.id) return;
      lastTextTapRef.current = null;
      openTextEditorForStroke(hit);
    }
  };

  /* Ctrl/⌘ + wheel (and trackpad pinch) zooms at the cursor; a plain wheel pans only while zoomed in. */
  const wheelRef = useRef<(e: WheelEvent) => void>(() => undefined);
  wheelRef.current = (e: WheelEvent) => {
    const v = viewRef.current;
    const s = screenPoint(e.clientX, e.clientY);
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      zoomAt(v.zoom * Math.exp(-e.deltaY * 0.0022), s.x, s.y);
      return;
    }
    if (v.zoom > 1) {
      const next = clampView({ zoom: v.zoom, panX: v.panX - e.deltaX, panY: v.panY - e.deltaY });
      if (next.panX !== v.panX || next.panY !== v.panY) {
        e.preventDefault();
        applyView(next);
      }
    }
  };
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const handler = (e: WheelEvent) => wheelRef.current(e);
    canvas.addEventListener('wheel', handler, { passive: false });
    return () => canvas.removeEventListener('wheel', handler);
  }, []);

  /* iPadOS Safari / mobile touch coordination for pen-only mode:
     prevent browser scroll/zoom for stylus touches, 2-finger pinch, zoomed pan, or when pen-only is off;
     leave 1-finger direct touch at 100% zoom uncancelled so native page/paper scroll stays smooth. */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const handleTouch = (event: TouchEvent) => {
      if (!penOnlyActiveRef.current || viewRef.current.zoom > 1.01) {
        if (event.cancelable) event.preventDefault();
        return;
      }
      if (event.touches.length >= 2) {
        if (event.cancelable) event.preventDefault();
        return;
      }
      for (let i = 0; i < event.touches.length; i++) {
        const touch = event.touches[i] as Touch & { touchType?: string };
        if (touch.touchType === 'stylus') {
          if (event.cancelable) event.preventDefault();
          return;
        }
      }
    };
    canvas.addEventListener('touchstart', handleTouch, { passive: false });
    canvas.addEventListener('touchmove', handleTouch, { passive: false });
    return () => {
      canvas.removeEventListener('touchstart', handleTouch);
      canvas.removeEventListener('touchmove', handleTouch);
    };
  }, []);

  /* ── Text editor ───────────────────────────────────────────────────────────── */

  function commitText() {
    const state = textEditorRef.current;
    if (!state) return;
    setTextEditor(null);
    const value = state.value.replace(/\s+$/, '');
    const existing = state.editingId ? strokesRef.current.find((s) => s.id === state.editingId) : undefined;
    if (existing && !canEditStrokeRef.current(existing)) return;
    if (!value.trim()) {
      if (existing) {
        commit(
          strokesRef.current.filter((s) => s.id !== existing.id),
          { kind: 'erase', strokes: [existing] },
        );
      }
      return;
    }
    if (existing && existing.text === value) return;
    const ctx = canvasRef.current?.getContext('2d');
    const fontPx = state.fontSize * sy;
    const lines = value.split('\n');
    let maxW = 0;
    if (ctx) {
      ctx.save();
      ctx.font = `600 ${fontPx}px ${fontFamilyRef.current}`;
      for (const line of lines) maxW = Math.max(maxW, ctx.measureText(line || ' ').width);
      ctx.restore();
    } else {
      maxW = Math.max(...lines.map((l) => l.length)) * fontPx * 0.6;
    }
    const w = maxW / sx;
    const h = lines.length * state.fontSize * 1.3;
    const x = clamp(state.x, 0, Math.max(0, NORM_W - w));
    const y = clamp(state.y, 0, Math.max(0, totalNormH - h));
    const now = Date.now();
    const stroke: VariantStroke = {
      id: existing?.id ?? newId(),
      tool: 'text',
      color: state.color,
      width: 1,
      points: [
        { x: roundCoord(x), y: roundCoord(y) },
        { x: roundCoord(x + w), y: roundCoord(y + h) },
      ],
      text: value,
      fontSize: state.fontSize,
      ...(existing
        ? { author: existing.author, t0: existing.t0, t1: existing.t1 }
        : { t0: state.openedAt ?? now, t1: now }),
    };
    if (existing) {
      commit(
        strokesRef.current.map((s) => (s.id === existing.id ? stroke : s)),
        { kind: 'update', before: [existing], after: [stroke] },
      );
    } else {
      commit([...strokesRef.current, stroke], { kind: 'add', strokes: [stroke] });
    }
  }
  useEffect(() => {
    if (!textEditor) return;
    const frame = requestAnimationFrame(() => textAreaRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [textEditor?.x, textEditor?.y, textEditor?.editingId]);

  /* ── Keyboard (window capture, scoped to this pad) ─────────────────────────── */

  const keyRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyRef.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    // Active resize / pinch-select / move gestures always answer Shift and Escape regardless of focus target.
    const activeGesture = gestureRef.current;
    if (activeGesture) {
      if (e.key === 'Shift' && activeGesture.kind === 'resize') {
        if (!activeGesture.shift) {
          updateResizePreview(activeGesture, activeGesture.lastRaw, true);
          scheduleRender();
        }
        return;
      }
      if (e.key === 'Escape' && (activeGesture.kind === 'resize' || activeGesture.kind === 'pinch-select' || activeGesture.kind === 'move')) {
        e.preventDefault();
        e.stopPropagation();
        abortGesture();
        return;
      }
    }
    const root = rootRef.current;
    const target = e.target as HTMLElement | null;
    if (!root || !target) return;
    const inside = root.contains(target);
    const onBody = target === document.body || target === document.documentElement;
    const visible = root.getClientRects().length > 0;
    const cmd = e.metaKey || e.ctrlKey;
    const letter = chordLetter(e);
    // Outside the pad only the last-touched visible pad answers, and only to editing chords, so plain letters and
    // Space keep their normal meaning on the rest of the page.
    const outsideChord = (cmd && ['c', 'v', 'z', 'y'].includes(letter)) || e.key === 'Delete' || e.key === 'Backspace';
    if (!inside && !(outsideChord && onBody && lastActivePad === padId && visible)) return;
    if (isTypingTarget(e)) return;

    if (e.code === 'Space' && !cmd && !e.altKey) {
      if (target.closest('button')) return; // Space still presses a focused toolbar button
      e.preventDefault();
      if (!e.repeat) setSpaceHeld(true);
      return;
    }
    if (cmd && letter === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (cmd && letter === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if (nonEditable) {
      if (e.key === 'Escape' && fullscreen === 'fallback') {
        e.preventDefault();
        setFullscreen('off');
      }
      return;
    }
    if (cmd && letter === 'a') {
      const selectable = strokesRef.current.filter(canEditStrokeRef.current).map((s) => s.id);
      if (!selectable.length) return;
      e.preventDefault();
      setTool('select');
      setSelectedIds(selectable);
      return;
    }
    if (cmd && letter === 'c') {
      if (!selectionRef.current.length) return;
      e.preventDefault();
      copySelection();
      return;
    }
    if (cmd && letter === 'x') {
      if (!selectionRef.current.length) return;
      e.preventDefault();
      copySelection();
      deleteSelection();
      return;
    }
    if (cmd && letter === 'v') {
      if (!padClipboard.length) return;
      e.preventDefault();
      pasteClipboard();
      return;
    }
    if (cmd && letter === 'd') {
      if (!selectionRef.current.length) return;
      e.preventDefault();
      duplicateSelection();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (!selectionRef.current.length) return;
      e.preventDefault();
      deleteSelection();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const somethingOpen = moreOpen || panel !== null || helpOpen || mobileOpen || selectionRef.current.length > 0 || Boolean(textEditorRef.current);
      if (textEditorRef.current) setTextEditor(null);
      closePopovers();
      setMobileOpen(false);
      if (!somethingOpen && tool === 'hand' && fullscreen === 'fallback') {
        setFullscreen('off');
        return;
      }
      chooseTool('hand');
      return;
    }
    if (cmd || e.altKey) return;
    if (e.key === '?') {
      e.preventDefault();
      setHelpOpen((open) => !open);
      return;
    }
    const rgb = rgbKey(e);
    if (rgb) {
      e.preventDefault();
      if (tool === 'highlighter') {
        setHighlighterColor(RGB_HIGHLIGHTER_COLORS[rgb]);
        writeInkMemory({ highlighterColor: RGB_HIGHLIGHTER_COLORS[rgb] });
      } else {
        chooseTool('pen');
        setPenColor(RGB_PEN_COLORS[rgb]);
        if (!defaultPenColor) writeInkMemory({ penColor: RGB_PEN_COLORS[rgb] });
      }
      return;
    }
    if (letter === 'q' && !e.shiftKey) {
      e.preventDefault();
      setKeepToolActive((v) => !v);
      return;
    }
    const next = shortcutTool(e);
    if (!next) return;
    e.preventDefault();
    chooseTool(next);
  };
  const keyUpRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyUpRef.current = (e: KeyboardEvent) => {
    if (e.code === 'Space') setSpaceHeld(false);
    if (e.key === 'Shift') {
      const activeG = gestureRef.current;
      if (activeG?.kind === 'resize' && activeG.shift) {
        updateResizePreview(activeG, activeG.lastRaw, false);
        scheduleRender();
      }
    }
  };
  useEffect(() => {
    const down = (e: KeyboardEvent) => keyRef.current(e);
    const up = (e: KeyboardEvent) => keyUpRef.current(e);
    const blur = () => setSpaceHeld(false);
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('blur', blur);
      if (lastActivePad === padId) lastActivePad = null;
    };
  }, [padId]);

  /* Outside taps close the popovers (Atimath's escape-guard panels). */
  useEffect(() => {
    if (!moreOpen && !panel && !helpOpen && !mobileOpen) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('.atx-pad-popover, .atx-pad-trigger')) return;
      if (target === canvasRef.current) return; // the canvas closes them itself on pointerdown
      setMoreOpen(false);
      setPanel(null);
      setHelpOpen(false);
      setMobileOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [moreOpen, panel, helpOpen, mobileOpen]);

  const moveInMenu = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(moreMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    if (!items.length) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setMoreOpen(false);
      moreButtonRef.current?.focus();
      return;
    }
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'ArrowDown' || event.key === 'ArrowRight'
        ? (at + 1) % items.length
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
          ? at <= 0
            ? items.length - 1
            : at - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : -1;
    if (next < 0) return;
    event.preventDefault();
    event.stopPropagation();
    items[next].focus();
  };
  useEffect(() => {
    if (!moreOpen) return;
    const frame = requestAnimationFrame(() => moreMenuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"], button')?.focus());
    return () => cancelAnimationFrame(frame);
  }, [moreOpen]);

  /* ── 「그림으로 저장」 (sheet pads, 5.8) ─────────────────────────────────────── */

  const saveSheetPng = async () => {
    const content = sheetContentRef.current;
    if (!sheet || !content || exportingRef.current) return;
    exportingRef.current = true;
    try {
      await exportSheetPng({
        content,
        sheet,
        strokes: strokesRef.current,
        pages: pageCount,
        name: exportName || '문제와 풀이',
        drawStroke: (ctx, stroke, unitPx) => {
          // At least one device pixel wide, whatever scale the picture is drawn at.
          const scale = typeof ctx.getTransform === 'function' ? Math.abs(ctx.getTransform().a) || 1 : 1;
          drawStroke(ctx, stroke, unitPx, unitPx, 1 / scale, fontFamilyRef.current);
        },
      });
    } catch {
      window.alert('그림으로 저장하지 못했어요. 다시 시도해 주세요.');
    } finally {
      exportingRef.current = false;
    }
  };

  /* ── Render ────────────────────────────────────────────────────────────────── */

  const zoomPercent = Math.round(view.zoom * 100);
  const moreActive = MORE_TOOLS.includes(tool) ? PAD_TOOLS[tool] : null;
  const MoreIcon = moreActive ? TOOL_ICONS[moreActive.id] : Ellipsis;
  const canStyle = STYLED_TOOLS.includes(tool);
  const canUndo = !nonEditable && (liveMode ? history.undo > 0 : history.undo > 0 || strokes.length > 0);
  const canRedo = !nonEditable && history.redo > 0;
  const hasInk = strokes.some(canEditStroke);
  const swatches = highlighting ? HIGHLIGHTER_COLORS : PEN_COLORS;
  const widths = highlighting ? HIGHLIGHTER_WIDTHS : PEN_WIDTHS;
  const textPos = textEditor
    ? { left: view.panX + textEditor.x * sx * view.zoom, top: view.panY + textEditor.y * sy * view.zoom }
    : null;

  const penHint = `R ${RGB_PEN_NAMES.red} · G ${RGB_PEN_NAMES.green} · B ${RGB_PEN_NAMES.blue}`;
  const hlHint = `켠 채로 R ${RGB_HIGHLIGHTER_NAMES.red} · G ${RGB_HIGHLIGHTER_NAMES.green} · B ${RGB_HIGHLIGHTER_NAMES.blue}`;

  /* The tool pill, 「도구 더 보기」 and their popovers: at their old place on a blank pad, in the sticky top strip
     above the paper on a sheet pad (1.5). */
  const topTools = (
    <>
      {/* 상단 알약 툴바 — 선택·그리기·형광펜·지우개 | 실행 취소·다시 실행 | 단축키 */}
      {!readOnly && (
        <div className="atx-pad-toolbar" role="toolbar" aria-label="필기 도구" aria-disabled={disabled || undefined}>
        {PRIMARY_TOOLS.map((id) => {
          const meta = PAD_TOOLS[id];
          const Icon = TOOL_ICONS[id];
          const ink = id === 'pen' ? penColor : id === 'highlighter' ? highlighterColor : undefined;
          const keys = id === 'pen' && !highlighting ? ` · ${penHint}` : id === 'highlighter' ? ` · ${hlHint}` : '';
          const styled = id === 'pen' || id === 'highlighter';
          return (
            <button
              key={id}
              type="button"
              className="atx-pad-trigger"
              aria-label={`${meta.label} - ${meta.shortcut}`}
              aria-pressed={tool === id}
              aria-expanded={id === 'eraser' ? tool === id && panel === 'eraser' : styled ? tool === id && panel === 'style' : undefined}
              data-active={tool === id}
              data-ink-color={ink}
              disabled={disabled}
              title={
                id === 'eraser'
                  ? `${meta.label} (${meta.shortcut}) · 크기·전체 필기 지우기`
                  : styled
                    ? `${meta.label} (${meta.shortcut})${keys} · 다시 누르면 색상·굵기`
                    : `${meta.label} (${meta.shortcut})`
              }
              onClick={() => {
                setHelpOpen(false);
                if (id === 'eraser') {
                  if (tool !== 'eraser') chooseTool('eraser');
                  setPanel((p) => (p === 'eraser' ? null : 'eraser'));
                } else if (tool === id && styled) {
                  setPanel((p) => (p === 'style' ? null : 'style'));
                } else {
                  chooseTool(id);
                }
              }}
            >
              <Icon size={18} aria-hidden="true" />
              {ink ? <i className="atx-pad-tool-ink" aria-hidden="true" style={{ background: ink }} /> : null}
            </button>
          );
        })}
        <span className="atx-pad-divider" aria-hidden="true" />
        <button type="button" aria-label="실행 취소" title="실행 취소 (Ctrl+Z)" disabled={!canUndo} onClick={undo}>
          <Undo2 size={18} aria-hidden="true" />
        </button>
        <button type="button" aria-label="다시 실행" title="다시 실행 (Ctrl+Shift+Z / Ctrl+Y)" disabled={!canRedo} onClick={redo}>
          <Redo2 size={18} aria-hidden="true" />
        </button>
        <span className="atx-pad-divider" aria-hidden="true" />
        <button
          type="button"
          className="atx-pad-trigger atx-pad-pen-only-btn"
          data-pen-only-toggle="true"
          aria-label={
            penOnlyActive
              ? '펜 전용 모드 켜짐 · 손가락은 스크롤, 펜으로만 필기'
              : '펜 전용 모드 꺼짐 · 손가락과 펜 모두 필기'
          }
          aria-pressed={penOnlyActive}
          data-active={penOnlyActive}
          disabled={disabled}
          title={
            penOnlyActive
              ? '펜 전용 모드 켜짐 (누르면 끄기) · 펜 필기, 한 손가락 스크롤, 두 손가락 확대'
              : '펜 전용 모드 꺼짐 (누르면 켜기) · Apple Pencil·S펜 사용 시 손바닥 오인 방지'
          }
          onClick={() => setPenOnlyMode(!penOnlyActive, 'user')}
        >
          <PenTool size={16} aria-hidden="true" />
          <span className="atx-pad-pen-only-label">펜 전용</span>
        </button>
        <span className="atx-pad-divider" aria-hidden="true" />
        <button
          type="button"
          className="atx-pad-trigger"
          aria-label="키보드 단축키 보기"
          aria-expanded={helpOpen}
          data-active={helpOpen}
          title="키보드 단축키 (?)"
          onClick={() => {
            setHelpOpen((o) => !o);
            setPanel(null);
            setMoreOpen(false);
          }}
        >
          <CircleHelp size={18} aria-hidden="true" />
        </button>
      </div>
      )}

      {/* 우측 가장자리 「도구 더 보기」 — 손(이동)·도형·선·텍스트. 고른 도구가 버튼 아이콘이 된다. */}
      {!nonEditable && (
        <div className="atx-pad-more">
          <button
            ref={moreButtonRef}
            type="button"
            className="atx-pad-trigger"
            aria-label="도구 더 보기"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            data-active={Boolean(moreActive)}
            title={moreActive ? `${moreActive.label} (${moreActive.shortcut}) · 도구 더 보기` : '도구 더 보기'}
            onClick={() => {
              setMoreOpen((o) => !o);
              setHelpOpen(false);
            }}
          >
            <MoreIcon size={18} aria-hidden="true" />
          </button>
          {moreOpen && (
            <div ref={moreMenuRef} className="atx-pad-more-menu atx-pad-popover" role="menu" aria-label="더 보기 도구" onKeyDown={moveInMenu}>
              {MORE_TOOLS.map((id) => {
                const meta = PAD_TOOLS[id];
                const Icon = TOOL_ICONS[id];
                return (
                  <button
                    key={id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={tool === id}
                    aria-label={`${meta.label} - ${meta.shortcut}`}
                    data-active={tool === id}
                    title={`${meta.label} (${meta.shortcut})`}
                    onClick={() => {
                      chooseTool(id);
                      moreButtonRef.current?.focus();
                    }}
                  >
                    <Icon size={18} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 색상·굵기 팝오버 */}
      {panel === 'style' && canStyle && !nonEditable && (
        <div className="atx-pad-panel atx-pad-popover" role="group" aria-label={highlighting ? '형광펜 색상 및 굵기' : '선 색상 및 굵기'} data-tool={highlighting ? 'highlighter' : 'pen'}>
          <strong>{highlighting ? '형광펜 색상' : '선 색상'}</strong>
          <div className="atx-pad-swatches" role="group" aria-label="색상">
            {swatches.map((item) => {
              const channel = rgbChannelOf(item, highlighting);
              const hue = channel ? (highlighting ? RGB_HIGHLIGHTER_NAMES : RGB_PEN_NAMES)[channel] : null;
              return (
                <button
                  key={item}
                  type="button"
                  aria-label={hue ? `${hue} ${item} 색상` : `${item} 색상`}
                  aria-pressed={color === item}
                  aria-keyshortcuts={channel ? RGB_KEYS[channel] : undefined}
                  data-active={color === item}
                  title={channel ? `${hue} (${RGB_KEYS[channel]})` : item}
                  style={{ background: item }}
                  onClick={() => pickColor(item)}
                >
                  {channel ? (
                    <kbd className="atx-pad-keycap" aria-hidden="true">
                      {RGB_KEYS[channel]}
                    </kbd>
                  ) : null}
                </button>
              );
            })}
          </div>
          {tool !== 'text' && (
            <>
              <strong>{highlighting ? '형광펜 굵기' : '선 굵기'}</strong>
              <div className="atx-pad-widths" role="group" aria-label="선 굵기">
                {widths.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    aria-label={`${item.label} (${item.value})`}
                    aria-pressed={width === item.value}
                    data-active={width === item.value}
                    title={item.label}
                    onClick={() => pickWidth(item.value)}
                  >
                    <i style={{ height: widthPreviewHeight(item.value) }} />
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* 지우개 설정 */}
      {panel === 'eraser' && tool === 'eraser' && !nonEditable && (
        <div className="atx-pad-panel atx-pad-popover" role="group" aria-label="지우개 설정" data-tool="eraser">
          <label className="atx-pad-eraser-size">
            <strong>지우개 크기</strong>
            <span aria-hidden="true">{eraserSize} px</span>
            <input
              type="range"
              min={ERASER_SIZE_MIN}
              max={ERASER_SIZE_MAX}
              value={eraserSize}
              aria-label="지우개 크기"
              aria-valuetext={`${eraserSize} 픽셀`}
              onChange={(event) => pickEraserSize(event.currentTarget.valueAsNumber)}
            />
          </label>
          <button
            type="button"
            className="atx-pad-danger-button"
            disabled={!hasInk}
            onClick={() => {
              clearAll();
              setPanel(null);
            }}
          >
            <Trash2 size={16} aria-hidden="true" />
            전체 필기 지우기
          </button>
        </div>
      )}

      {/* 단축키 치트시트 */}
      {helpOpen && (
        <div className="atx-pad-help atx-pad-popover" role="dialog" aria-label="키보드 단축키">
          <header>
            <strong>키보드 단축키</strong>
            <button type="button" aria-label="단축키 닫기" onClick={() => setHelpOpen(false)}>
              <X size={16} aria-hidden="true" />
            </button>
          </header>
          {SHORTCUT_SHEET.map((section) => (
            <section key={section.group}>
              <h4>{section.group}</h4>
              <dl>
                {section.rows.map(([keys, label]) => (
                  <div key={keys} className="atx-pad-help-row">
                    <dt>
                      <kbd>{keys}</kbd>
                    </dt>
                    <dd>{label}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      )}
    </>
  );

  return (
    <div
      ref={rootRef}
      className="atx-pad"
      data-fullscreen={isFull ? fullscreen : undefined}
      data-disabled={nonEditable || undefined}
      data-readonly={readOnly || undefined}
      data-multipage={pageCount > 1 || undefined}
      data-pen-only={penOnlyActive ? 'true' : 'false'}
      data-gesturing={gesturing || undefined}
      data-sheet={sheet ? sheet.v : undefined}
      onPointerDownCapture={() => {
        lastActivePad = padId;
      }}
    >
      <div ref={stageRef} className="atx-pad-stage">
        {sheet && <div className="atx-pad-top">{topTools}</div>}
        <div className="atx-pad-scroll" data-multipage={pageCount > 1 || undefined}>
          <div className="atx-pad-surface" style={{ width: cssW, height: cssH }}>
            {sheet && (
              <div className="atx-pad-sheet" style={{ width: cssW, height: cssH }}>
                <div ref={sheetPaperRef} className="atx-pad-sheet-paper" style={{ width: cssW, height: cssH, transform: sheetPaperTransform(view) }}>
                  <div ref={sheetContentRef} className="atx-pad-sheet-content" style={{ width: SHEET_LOGICAL_W, transform: `scale(${cssW / SHEET_LOGICAL_W})` }}>
                    <ExamSheet sheet={sheet} />
                  </div>
                </div>
              </div>
            )}
            <canvas
              ref={canvasRef}
              className="atx-pad-canvas"
              tabIndex={0}
              role="img"
              aria-label={ariaLabel || '동형문제 필기 연습장 캔버스'}
              aria-roledescription="필기 캔버스"
              data-tool={readOnly ? 'hand' : disabled ? 'disabled' : effectiveTool}
              data-panning={panning || undefined}
              data-select-cursor={effectiveTool === 'select' ? selectCursor ?? undefined : undefined}
              data-pen-only={penOnlyActive ? 'true' : 'false'}
              data-zoomed={view.zoom > 1.01 ? 'true' : undefined}
              data-zoom={zoomPercent}
              data-unit-px={sheet ? sx : undefined}
              data-pan-x={sheet ? view.panX : undefined}
              data-pan-y={sheet ? view.panY : undefined}
              data-pages={sheet ? pageCount : undefined}
              style={{ width: cssW, height: cssH }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={(e) => onPointerEnd(e, false)}
              onPointerCancel={(e) => onPointerEnd(e, true)}
              onLostPointerCapture={(e) => {
                const g = gestureRef.current;
                if (!g || g.kind === 'pinch' || g.kind === 'pinch-select') return;
                if (g.id !== e.pointerId) return;
                onPointerEnd(e, false);
              }}
              onPointerLeave={onPointerLeave}
              onDoubleClick={onCanvasDoubleClick}
              onContextMenu={(e) => e.preventDefault()}
            />

            {remoteCursors && remoteCursors.length > 0 && (
              <div className="atx-pad-cursors" aria-hidden="true">
                {remoteCursors.map((c) => {
                  const cx = clamp(view.panX + c.x * sx * view.zoom, 0, cssW);
                  const cy = clamp(view.panY + c.y * sy * view.zoom, 0, cssH);
                  const label = c.by === 'teacher' ? '선생님' : '학생';
                  return (
                    <div
                      key={c.from}
                      className="atx-pad-remote-cursor"
                      data-role={c.by}
                      data-remote-cursor={c.by}
                      style={{ transform: `translate3d(${cx}px, ${cy}px, 0)` }}
                    >
                      <span className="atx-pad-remote-dot" />
                      <span className="atx-pad-remote-tag">{label}</span>
                    </div>
                  );
                })}
              </div>
            )}

            {textEditor && textPos && !nonEditable && (
              <textarea
                ref={textAreaRef}
                className="atx-pad-text-editor"
                aria-label="캔버스 텍스트 입력"
                placeholder="텍스트 입력 · Enter 확정"
                rows={Math.max(1, textEditor.value.split('\n').length)}
                value={textEditor.value}
                style={{
                  left: textPos.left,
                  top: textPos.top,
                  color: textEditor.color,
                  fontSize: Math.max(16, textEditor.fontSize * sy * view.zoom),
                }}
                onChange={(event) => {
                  const current = textEditorRef.current;
                  if (current) setTextEditor({ ...current, value: event.target.value });
                }}
                onBlur={commitText}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    commitText();
                    canvasRef.current?.focus({ preventScroll: true });
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    setTextEditor(null);
                    canvasRef.current?.focus({ preventScroll: true });
                  }
                }}
              />
            )}
          </div>
        </div>

        {!sheet && topTools}

        {/* 하단 바 — 색상·잠금·종이 | 선택 · 확대/축소 · 전체 화면 · 전체 지우기 (모바일은 버튼 하나 뒤로 접힘) */}
        <div className="atx-pad-bottom atx-pad-popover" role="group" aria-label="연습장 도구 모음" data-mobile-open={mobileOpen}>
          <div className="atx-pad-bottom-group">
            {!readOnly && (
              <>
                <button
                  type="button"
                  className="atx-pad-icon atx-pad-trigger"
                  aria-label={tool === 'eraser' ? '지우개 설정' : '색상 및 굵기 설정'}
                  aria-expanded={panel !== null}
                  data-active={panel !== null}
                  disabled={disabled || (!canStyle && tool !== 'eraser')}
                  title={tool === 'eraser' ? '지우개 크기' : canStyle ? '색상 · 굵기' : '그리기 도구에서 색상을 설정할 수 있어요'}
                  onClick={() => {
                    setHelpOpen(false);
                    setPanel((p) => (p ? null : tool === 'eraser' ? 'eraser' : 'style'));
                  }}
                >
                  <Palette size={17} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="atx-pad-icon"
                  aria-label="선택한 도구 유지하기 - Q"
                  aria-pressed={keepToolActive}
                  data-active={keepToolActive}
                  disabled={disabled}
                  title={keepToolActive ? '선택한 도구 유지 (Q) · 켜짐' : '선택한 도구 유지 (Q) · 꺼짐: 도형은 그린 뒤 선택, 지우개는 펜으로'}
                  onClick={() => setKeepToolActive((v) => !v)}
                >
                  {keepToolActive ? <Lock size={16} aria-hidden="true" /> : <LockOpen size={16} aria-hidden="true" />}
                </button>
                <span className="atx-pad-bottom-divider" aria-hidden="true" />
              </>
            )}
            <div className="atx-pad-paper" role="radiogroup" aria-label="종이">
              {PAPER_ITEMS.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  className="atx-pad-icon"
                  aria-checked={paper === id}
                  aria-label={label}
                  data-active={paper === id}
                  title={label}
                  onClick={() => pickPaper(id)}
                >
                  <Icon size={16} aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
          <div className="atx-pad-bottom-group">
            {selection.length > 0 && !nonEditable ? (
              <>
                <span className="atx-pad-select-count" aria-label={`${selection.length}개 선택됨`}>
                  {selection.length}
                </span>
                <button type="button" className="atx-pad-icon" aria-label="선택 요소 복제" title="선택 요소 복제 (Ctrl+C · Ctrl+V)" onClick={duplicateSelection}>
                  <Copy size={16} aria-hidden="true" />
                </button>
                <button type="button" className="atx-pad-icon" data-danger="true" aria-label="선택 요소 삭제" title="선택 요소 삭제 (Delete)" onClick={deleteSelection}>
                  <Trash2 size={16} aria-hidden="true" />
                </button>
                <span className="atx-pad-bottom-divider" aria-hidden="true" />
              </>
            ) : null}
            <div className="atx-pad-zoom" role="group" aria-label="확대/축소">
              <button type="button" aria-label="축소" title="축소 (Ctrl+휠)" disabled={zoomPercent <= ZOOM_MIN} onClick={() => changeZoom(-ZOOM_STEP)}>
                −
              </button>
              <button type="button" aria-label="확대/축소 초기화" title="100%로 되돌리기" onClick={resetZoom}>
                {zoomPercent}%
              </button>
              <button type="button" aria-label="확대" title="확대 (Ctrl+휠)" disabled={zoomPercent >= ZOOM_MAX} onClick={() => changeZoom(ZOOM_STEP)}>
                +
              </button>
            </div>
            <button
              type="button"
              className="atx-pad-icon"
              aria-label={isFull ? '전체 화면 끝내기' : '전체 화면'}
              aria-pressed={isFull}
              data-active={isFull}
              title={isFull ? '전체 화면 끝내기' : '전체 화면'}
              onClick={() => void toggleFullscreen()}
            >
              {isFull ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
            </button>
            {sheet && (
              <button
                type="button"
                className="atx-pad-icon"
                aria-label="문제와 풀이를 그림으로 저장"
                title="그림으로 저장"
                onClick={() => void saveSheetPng()}
              >
                <ImageDown size={16} aria-hidden="true" />
              </button>
            )}
            {!readOnly && (
              <>
                <span className="atx-pad-bottom-divider" aria-hidden="true" />
                <button type="button" className="atx-pad-icon" data-danger="true" aria-label="전체 지우기" title="전체 지우기" disabled={disabled || !hasInk} onClick={clearAll}>
                  <Trash2 size={17} aria-hidden="true" />
                </button>
              </>
            )}
          </div>
        </div>
        <button
          type="button"
          className="atx-pad-controls-toggle atx-pad-trigger"
          aria-label={mobileOpen ? '필기 설정 닫기' : '필기 설정 열기'}
          aria-expanded={mobileOpen}
          title="필기 설정 · 확대/축소"
          onClick={() => {
            setMobileOpen((o) => !o);
            setPanel(null);
          }}
        >
          {mobileOpen ? <X size={21} aria-hidden="true" /> : <Palette size={21} aria-hidden="true" />}
        </button>
      </div>

      {onAddPage && !readOnly && (
        <div className="atx-pad-footer">
          <span className="atx-pad-page-info">종이 {pageCount}쪽</span>
          <button
            type="button"
            className="atx-pad-add-page-btn"
            disabled={disabled || pageCount >= MAX_PAGES}
            onClick={onAddPage}
          >
            <FilePlus2 size={15} aria-hidden="true" />
            <span>{pageCount >= MAX_PAGES ? '최대 20쪽' : '종이 추가'}</span>
          </button>
        </div>
      )}
    </div>
  );
}
