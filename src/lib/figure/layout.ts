/**
 * Solved figure → drawing scene in pixels: strokes, dots, fills and placed labels. Pure and deterministic (same spec, same
 * scene), so the Edge gate measures exactly what the browser later draws.
 *
 * Style follows the skills' print presets: black strokes, auxiliary lines dashed rather than thinner, one light tint for the
 * region a question is about, dots only where a point is emphasised, upright point names (A, B) and italic variables (x, θ),
 * axes with arrowheads, O at the lower left of the origin. Labels are placed, not given: each label tries candidate positions
 * (a point's label goes into the widest gap between the strokes that meet it, an angle's along the bisector, a length's on the
 * outer side of its segment) and takes the one that touches the fewest strokes and no other label.
 */
import { add, angleAt, dist, dot, scale, sub, type SolvedFigure, type Vec } from './solve.ts';
import { labelRuns, runsWidth, type Run } from './text.ts';
import type { FigureItem } from './spec.ts';

export type Box = { x: number; y: number; w: number; h: number };
export type SceneStroke = { lengthArc?: string; d: string; role: 'main' | 'aux' | 'axis' | 'grid' | 'curve' | 'mark'; dashed: boolean; clip: boolean };
export type SceneFill = { d: string; clip: boolean };
export type SceneDot = { x: number; y: number; open: boolean };
export type SceneLabel = { bold?: boolean; color?: 'ink' | 'red' | 'blue' | 'green'; background?: boolean; id: string; runs: Run[]; size: number; box: Box; kind: 'point' | 'angle' | 'length' | 'curve' | 'line' | 'text' | 'axis' | 'tick' | 'guide' };
export type LengthAnchor = { a: Vec; b: Vec; normal: Vec };
export type FigureScene = { lengths: Record<string, LengthAnchor>; points: Record<string, Vec>; labelIds: string[]; width: number; height: number; viewBox: Box; clipRect: Box | null; fills: SceneFill[]; strokes: SceneStroke[];
  dots: SceneDot[]; arrows: { x: number; y: number; angle: number }[]; labels: SceneLabel[]; caption: string;
  /** Pairs of labels that still overlap after placement (the gate refuses a figure with any). */
  overlaps: [string, string][];
  /** Labels whose box a stroke still crosses (reported, not refused: some dense figures cannot avoid every stroke). */
  crossings: string[] };

const POINT_SIZE = 17, LABEL_SIZE = 15, TICK_SIZE = 13;
const fmt = (n: number) => (Math.round(n * 100) / 100).toString();
type Seg = [Vec, Vec];

