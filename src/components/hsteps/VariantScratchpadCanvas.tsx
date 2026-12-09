import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  Circle,
  Eraser,
  Grid3X3,
  Highlighter,
  Minus,
  PenTool,
  Square,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { VariantStroke, VariantStrokePoint } from '../../types/domain.ts';

type ScratchTool = VariantStroke['tool'] | 'eraser';

export interface VariantScratchpadCanvasProps {
  strokes: VariantStroke[];
  onChange: (next: VariantStroke[]) => void;
  height?: number;
  disabled?: boolean;
}

const NORM_W = 1000;
const NORM_H = 600;
const MAX_UNDO_DEPTH = 40;
const MIN_POINT_STEP = 3.2;

const INK_COLORS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '#0f172a', label: '검정' },
  { value: '#1d56b8', label: '파랑' },
  { value: '#b91c1c', label: '빨강' },
  { value: '#146c43', label: '초록' },
];

const WIDTH_PRESETS: ReadonlyArray<{ key: 'thin' | 'medium' | 'thick'; label: string; width: number; dotPx: number }> = [
  { key: 'thin', label: '가는', width: 2.6, dotPx: 6 },
  { key: 'medium', label: '보통', width: 4.8, dotPx: 10 },
  { key: 'thick', label: '굵게', width: 8.2, dotPx: 14 },
];

const TOOL_ITEMS: ReadonlyArray<{ id: ScratchTool; label: string }> = [
  { id: 'pen', label: '펜' },
  { id: 'highlighter', label: '형광펜' },
  { id: 'eraser', label: '지우개' },
  { id: 'line', label: '직선' },
  { id: 'rect', label: '사각형' },
  { id: 'ellipse', label: '타원' },
];

function renderToolIcon(tool: ScratchTool) {
  switch (tool) {
    case 'pen':
      return <PenTool size={16} aria-hidden="true" />;
    case 'highlighter':
      return <Highlighter size={16} aria-hidden="true" />;
    case 'eraser':
      return <Eraser size={16} aria-hidden="true" />;
    case 'line':
      return <Minus size={16} aria-hidden="true" />;
    case 'rect':
      return <Square size={15} aria-hidden="true" />;
    case 'ellipse':
      return <Circle size={15} aria-hidden="true" />;
  }
}

function roundCoord(n: number): number {
  return Math.round(n * 10) / 10;
}

function pointToSegmentDist(p: VariantStrokePoint, a: VariantStrokePoint, b: VariantStrokePoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

function strokePolylineDist(p: VariantStrokePoint, stroke: VariantStroke): number {
  const pts = stroke.points;
  if (!pts.length) return Infinity;
  if (pts.length === 1) {
    return Math.hypot(p.x - pts[0].x, p.y - pts[0].y);
  }

  const first = pts[0];
  const last = pts[pts.length - 1];

  if (stroke.tool === 'line') {
    return pointToSegmentDist(p, first, last);
  }

  if (stroke.tool === 'rect') {
    const minX = Math.min(first.x, last.x);
    const maxX = Math.max(first.x, last.x);
    const minY = Math.min(first.y, last.y);
    const maxY = Math.max(first.y, last.y);
    const tl = { x: minX, y: minY };
    const tr = { x: maxX, y: minY };
    const br = { x: maxX, y: maxY };
    const bl = { x: minX, y: maxY };
    return Math.min(
      pointToSegmentDist(p, tl, tr),
      pointToSegmentDist(p, tr, br),
      pointToSegmentDist(p, br, bl),
      pointToSegmentDist(p, bl, tl),
    );
  }

  if (stroke.tool === 'ellipse') {
    const cx = (first.x + last.x) / 2;
    const cy = (first.y + last.y) / 2;
    const rx = Math.max(1, Math.abs(last.x - first.x) / 2);
    const ry = Math.max(1, Math.abs(last.y - first.y) / 2);
    const steps = 36;
    let best = Infinity;
    let prev = { x: cx + rx, y: cy };
    for (let i = 1; i <= steps; i++) {
      const angle = (2 * Math.PI * i) / steps;
      const cur = { x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) };
      best = Math.min(best, pointToSegmentDist(p, prev, cur));
      prev = cur;
    }
    return best;
  }

  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const d = pointToSegmentDist(p, pts[i - 1], pts[i]);
    if (d < best) best = d;
  }
  return best;
}