/* ─────────── geometry helpers in pixels ─────────── */
function segBoxHit(a: Vec, b: Vec, box: Box): boolean {
  // Liang–Barsky clip of segment ab against the box.
  let t0 = 0, t1 = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  const edges: [number, number][] = [[-dx, a.x - box.x], [dx, box.x + box.w - a.x], [-dy, a.y - box.y], [dy, box.y + box.h - a.y]];
  for (const [p, q] of edges) {
    if (Math.abs(p) < 1e-12) { if (q < 0) return false; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
    else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return t1 - t0 > 1e-6;
}
const overlapArea = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const shrink = (b: Box, k: number): Box => ({ x: b.x + k, y: b.y + k, w: Math.max(0, b.w - 2 * k), h: Math.max(0, b.h - 2 * k) });
const union = (boxes: Box[]): Box => {
  const x0 = Math.min(...boxes.map(b => b.x)), y0 = Math.min(...boxes.map(b => b.y));
  const x1 = Math.max(...boxes.map(b => b.x + b.w)), y1 = Math.max(...boxes.map(b => b.y + b.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};
const pathOf = (pts: Vec[], close = false) => pts.map((p, i) => `${i ? 'L' : 'M'}${fmt(p.x)} ${fmt(p.y)}`).join(' ') + (close ? ' Z' : '');
const angleOf = (v: Vec) => Math.atan2(v.y, v.x);
const norm = (v: Vec) => { const n = Math.hypot(v.x, v.y) || 1; return { x: v.x / n, y: v.y / n }; };

/** Clip the infinite line through a, b (pixels) to a rectangle; ray=true keeps only the part from a through b. */
function clipLine(a: Vec, b: Vec, rect: Box, ray: boolean): Seg | null {
  const d = sub(b, a);
  let t0 = ray ? 0 : -Infinity, t1 = Infinity;
  const edges: [number, number][] = [[-d.x, a.x - rect.x], [d.x, rect.x + rect.w - a.x], [-d.y, a.y - rect.y], [d.y, rect.y + rect.h - a.y]];
  for (const [p, q] of edges) {
    if (Math.abs(p) < 1e-12) { if (q < 0) return null; continue; }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t);
  }
  if (!(t1 > t0) || !Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  return [add(a, scale(d, t0)), add(a, scale(d, t1))];
}

/* ─────────── scene builder ─────────── */
export function layoutFigure(solved: SolvedFigure): FigureScene {
  const { spec, points, functions } = solved;
  const graph = spec.kind === 'graph';
  const at = (name: string) => points.get(name)!;
  // 1. world → pixel transform
  let toPx: (p: Vec) => Vec, unitX = 1, unitY = 1, frame: Box, clipRect: Box | null = null;
  const W = 400;
  if (graph) {
    const a = spec.axes, xr = a.xMax - a.xMin, yr = a.yMax - a.yMin;
    unitX = W / xr;
    unitY = a.equal ? unitX : Math.max(200, Math.min(400, yr * unitX)) / yr;
    if (a.equal && yr * unitY > 460) { unitY = unitX = 460 / yr; }
    toPx = p => ({ x: (p.x - a.xMin) * unitX, y: (a.yMax - p.y) * unitY });
    frame = { x: 0, y: 0, w: xr * unitX, h: yr * unitY };
    clipRect = { ...frame };
  } else {
    const used: Vec[] = [];
    const radiusOf = (item: FigureItem) => item.refs.length >= 2 ? dist(at(item.refs[0]), at(item.refs[1])) : item.values[0] ?? 0;
    for (const p of spec.points) used.push(at(p.name));
    for (const item of spec.items) if (item.type === 'circle' || item.type === 'arc') {
      const o = at(item.refs[0]), r = item.type === 'arc' ? dist(o, at(item.refs[1])) : radiusOf(item);
      if (item.type === 'circle') used.push({ x: o.x - r, y: o.y - r }, { x: o.x + r, y: o.y + r });
    }
    const xs = used.map(p => p.x), ys = used.map(p => p.y);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const span = Math.max(x1 - x0, y1 - y0, 1e-6);
    const bw = Math.max(x1 - x0, span * 0.25), bh = Math.max(y1 - y0, span * 0.25);
    const s = Math.min(W / bw, 300 / bh);
    unitX = unitY = s;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    toPx = p => ({ x: (p.x - cx) * s + bw * s / 2, y: (cy - p.y) * s + bh * s / 2 });
    const pad = 0.14 * Math.max(bw, bh) * s;
    frame = { x: -pad, y: -pad, w: bw * s + 2 * pad, h: bh * s + 2 * pad };
  }
  const px = (name: string) => toPx(at(name));

  const lengths: Record<string, LengthAnchor> = {};
  const fills: SceneFill[] = [], strokes: SceneStroke[] = [], dots: SceneDot[] = [], arrows: FigureScene['arrows'] = [];
  const obstacles: Seg[] = [];
  const addStroke = (pts: Vec[], role: SceneStroke['role'], dashed: boolean, close = false, clip = false) => {
    if (pts.length < 2) return;
    strokes.push({ d: pathOf(pts, close), role, dashed, clip });
    const list = close ? [...pts, pts[0]] : pts;
    for (let i = 1; i < list.length; i++) {
      if (clip && clipRect && !segBoxHit(list[i - 1], list[i], clipRect)) continue;
      obstacles.push([list[i - 1], list[i]]);
    }
  };
  const fixed: SceneLabel[] = [], movable: { label: Omit<SceneLabel, 'box'>; candidates: Box[] }[] = [];
  /** Tick numbers and O: placed after every stroke is known; the first free position wins, a tick that has none is left out. */
  const ticks: { label: Omit<SceneLabel, 'box'>; candidates: Box[]; required: boolean }[] = [];
  const boxAt = (center: Vec, runs: Run[], size: number): Box => {
    const w = runsWidth(runs, size) + 2, h = size * (runs.some(r => r.shift === 1) ? 1.25 : 1.05);
    return { x: center.x - w / 2, y: center.y - h / 2, w, h };
  };
  const sizeOf = (runs: Run[], size: number) => { const b = boxAt({ x: 0, y: 0 }, runs, size); return { w: b.w, h: b.h }; };
  /** Center of a w×h box touching point p from direction dir with a gap. */
  const beside = (p: Vec, dir: Vec, w: number, h: number, gap: number): Vec => {
    const d = norm(dir), reach = Math.abs(d.x) * w / 2 + Math.abs(d.y) * h / 2;
    return add(p, scale(d, gap + reach));
  };

  // 2. axes, grid, ticks (graph)
  if (graph) {
    const a = spec.axes;
    const origin = toPx({ x: 0, y: 0 });
    const tickValues = (min: number, max: number, step: number) => {
      if (!(step > 0)) return [];
      const out: number[] = [];
      for (let k = Math.ceil(min / step - 1e-9); k * step <= max + 1e-9 && out.length < 60; k++) if (Math.abs(k) > 0) out.push(Math.round(k * step * 1e6) / 1e6);
      return out;
    };
    const xt = tickValues(a.xMin, a.xMax, a.xStep), yt = tickValues(a.yMin, a.yMax, a.yStep);
    if (a.grid) {
      for (const x of xt) strokes.push({ d: pathOf([toPx({ x, y: a.yMin }), toPx({ x, y: a.yMax })]), role: 'grid', dashed: false, clip: false });
      for (const y of yt) strokes.push({ d: pathOf([toPx({ x: a.xMin, y }), toPx({ x: a.xMax, y })]), role: 'grid', dashed: false, clip: false });
    }
    const ext = 10;
    addStroke([{ x: frame.x - 4, y: origin.y }, { x: frame.x + frame.w + ext, y: origin.y }], 'axis', false);
    addStroke([{ x: origin.x, y: frame.y + frame.h + 4 }, { x: origin.x, y: frame.y - ext }], 'axis', false);
    arrows.push({ x: frame.x + frame.w + ext, y: origin.y, angle: 0 }, { x: origin.x, y: frame.y - ext, angle: -90 });
    const guideX = new Set(spec.items.filter(i => i.type === 'vguide' && i.text).map(i => Math.round(at(i.refs[0]).x * 1e4)));
    const guideY = new Set(spec.items.filter(i => i.type === 'hguide' && i.text).map(i => Math.round(at(i.refs[0]).y * 1e4)));
    const num = (n: number) => fmt(n).replace('-', '−');
    for (const x of xt) {
      const p = toPx({ x, y: 0 });
      strokes.push({ d: pathOf([{ x: p.x, y: p.y - 3 }, { x: p.x, y: p.y + 3 }]), role: 'axis', dashed: false, clip: false });
      if (guideX.has(Math.round(x * 1e4))) continue;
      const runs = labelRuns(num(x)), s = sizeOf(runs, TICK_SIZE);
      ticks.push({ label: { id: `tick-x:${x}`, runs, size: TICK_SIZE, kind: 'tick' }, required: false,
        // Under the tick, then over it, then beside it (a curve crossing the axis at this tick leaves one corner free).
        candidates: [[0, 1], [0, -1], [-1, 1], [1, 1], [-1, -1], [1, -1]].map(([sx, sy]) =>
          boxAt({ x: p.x + sx * (3 + s.w / 2), y: p.y + sy * (5 + s.h / 2) }, runs, TICK_SIZE)) });
    }
    for (const y of yt) {
      const p = toPx({ x: 0, y });
      strokes.push({ d: pathOf([{ x: p.x - 3, y: p.y }, { x: p.x + 3, y: p.y }]), role: 'axis', dashed: false, clip: false });
      if (guideY.has(Math.round(y * 1e4))) continue;
      const runs = labelRuns(num(y)), s = sizeOf(runs, TICK_SIZE);
      ticks.push({ label: { id: `tick-y:${y}`, runs, size: TICK_SIZE, kind: 'tick' }, required: false,
        candidates: [[-1, 0], [1, 0], [-1, -1], [-1, 1], [1, -1], [1, 1]].map(([sx, sy]) =>
          boxAt({ x: p.x + sx * (5 + s.w / 2), y: p.y + sy * (2 + s.h / 2) }, runs, TICK_SIZE)) });
    }
    const o = labelRuns('O'), os = sizeOf(o, LABEL_SIZE);
    ticks.unshift({ label: { id: 'origin', runs: o, size: LABEL_SIZE, kind: 'axis' }, required: true,
      candidates: [[-1, 1], [1, 1], [-1, -1], [1, -1]].map(([sx, sy]) => boxAt({ x: origin.x + sx * (4 + os.w / 2), y: origin.y + sy * (4 + os.h / 2) }, o, LABEL_SIZE)) });
    if (a.xName) { const r = labelRuns(a.xName), s = sizeOf(r, POINT_SIZE); fixed.push({ id: 'x-name', runs: r, size: POINT_SIZE, kind: 'axis', box: boxAt({ x: frame.x + frame.w + ext + 2 + s.w / 2, y: origin.y + 3 + s.h / 2 }, r, POINT_SIZE) }); }
    if (a.yName) { const r = labelRuns(a.yName), s = sizeOf(r, POINT_SIZE); fixed.push({ id: 'y-name', runs: r, size: POINT_SIZE, kind: 'axis', box: boxAt({ x: origin.x + 5 + s.w / 2, y: frame.y - ext - 2 - s.h / 2 + 4 }, r, POINT_SIZE) }); }
  }

  // 3. figure items
  const centroid = (() => { const all = spec.points.map(p => px(p.name)); return all.length ? scale(all.reduce(add, { x: 0, y: 0 }), 1 / all.length) : { x: frame.x + frame.w / 2, y: frame.y + frame.h / 2 }; })();
  const sampleCircle = (o: Vec, r: number, from = 0, to = 2 * Math.PI, n = 72) => Array.from({ length: n + 1 }, (_, i) => {
    const t = from + (to - from) * i / n; return { x: o.x + r * Math.cos(t), y: o.y + r * Math.sin(t) };
  });
  const sampleFn = (name: string, lo: number, hi: number): Vec[][] => {
    const f = functions.get(name)!, a = spec.axes, n = 320, yr = a.yMax - a.yMin;
    const pieces: Vec[][] = [];
    let current: Vec[] = [], prev: number | null = null;
    for (let i = 0; i <= n; i++) {
      const x = lo + (hi - lo) * i / n, y = f(x);
      const far = !Number.isFinite(y) || y > a.yMax + 4 * yr || y < a.yMin - 4 * yr;
      const jump = prev !== null && Number.isFinite(y) && Math.abs(y - prev) > 2 * yr && Math.sign(y) !== Math.sign(prev);
      if (far || jump) { if (current.length > 1) pieces.push(current); current = []; prev = far ? null : y; if (!far) current.push(toPx({ x, y })); continue; }
      current.push(toPx({ x, y })); prev = y;
    }
    if (current.length > 1) pieces.push(current);
    return pieces;
  };
  const domainOf = (name: string): [number, number] => {
    const f = spec.functions.find(g => g.name === name)!, a = spec.axes;
    return f.min === f.max ? [a.xMin, a.xMax] : [Math.max(a.xMin, f.min), Math.min(a.xMax, f.max)];
  };
  const drawLabel = (id: string, text: string, kind: SceneLabel['kind'], size: number, candidates: (w: number, h: number) => Vec[]) => {
    if (!text) return;
    const runs = labelRuns(text), s = sizeOf(runs, size);
    movable.push({ label: { id, runs, size, kind }, candidates: candidates(s.w, s.h).map(c => boxAt(c, runs, size)) });
  };
  const curves: { name: string; pieces: Vec[][] }[] = [];
  const pointLabelOrder: string[] = [];

  for (const [index, item] of spec.items.entries()) {
    const id = `${item.type}:${index}`, dashed = item.style === 'dashed';
    const r = item.refs;
    switch (item.type) {
      case 'polygon': {
        const pts = r.map(px);
        if (item.style === 'fill') fills.push({ d: pathOf(pts, true), clip: graph });
        addStroke(pts, 'main', dashed, true, graph);
        break;
      }
      case 'segment': addStroke([px(r[0]), px(r[1])], dashed ? 'aux' : 'main', dashed, false, graph); break;
      case 'line': case 'ray': {
        const seg = clipLine(px(r[0]), px(r[1]), graph ? frame : frame, item.type === 'ray');
        if (!seg) break;
        addStroke(seg, dashed ? 'aux' : 'main', dashed, false, graph);
        if (item.text) {
          const [p0, p1] = seg, end = (p1.x > p0.x + 1e-6 || (Math.abs(p1.x - p0.x) < 1e-6 && p1.y < p0.y)) ? p1 : p0, other = end === p1 ? p0 : p1;
          const along = norm(sub(end, other)), normal = { x: -along.y, y: along.x };
          drawLabel(id, item.text, 'line', LABEL_SIZE, (w, h) => [0.02, 0.06, 0.12].flatMap(t => {
            const base = add(end, scale(sub(other, end), t));
            return [beside(base, normal, w, h, 4), beside(base, scale(normal, -1), w, h, 4)];
          }).concat([beside(end, along, w, h, 3)]));
        }
        break;
      }
      case 'circle': {
        const o = px(r[0]), radius = (r.length >= 2 ? dist(at(r[0]), at(r[1])) : item.values[0]) * unitX;
        const pts = sampleCircle(o, radius);
        if (item.style === 'fill') fills.push({ d: pathOf(pts, true), clip: graph });
        addStroke(pts, dashed ? 'aux' : 'main', dashed, true, graph);
        break;
      }
      case 'arc': {
        const o = px(r[0]), p = px(r[1]), q = px(r[2]), radius = dist(o, p);
        // Pixel y points down: angles measured in pixel space; minor arc unless values[0] = 1.
        let a0 = angleOf(sub(p, o)), a1 = angleOf(sub(q, o));
        let sweep = a1 - a0;
        while (sweep <= -Math.PI) sweep += 2 * Math.PI;
        while (sweep > Math.PI) sweep -= 2 * Math.PI;
        if (item.values[0] === 1) sweep = sweep > 0 ? sweep - 2 * Math.PI : sweep + 2 * Math.PI;
        const pts = sampleCircle(o, radius, a0, a0 + sweep, 48);
        if (item.style === 'fill') fills.push({ d: pathOf([o, ...pts], true), clip: graph });
        addStroke(pts, dashed ? 'aux' : 'main', dashed, false, graph);
        break;
      }
      case 'angle': case 'right-angle': {
        const v = px(r[1]), pa = px(r[0]), pb = px(r[2]);
        const ua = norm(sub(pa, v)), ub = norm(sub(pb, v));
        const shortest = Math.min(dist(v, pa), dist(v, pb));
        if (item.type === 'right-angle') {
          const s = Math.max(7, Math.min(11, shortest * 0.18));
          addStroke([add(v, scale(ua, s)), add(add(v, scale(ua, s)), scale(ub, s)), add(v, scale(ub, s))], 'mark', false);
          break;
        }
        const count = Math.max(1, Math.min(3, Math.round(item.values[0] ?? 1)));
        const a0 = angleOf(ua);
        let sweep = angleOf(ub) - a0;
        while (sweep <= -Math.PI) sweep += 2 * Math.PI;
        while (sweep > Math.PI) sweep -= 2 * Math.PI;
        const base = Math.max(12, Math.min(24, shortest * 0.22, 14 / Math.max(0.35, Math.abs(sweep)) ));
        for (let k = 0; k < count; k++) addStroke(sampleCircle(v, base + k * 3.5, a0, a0 + sweep, 24), 'mark', false);
        if (item.text) {
          const bis = norm(add(ua, ub)), mid = Math.hypot(bis.x, bis.y) > 0.01 ? bis : { x: -ua.y, y: ua.x };
          const outer = base + (count - 1) * 3.5;
          drawLabel(id, item.text, 'angle', LABEL_SIZE, (w, h) => [4, 9, 16, 26].flatMap(gap => [0, 0.18, -0.18].map(turn => {
            const dir = { x: mid.x * Math.cos(turn * sweep) - mid.y * Math.sin(turn * sweep), y: mid.x * Math.sin(turn * sweep) + mid.y * Math.cos(turn * sweep) };
            return beside(add(v, scale(dir, outer)), dir, w, h, gap);
          })));
        }
        break;
      }
      case 'ticks': case 'parallel': {
        const a = px(r[0]), b = px(r[1]), m = scale(add(a, b), 0.5), along = norm(sub(b, a)), normal = { x: -along.y, y: along.x };
        const count = Math.max(1, Math.min(3, Math.round(item.values[0] ?? 1)));
        for (let k = 0; k < count; k++) {
          const c = add(m, scale(along, (k - (count - 1) / 2) * (item.type === 'ticks' ? 4 : 6)));
          if (item.type === 'ticks') addStroke([add(c, scale(normal, 5)), add(c, scale(normal, -5))], 'mark', false);
          else addStroke([add(add(c, scale(along, -4)), scale(normal, 4)), add(c, scale(along, 2)), add(add(c, scale(along, -4)), scale(normal, -4))], 'mark', false);
        }
        break;
      }
      case 'length': {
        const a = px(r[0]), b = px(r[1]), along = norm(sub(b, a));
        let normal = { x: -along.y, y: along.x };
        const m = scale(add(a, b), 0.5);
        if (dot(normal, sub(m, centroid)) < 0) normal = scale(normal, -1);
        lengths[id] = { a, b, normal };
        const spots = (gaps: number[]) => (w: number, h: number) => [1, -1].flatMap(side => [0.5, 0.4, 0.6, 0.3, 0.7].flatMap(t => {
          const base = add(a, scale(sub(b, a), t));
          return gaps.map(gap => beside(base, scale(normal, side), w, h, gap));
        }));
        // A same-length tick reaches 5 px to each side of its segment and a parallel chevron 4 px: where the label would sit.
        // The label tries the positions clear of the mark first and keeps the usual ones as a fallback.
        const marked = spec.items.some(other => (other.type === 'ticks' || other.type === 'parallel')
          && ((other.refs[0] === r[0] && other.refs[1] === r[1]) || (other.refs[0] === r[1] && other.refs[1] === r[0])));
        drawLabel(id, item.text, 'length', LABEL_SIZE, (w, h) => marked ? [...spots([9, 15])(w, h), ...spots([4, 10])(w, h)] : spots([4, 10])(w, h));
        break;
      }
      case 'text': {
        const p = px(r[0]);
        drawLabel(id, item.text, 'text', LABEL_SIZE, (w, h) => Array.from({ length: 16 }, (_, k) => beside(p, { x: Math.cos(k * Math.PI / 8 - Math.PI / 4), y: Math.sin(k * Math.PI / 8 - Math.PI / 4) }, w, h, 8)));
        break;
      }
      case 'curve': {
        const [lo, hi] = domainOf(r[0]);
        const pieces = sampleFn(r[0], lo, hi);
        for (const piece of pieces) addStroke(piece, 'curve', dashed || spec.functions.find(f => f.name === r[0])!.style === 'dashed', false, true);
        curves.push({ name: r[0], pieces });
        break;
      }
      case 'vguide': case 'hguide': {
        const p = at(r[0]), foot = item.type === 'vguide' ? { x: p.x, y: 0 } : { x: 0, y: p.y };
        addStroke([toPx(p), toPx(foot)], 'aux', true);
        if (item.text) {
          const runs = labelRuns(item.text), s = sizeOf(runs, TICK_SIZE + 1), f = toPx(foot);
          const center = item.type === 'vguide' ? { x: f.x, y: f.y + (p.y >= 0 ? 5 + s.h / 2 : -5 - s.h / 2) } : { x: f.x + (p.x >= 0 ? -5 - s.w / 2 : 5 + s.w / 2), y: f.y };
          fixed.push({ id, runs, size: TICK_SIZE + 1, kind: 'guide', box: boxAt(center, runs, TICK_SIZE + 1) });
        }
        break;
      }
      case 'hline': case 'vline': {
        const a = spec.axes, k = item.values[0];
        const ends = item.type === 'hline' ? [toPx({ x: a.xMin, y: k }), toPx({ x: a.xMax, y: k })] : [toPx({ x: k, y: a.yMin }), toPx({ x: k, y: a.yMax })];
        addStroke(ends, 'aux', item.style !== 'solid', false, true);
        if (item.text) drawLabel(id, item.text, 'line', LABEL_SIZE, (w, h) => item.type === 'hline'
          ? [0.97, 0.85, 0.1, 0.03].flatMap(t => { const c = add(ends[0], scale(sub(ends[1], ends[0]), t)); return [beside(c, { x: 0, y: -1 }, w, h, 3), beside(c, { x: 0, y: 1 }, w, h, 3)]; })
          : [0.97, 0.85, 0.1, 0.03].flatMap(t => { const c = add(ends[0], scale(sub(ends[1], ends[0]), t)); return [beside(c, { x: 1, y: 0 }, w, h, 4), beside(c, { x: -1, y: 0 }, w, h, 4)]; }));
        break;
      }
      case 'area': {
        const f = functions.get(r[0])!, g = r[1] ? functions.get(r[1])! : () => 0;
        const lo = Math.min(item.values[0], item.values[1]), hi = Math.max(item.values[0], item.values[1]), n = 160;
        const top: Vec[] = [], bottom: Vec[] = [];
        for (let i = 0; i <= n; i++) { const x = lo + (hi - lo) * i / n; top.push(toPx({ x, y: f(x) })); bottom.push(toPx({ x, y: g(x) })); }
        fills.push({ d: pathOf([...top, ...bottom.reverse()], true), clip: true });
        break;
      }
    }
  }
  for (const c of curves) {
    const f = spec.functions.find(g => g.name === c.name)!;
    if (!f.label) continue;
    const flat = c.pieces.flat().filter(p => p.x >= frame.x && p.x <= frame.x + frame.w && p.y >= frame.y && p.y <= frame.y + frame.h);
    if (flat.length < 4) continue;
    drawLabel(`curve:${c.name}`, f.label, 'curve', LABEL_SIZE, (w, h) => [0.92, 0.82, 0.08, 0.18, 0.7, 0.3, 0.5].flatMap(t => {
      const i = Math.min(flat.length - 2, Math.max(1, Math.round(t * (flat.length - 1))));
      const along = norm(sub(flat[i + 1], flat[i - 1])), normal = { x: along.y, y: -along.x };
      return [beside(flat[i], normal, w, h, 6), beside(flat[i], scale(normal, -1), w, h, 6)];
    }));
  }

  // 4. points: dots, then labels into the widest free wedge
  for (const p of spec.points) {
    const q = px(p.name);
    if (p.mark !== 'none') dots.push({ x: q.x, y: q.y, open: p.mark === 'open' });
    if (p.label) pointLabelOrder.push(p.name);
  }
  const pointMovable = pointLabelOrder.map(name => {
    const p = spec.points.find(e => e.name === name)!, q = px(name);
    const dirs: number[] = [];
    for (const [a, b] of obstacles) {
      const da = dist(a, q), db = dist(b, q), len = dist(a, b);
      if (len < 1e-6) continue;
      if (da < 2) dirs.push(angleOf(sub(b, a)));
      else if (db < 2) dirs.push(angleOf(sub(a, b)));
      else {
        const t = dot(sub(q, a), sub(b, a)) / (len * len), close = dist(add(a, scale(sub(b, a), t)), q);
        if (t > 0 && t < 1 && close < 2) { dirs.push(angleOf(sub(b, a)), angleOf(sub(a, b))); }
      }
    }
    let preferred: number;
    const away = sub(q, centroid);
    if (!dirs.length) preferred = Math.hypot(away.x, away.y) > 1 ? angleOf(away) : -Math.PI / 4;
    else {
      const sorted = [...new Set(dirs.map(d => Math.round(((d + 2 * Math.PI) % (2 * Math.PI)) * 1000) / 1000))].sort((x, y) => x - y);
      let best = -1, bestMid = 0;
      for (let i = 0; i < sorted.length; i++) {
        const from = sorted[i], to = i + 1 < sorted.length ? sorted[i + 1] : sorted[0] + 2 * Math.PI, gap = to - from;
        const mid = from + gap / 2, bonus = Math.cos(mid - angleOf(away)) * 0.05;
        if (gap + bonus > best) { best = gap + bonus; bestMid = mid; }
      }
      preferred = bestMid;
    }
    const runs = labelRuns(p.label), size = POINT_SIZE, s = sizeOf(runs, size), gap = p.mark === 'none' ? 3 : 5;
    const candidates = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7, 8].flatMap(k => [gap, gap + 7].map(g => {
      const t = preferred + k * Math.PI / 8; return boxAt(beside(q, { x: Math.cos(t), y: Math.sin(t) }, s.w, s.h, g), runs, size);
    }));
    return { label: { id: `point:${name}`, runs, size, kind: 'point' as const }, candidates };
  });

  // 5. greedy placement: points first (they name the figure), then angles, lengths, curves, lines, notes
  const placed: SceneLabel[] = [...fixed];
  const dotBoxes = dots.map(d => ({ x: d.x - 3.5, y: d.y - 3.5, w: 7, h: 7 }));
  // Strokes bucketed in a 32 px grid: a label box only tests the strokes in the cells it covers (a dense graph has ~2000 strokes).
  const CELL = 32, grid = new Map<string, number[]>(), stamp = new Int32Array(obstacles.length);
  let query = 0;
  obstacles.forEach(([a, b], index) => {
    for (let cx = Math.floor(Math.min(a.x, b.x) / CELL); cx <= Math.floor(Math.max(a.x, b.x) / CELL); cx++)
      for (let cy = Math.floor(Math.min(a.y, b.y) / CELL); cy <= Math.floor(Math.max(a.y, b.y) / CELL); cy++) {
        const key = `${cx},${cy}`, cell = grid.get(key);
        if (cell) cell.push(index); else grid.set(key, [index]);
      }
  });
  /** How many strokes cross the box (each stroke counted once). */
  const strokeHits = (box: Box, stopAtOne = false) => {
    query++;
    let count = 0;
    for (let cx = Math.floor(box.x / CELL); cx <= Math.floor((box.x + box.w) / CELL); cx++)
      for (let cy = Math.floor(box.y / CELL); cy <= Math.floor((box.y + box.h) / CELL); cy++)
        for (const index of grid.get(`${cx},${cy}`) ?? []) {
          if (stamp[index] === query) continue;
          stamp[index] = query;
          if (segBoxHit(obstacles[index][0], obstacles[index][1], box) && (++count, stopAtOne)) return count;
        }
    return count;
  };
  const free = (box: Box) => !strokeHits(shrink(box, 1), true) && !dotBoxes.some(d => overlapArea(box, d) > 0)
    && !placed.some(other => overlapArea(box, other.box) > 0);
  for (const tick of ticks) {
    const box = tick.candidates.find(free) ?? (tick.required ? tick.candidates[0] : null);
    if (box) placed.push({ ...tick.label, box });
  }
  const allDots = spec.points.map(p => px(p.name));
  const plotBounds = graph ? { x: frame.x - 34, y: frame.y - 34, w: frame.w + 68, h: frame.h + 68 } : null;
  const score = (box: Box, rank: number, ownPoint: Vec | null) => {
    let cost = rank * 0.6;
    const inner = shrink(box, 1);
    for (const other of placed) { const o = overlapArea(box, other.box); if (o > 0) cost += 5000 + o * 10; }
    cost += 220 * strokeHits(inner);
    for (const d of dotBoxes) if (overlapArea(inner, d) > 0) cost += 400;
    for (const p of allDots) if (p !== ownPoint && p.x > inner.x && p.x < inner.x + inner.w && p.y > inner.y && p.y < inner.y + inner.h) cost += 300;
    if (plotBounds && overlapArea(box, plotBounds) < box.w * box.h - 0.5) cost += 800;
    return cost;
  };
  const order = { point: 0, angle: 1, length: 2, curve: 3, line: 4, text: 5 } as Record<string, number>;
  const queue = [...pointMovable.map((m, i) => ({ ...m, own: px(pointLabelOrder[i]) })), ...movable.map(m => ({ ...m, own: null as Vec | null }))]
    .sort((x, y) => (order[x.label.kind] ?? 9) - (order[y.label.kind] ?? 9));
  for (const entry of queue) {
    let best: Box | null = null, bestCost = Infinity;
    entry.candidates.forEach((box, rank) => { const c = score(box, rank, entry.own); if (c < bestCost - 1e-9) { bestCost = c; best = box; } });
    if (best) placed.push({ ...entry.label, box: best });
  }

  // 6. what is still wrong, and the final view box
  const overlaps: [string, string][] = [], crossings: string[] = [];
  for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) {
    const a = placed[i].box, b = placed[j].box, inter = overlapArea(a, b);
    if (!inter) continue;
    const iou = inter / (a.w * a.h + b.w * b.h - inter), contain = inter / Math.min(a.w * a.h, b.w * b.h);
    if (iou > 0.3 || contain > 0.6 || inter > 12) overlaps.push([placed[i].id, placed[j].id]);
  }
  for (const label of placed) if (label.kind !== 'tick' && strokeHits(shrink(label.box, 2), true)) crossings.push(label.id);
  const boxes: Box[] = [...placed.map(l => l.box), ...dotBoxes];
  if (graph) boxes.push({ x: frame.x - 4, y: frame.y - 14, w: frame.w + 18, h: frame.h + 18 });
  else for (const [a, b] of obstacles) boxes.push({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
  const u = union(boxes), pad = 8;
  const viewBox = { x: u.x - pad, y: u.y - pad, w: u.w + 2 * pad, h: u.h + 2 * pad };
  return { width: Math.round(viewBox.w), height: Math.round(viewBox.h), viewBox, clipRect: clipRect ? { x: clipRect.x - 1, y: clipRect.y - 1, w: clipRect.w + 2, h: clipRect.h + 2 } : null,
    lengths, labelIds: [...spec.points.map(p => `point:${p.name}`), ...spec.functions.map(f => `curve:${f.name}`), ...spec.items.map((item, i) => `${item.type}:${i}`)],
    points: Object.fromEntries(spec.points.map(p => [p.name, px(p.name)])), fills, strokes, dots, arrows, labels: placed, caption: spec.caption, overlaps, crossings };
}

export const angleBetween = angleAt;