function strokeHitsEraserSegment(
  stroke: VariantStroke,
  from: VariantStrokePoint,
  to: VariantStrokePoint,
  eraserRadius: number,
): boolean {
  const pts = stroke.points;
  if (!pts.length) return false;

  const halfStroke = stroke.tool === 'highlighter' ? stroke.width * 2.1 : stroke.width * 0.6;
  const threshold = eraserRadius + halfStroke;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of pts) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  const segMinX = Math.min(from.x, to.x) - threshold;
  const segMaxX = Math.max(from.x, to.x) + threshold;
  const segMinY = Math.min(from.y, to.y) - threshold;
  const segMaxY = Math.max(from.y, to.y) + threshold;
  if (maxX < segMinX || minX > segMaxX || maxY < segMinY || minY > segMaxY) {
    return false;
  }

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.ceil(dist / Math.max(4, eraserRadius * 0.45)));
  for (let i = 0; i <= steps; i++) {
    const ratio = steps === 0 ? 0 : i / steps;
    const sample = { x: from.x + dx * ratio, y: from.y + dy * ratio };
    if (strokePolylineDist(sample, stroke) <= threshold) {
      return true;
    }
  }
  return false;
}

function drawGrid(ctx: CanvasRenderingContext2D, cssW: number, cssH: number) {
  const minorStepX = (40 / NORM_W) * cssW;
  const minorStepY = (40 / NORM_H) * cssH;

  ctx.save();
  ctx.lineWidth = 1;

  for (let n = 40; n < NORM_W; n += 40) {
    const x = Math.round((n / NORM_W) * cssW) + 0.5;
    ctx.strokeStyle = n % 200 === 0 ? 'rgba(148, 163, 184, 0.34)' : 'rgba(148, 163, 184, 0.18)';
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, cssH);
    ctx.stroke();
  }

  for (let n = 40; n < NORM_H; n += 40) {
    const y = Math.round((n / NORM_H) * cssH) + 0.5;
    ctx.strokeStyle = n % 200 === 0 ? 'rgba(148, 163, 184, 0.34)' : 'rgba(148, 163, 184, 0.18)';
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(cssW, y);
    ctx.stroke();
  }

  // Subtle math dots at major grid intersections for crisp alignment
  if (minorStepX >= 14 && minorStepY >= 14) {
    ctx.fillStyle = 'rgba(100, 116, 139, 0.24)';
    for (let nx = 200; nx < NORM_W; nx += 200) {
      for (let ny = 200; ny < NORM_H; ny += 200) {
        ctx.beginPath();
        ctx.arc((nx / NORM_W) * cssW, (ny / NORM_H) * cssH, 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.restore();
}

function drawStroke(ctx: CanvasRenderingContext2D, stroke: VariantStroke, cssW: number, cssH: number) {
  const pts = stroke.points;
  if (!pts.length) return;

  const scaleX = cssW / NORM_W;
  const scaleY = cssH / NORM_H;
  const widthScale = Math.sqrt(scaleX * scaleY);
  const baseWidth = Math.max(1.2, stroke.width * widthScale);

  const toPx = (pt: VariantStrokePoint) => ({
    x: pt.x * scaleX,
    y: pt.y * scaleY,
  });

  ctx.save();
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (stroke.tool === 'highlighter') {
    ctx.globalAlpha = 0.28;
    ctx.globalCompositeOperation = 'multiply';
    ctx.lineWidth = Math.max(8, baseWidth * 4.2);
  } else {
    ctx.globalAlpha = 1;
    ctx.lineWidth = baseWidth;
  }

  const first = toPx(pts[0]);
  const last = toPx(pts[pts.length - 1]);

  if (stroke.tool === 'line') {
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (stroke.tool === 'rect') {
    const x = Math.min(first.x, last.x);
    const y = Math.min(first.y, last.y);
    const w = Math.abs(last.x - first.x);
    const h = Math.abs(last.y - first.y);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
    return;
  }

  if (stroke.tool === 'ellipse') {
    const cx = (first.x + last.x) / 2;
    const cy = (first.y + last.y) / 2;
    const rx = Math.max(0.5, Math.abs(last.x - first.x) / 2);
    const ry = Math.max(0.5, Math.abs(last.y - first.y) / 2);
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    return;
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
      const midX = (cur.x + next.x) / 2;
      const midY = (cur.y + next.y) / 2;
      ctx.quadraticCurveTo(cur.x, cur.y, midX, midY);
    }
    ctx.lineTo(last.x, last.y);
  }
  ctx.stroke();
  ctx.restore();
}

export function VariantScratchpadCanvas({
  strokes,
  onChange,
  height,
  disabled = false,
}: VariantScratchpadCanvasProps) {
  const [tool, setTool] = useState<ScratchTool>('pen');
  const [color, setColor] = useState<string>(INK_COLORS[0].value);
  const [widthKey, setWidthKey] = useState<'thin' | 'medium' | 'thick'>('medium');
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [undoStack, setUndoStack] = useState<VariantStroke[][]>([]);
  const [stageWidth, setStageWidth] = useState<number>(640);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokesRef = useRef<VariantStroke[]>(strokes);
  strokesRef.current = strokes;

  const activePointerIdRef = useRef<number | null>(null);
  const activeStrokeRef = useRef<VariantStroke | null>(null);
  const lastEraserPtRef = useRef<VariantStrokePoint | null>(null);
  const eraserCursorRef = useRef<VariantStrokePoint | null>(null);
  const pendingErasedIdsRef = useRef<Set<string>>(new Set());

  const activePreset = WIDTH_PRESETS.find((p) => p.key === widthKey) ?? WIDTH_PRESETS[1];
  const eraserRadius = widthKey === 'thin' ? 14 : widthKey === 'thick' ? 30 : 21;

  const cssWidth = Math.max(240, stageWidth);
  const cssHeight = height ?? Math.max(260, Math.min(440, Math.round(cssWidth * (NORM_H / NORM_W))));

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateWidth = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0) {
        setStageWidth(Math.floor(rect.width));
      }
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateWidth);
      return () => window.removeEventListener('resize', updateWidth);
    }
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 0) setStageWidth(w);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const targetW = Math.max(1, Math.round(cssWidth * dpr));
    const targetH = Math.max(1, Math.round(cssHeight * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    if (showGrid) {
      drawGrid(ctx, cssWidth, cssHeight);
    }

    const erased = pendingErasedIdsRef.current;
    for (const s of strokesRef.current) {
      if (erased.size > 0 && erased.has(s.id)) continue;
      drawStroke(ctx, s, cssWidth, cssHeight);
    }

    if (activeStrokeRef.current) {
      drawStroke(ctx, activeStrokeRef.current, cssWidth, cssHeight);
    }

    if (eraserCursorRef.current) {
      const scaleX = cssWidth / NORM_W;
      const scaleY = cssHeight / NORM_H;
      const r = eraserRadius * Math.sqrt(scaleX * scaleY);
      ctx.save();
      ctx.beginPath();
      ctx.arc(eraserCursorRef.current.x * scaleX, eraserCursorRef.current.y * scaleY, r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(29, 86, 184, 0.08)';
      ctx.strokeStyle = 'rgba(29, 86, 184, 0.55)';
      ctx.lineWidth = 1.5;
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }, [cssWidth, cssHeight, showGrid, eraserRadius]);

  useEffect(() => {
    redraw();
  }, [strokes, redraw]);

  const toNormPoint = (e: ReactPointerEvent<HTMLCanvasElement>): VariantStrokePoint => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const nx = rect.width > 0 ? ((e.clientX - rect.left) / rect.width) * NORM_W : 0;
    const ny = rect.height > 0 ? ((e.clientY - rect.top) / rect.height) * NORM_H : 0;
    return {
      x: roundCoord(Math.max(0, Math.min(NORM_W, nx))),
      y: roundCoord(Math.max(0, Math.min(NORM_H, ny))),
    };
  };

  const pushUndoSnapshot = (snapshot: VariantStroke[]) => {
    setUndoStack((prev) => [...prev.slice(-(MAX_UNDO_DEPTH - 1)), snapshot]);
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerIdRef.current !== null) return;

    e.preventDefault();
    const canvas = canvasRef.current;
    if (canvas) {
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if capture is unsupported
      }
    }

    activePointerIdRef.current = e.pointerId;
    const pt = toNormPoint(e);

    if (tool === 'eraser') {
      lastEraserPtRef.current = pt;
      eraserCursorRef.current = pt;
      pendingErasedIdsRef.current = new Set();
      for (const s of strokesRef.current) {
        if (strokeHitsEraserSegment(s, pt, pt, eraserRadius)) {
          pendingErasedIdsRef.current.add(s.id);
        }
      }
      redraw();
      return;
    }

    activeStrokeRef.current = {
      id: `st_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      tool,
      color,
      width: activePreset.width,
      points: [pt],
    };
    redraw();
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (disabled || activePointerIdRef.current !== e.pointerId) return;
    e.preventDefault();
    const pt = toNormPoint(e);

    if (tool === 'eraser') {
      const prev = lastEraserPtRef.current ?? pt;
      eraserCursorRef.current = pt;
      for (const s of strokesRef.current) {
        if (pendingErasedIdsRef.current.has(s.id)) continue;
        if (strokeHitsEraserSegment(s, prev, pt, eraserRadius)) {
          pendingErasedIdsRef.current.add(s.id);
        }
      }
      lastEraserPtRef.current = pt;
      redraw();
      return;
    }

    const active = activeStrokeRef.current;
    if (!active) return;

    if (active.tool === 'line' || active.tool === 'rect' || active.tool === 'ellipse') {
      let target = pt;
      if (active.tool === 'line' && e.shiftKey && active.points.length > 0) {
        const start = active.points[0];
        const dx = pt.x - start.x;
        const dy = pt.y - start.y;
        const dist = Math.hypot(dx, dy);
        const snapped = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        target = {
          x: roundCoord(Math.max(0, Math.min(NORM_W, start.x + dist * Math.cos(snapped)))),
          y: roundCoord(Math.max(0, Math.min(NORM_H, start.y + dist * Math.sin(snapped)))),
        };
      }
      active.points = [active.points[0], target];
      redraw();
      return;
    }

    const last = active.points[active.points.length - 1];
    if (Math.hypot(pt.x - last.x, pt.y - last.y) >= MIN_POINT_STEP) {
      active.points.push(pt);
      redraw();
    }
  };

  const finishPointer = (e: ReactPointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    activePointerIdRef.current = null;
    const canvas = canvasRef.current;
    if (canvas && canvas.hasPointerCapture(e.pointerId)) {
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore release errors
      }
    }

    if (tool === 'eraser') {
      const hitIds = pendingErasedIdsRef.current;
      pendingErasedIdsRef.current = new Set();
      lastEraserPtRef.current = null;
      eraserCursorRef.current = null;
      if (!cancelled && hitIds.size > 0) {
        const snapshot = strokesRef.current;
        pushUndoSnapshot(snapshot);
        onChange(snapshot.filter((s) => !hitIds.has(s.id)));
      } else {
        redraw();
      }
      return;
    }

    const active = activeStrokeRef.current;
    activeStrokeRef.current = null;
    if (!cancelled && active && active.points.length > 0) {
      const isShape = active.tool === 'line' || active.tool === 'rect' || active.tool === 'ellipse';
      if (isShape && active.points.length < 2) {
        redraw();
        return;
      }
      const snapshot = strokesRef.current;
      pushUndoSnapshot(snapshot);
      onChange([...snapshot, active]);
    } else {
      redraw();
    }
  };

  const handleUndo = () => {
    if (disabled) return;
    if (undoStack.length > 0) {
      const prev = undoStack[undoStack.length - 1];
      setUndoStack((stack) => stack.slice(0, -1));
      onChange(prev);
      return;
    }
    if (strokes.length > 0) {
      onChange(strokes.slice(0, -1));
    }
  };

  const handleClearAll = () => {
    if (disabled || strokes.length === 0) return;
    pushUndoSnapshot(strokes);
    onChange([]);
  };

  const canUndo = !disabled && (undoStack.length > 0 || strokes.length > 0);
  const canClear = !disabled && strokes.length > 0;

  return (
    <div
      className="variant-scratchpad"
      style={{
        border: '1px solid var(--line)',
        borderRadius: 'var(--radius-lg)',
        background: 'var(--surface-subtle)',
        overflow: 'hidden',
      }}
    >
      <div
        className="variant-scratchpad-toolbar"
        role="toolbar"
        aria-label="동형문제 필기 도구"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 8,
          padding: '10px 12px',
          borderBottom: '1px solid var(--hairline)',
          background: 'var(--surface)',
        }}
      >
        {/* Drawing & shape tools */}
        <div
          className="variant-scratchpad-group"
          role="group"
          aria-label="그리기 도구 선택"
          style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}
        >
          {TOOL_ITEMS.map((item) => {
            const active = tool === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`variant-scratchpad-tool${active ? ' is-active' : ''}`}
                aria-pressed={active}
                aria-label={item.label}
                title={item.label}
                disabled={disabled}
                onClick={() => setTool(item.id)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  minHeight: 44,
                  minWidth: 44,
                  padding: '6px 10px',
                  borderRadius: 'var(--radius-md)',
                  border: `1px solid ${active ? 'var(--accent)' : 'var(--line)'}`,
                  background: active ? 'var(--soft)' : 'var(--surface)',
                  color: active ? 'var(--accent)' : 'var(--ink)',
                  font: 'inherit',
                  fontSize: 13,
                  fontWeight: active ? 750 : 600,
                  cursor: disabled ? 'not-allowed' : 'pointer',
                }}
              >
                {renderToolIcon(item.id)}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        {/* 4 Ink colors */}
        <div
          className="variant-scratchpad-group"
          role="group"
          aria-label="잉크 색상 선택"
          style={{ display: 'inline-flex', gap: 6, alignItems: 'center', paddingLeft: 4 }}
        >
          {INK_COLORS.map((swatch) => {
            const active = color === swatch.value && tool !== 'eraser';
            return (
              <button
                key={swatch.value}
                type="button"
                className={`variant-scratchpad-swatch${active ? ' is-active' : ''}`}
                aria-pressed={active}
                aria-label={`색상 ${swatch.label}`}
                title={swatch.label}
                disabled={disabled}
                onClick={() => {
                  setColor(swatch.value);
                  if (tool === 'eraser') setTool('pen');
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minWidth: 44,
                  minHeight: 44,
                  padding: 0,
                  borderRadius: 'var(--radius-md)',
                  border: `2px solid ${active ? 'var(--accent)' : 'var(--hairline)'}`,
                  background: active ? 'var(--soft)' : 'var(--surface)',
                  cursor: disabled ? 'not-allowed' : 'pointer',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: '50%',
                    background: swatch.value,
                    border: '2px solid #ffffff',
                    boxShadow: '0 0 0 1px rgba(15, 23, 42, 0.22)',
                  }}
                />
              </button>
            );
          })}
        </div>

        {/* Stroke widths */}
        <div
          className="variant-scratchpad-group"
          role="group"
          aria-label="선 굵기 선택"
          style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}
        >
          {WIDTH_PRESETS.map((preset) => {
            const active = widthKey === preset.key;
            return (
              <button
                key={preset.key}
                type="button"
                className={`variant-scratchpad-tool${active ? ' is-active' : ''}`}
                aria-pressed={active}
                aria-label={`선 굵기 ${preset.label}`}
                title={preset.label}
                disabled={disabled}
                onClick={() => setWidthKey(preset.key)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                  minHeight: 44,
                  minWidth: 44,
                  padding: '6px 10px',
                  borderRadius: 'var(--radius-md)',
                  border: `1px solid ${active ? 'var(--accent)' : 'var(--line)'}`,
                  background: active ? 'var(--soft)' : 'var(--surface)',
                  color: active ? 'var(--accent)' : 'var(--ink)',
                  font: 'inherit',
                  fontSize: 12.5,
                  fontWeight: active ? 750 : 600,
                  cursor: disabled ? 'not-allowed' : 'pointer',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: preset.dotPx,
                    height: preset.dotPx,
                    borderRadius: '50%',
                    background: active ? 'var(--accent)' : 'var(--ink)',
                  }}
                />
                <span>{preset.label}</span>
              </button>
            );
          })}
        </div>

        {/* Grid, Undo, Clear */}
        <div
          className="variant-scratchpad-group"
          style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', marginLeft: 'auto' }}
        >
          <button
            type="button"
            className={`variant-scratchpad-tool${showGrid ? ' is-active' : ''}`}
            aria-pressed={showGrid}
            aria-label="모눈 배경 켜기 또는 끄기"
            title="모눈 배경"
            disabled={disabled}
            onClick={() => setShowGrid((v) => !v)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 5,
              minHeight: 44,
              minWidth: 44,
              padding: '6px 10px',
              borderRadius: 'var(--radius-md)',
              border: `1px solid ${showGrid ? 'var(--accent)' : 'var(--line)'}`,
              background: showGrid ? 'var(--soft)' : 'var(--surface)',
              color: showGrid ? 'var(--accent)' : 'var(--ink)',
              font: 'inherit',
              fontSize: 12.5,
              fontWeight: showGrid ? 750 : 600,
              cursor: disabled ? 'not-allowed' : 'pointer',
            }}
          >
            <Grid3X3 size={15} aria-hidden="true" />
            <span>모눈 배경</span>
          </button>

          <button
            type="button"
            className="variant-scratchpad-tool"
            aria-label="되돌리기"
            title="되돌리기"
            disabled={!canUndo}
            onClick={handleUndo}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 5,
              minHeight: 44,
              minWidth: 44,
              padding: '6px 10px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--line)',
              background: 'var(--surface)',
              color: 'var(--ink)',
              font: 'inherit',
              fontSize: 12.5,
              fontWeight: 600,
              opacity: canUndo ? 1 : 0.45,
              cursor: canUndo ? 'pointer' : 'not-allowed',
            }}
          >
            <Undo2 size={15} aria-hidden="true" />
            <span>되돌리기</span>
          </button>

          <button
            type="button"
            className="variant-scratchpad-tool"
            aria-label="전체 지우기"
            title="전체 지우기"
            disabled={!canClear}
            onClick={handleClearAll}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 5,
              minHeight: 44,
              minWidth: 44,
              padding: '6px 10px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--danger-line)',
              background: 'var(--danger-bg)',
              color: 'var(--danger)',
              font: 'inherit',
              fontSize: 12.5,
              fontWeight: 650,
              opacity: canClear ? 1 : 0.45,
              cursor: canClear ? 'pointer' : 'not-allowed',
            }}
          >
            <Trash2 size={15} aria-hidden="true" />
            <span>전체 지우기</span>
          </button>
        </div>
      </div>

      <div
        ref={stageRef}
        className="variant-scratchpad-stage"
        style={{
          width: '100%',
          background: '#ffffff',
          position: 'relative',
          lineHeight: 0,
        }}
      >
        <canvas
          ref={canvasRef}
          className="variant-scratchpad-canvas"
          role="img"
          aria-label="동형문제 필기 연습장 캔버스"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(e) => finishPointer(e, false)}
          onPointerCancel={(e) => finishPointer(e, true)}
          style={{
            display: 'block',
            width: cssWidth,
            height: cssHeight,
            touchAction: 'none',
            cursor: disabled ? 'default' : tool === 'eraser' ? 'cell' : 'crosshair',
          }}
        />
      </div>
    </div>
  );
}
