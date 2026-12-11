/**
 * 배움잇다's own step between the shared layout and the shared SVG writer: rule 「겹친 채움은 뺀다」.
 *
 * The figure spec (ati-figure/1, read by ATIMATH too) has one way to shade, `style: "fill"`, and the shared renderer
 * paints every fill the same light grey on top of the others. 「큰 원에서 작은 원을 뺀 색칠한 부분」 therefore could not be
 * drawn: the model filled the big disc and the small one stayed grey (the user's screenshot, 2026-12-11 08:06).
 *
 * Here a filled closed shape lying wholly inside another filled shape is a hole: its outline, turned the other way
 * round, is appended to the outer fill's path, so the renderer's default nonzero rule leaves it white, and its own fill
 * is dropped. A filled shape inside that hole is shaded again (depth alternates: 0 shaded, 1 white, 2 shaded, ...).
 * Nothing is painted white on top (the grid and the lines under a hole stay visible); outlines are not touched; fills
 * that are apart or only partly overlap stay exactly as they were. A scene with no nested fills comes back as the same
 * object, so the SVG is character for character the shared renderer's.
 *
 * How "wholly inside" is decided, for every fill the layout writes (polygon, sampled circle, arc sector, area under a
 * graph; one closed "M … L … Z" outline each):
 * - Only a single closed outline that does not cross or touch itself takes part. Anything else (a bowtie polygon, an
 *   area between two crossing graphs, an unknown path) is left as it is and is never a hole or a container.
 * - B lies inside A when every point of B's outline is inside A or within a tolerance of A's outline (circles are
 *   72-gons, arcs 48 samples, coordinates rounded to 0.01 px, so a shape touching from inside, or a square inscribed
 *   in a circle, must still count). For a convex A the vertices of B suffice; for a non-convex A the outline of B is
 *   sampled no farther apart than the tolerance and no vertex of A may lie deep inside B (A's outline cannot run
 *   through B).
 * - Mutually inside (the same shape written twice) is one shape: copies of a hole are all dropped; copies of a shaded
 *   shape all keep their fill (as the shared renderer drew them) and all get its holes.
 * - Depth is the longest chain of containers. A shape inside two partly overlapping fills is a hole in both.
 * - Holes that partly overlap each other are cut as their union (inclusion–exclusion with clipped intersections), so
 *   the overlap stays white too. Clipping needs one of each pair convex; when it is not, the plain holes are used.
 * - A scene too large to analyse within a fixed amount of work is drawn exactly as before.
 *
 * Pure and deterministic, no DOM: the browser, the tests and the driver's probe call the same code.
 */
import { gateFigure } from './gate.ts';
import type { FigureScene, SceneFill } from './layout.ts';
import { applyFigurePresentation, readFigurePresentation } from './presentation.ts';
import { sceneSvg } from './render.ts';

type Pt = { x: number; y: number };
type Bounds = { x0: number; y0: number; x1: number; y1: number };
/** A fill this rule can reason about: one closed outline that neither crosses nor touches itself. */
type Shape = { index: number; clip: boolean; pts: Pt[]; sign: 1 | -1; area: number; perimeter: number; box: Bounds; convex: boolean };
/** A piece of the region cut out of a shaded shape: `count` holes meet there (inclusion–exclusion). */
type Piece = { pts: Pt[]; convex: boolean; count: number };

/** Point-to-edge tests allowed for one scene (a few tens of milliseconds at most). Past it, the scene is drawn as before. */
const WORK_LIMIT = 20_000_000;
const MAX_FILLS = 64;
const MAX_PATH_CHARS = 200_000;
/** Pieces for one group of overlapping holes. Past it, the group's holes are cut one by one. */
const MAX_PIECES = 128;
/** How far (scene px) a vertex may sit inside its hull and the outline still count as convex (layout rounds to 0.01 px). */
const CONVEX_SLACK = 0.05;
/** Areas at or under this (px²) are empty: touching shapes do not overlap, a sliver is not a shape. */
const AREA_EPS = 0.01;
/** Distance (px) at which two edges of one outline touch. */
const TOUCH = 1e-6;
const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i;

class TooMuchWork extends Error {}

/** Same number format as the layout and the renderer: at most two decimals. */
const fmt = (value: number) => (Math.round(value * 100) / 100).toString();
const twiceArea = (pts: readonly Pt[]) => {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; sum += a.x * b.y - b.x * a.y; }
  return sum;
};
const orient = (a: Pt, b: Pt, c: Pt) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
function segmentDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
function ringDistance(pts: readonly Pt[], p: Pt): number {
  let best = Infinity;
  for (let i = 0; i < pts.length; i++) best = Math.min(best, segmentDistance(p, pts[i], pts[(i + 1) % pts.length]));
  return best;
}
/** Crossing number; for a simple outline the same answer as the renderer's nonzero rule. */
function insideRing(pts: readonly Pt[], p: Pt): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
function boundsOf(pts: readonly Pt[]): Bounds {
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const p of pts) { box.x0 = Math.min(box.x0, p.x); box.y0 = Math.min(box.y0, p.y); box.x1 = Math.max(box.x1, p.x); box.y1 = Math.max(box.y1, p.y); }
  return box;
}
function segmentsMeet(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true;
  return segmentDistance(c, a, b) <= TOUCH || segmentDistance(d, a, b) <= TOUCH || segmentDistance(a, c, d) <= TOUCH || segmentDistance(b, c, d) <= TOUCH;
}

/** The outline of one layout fill, "M x y L x y … Z" and nothing else; repeated points (a circle's closing one) removed. */
function readOutline(d: unknown): Pt[] | null {
  if (typeof d !== 'string' || d.length > MAX_PATH_CHARS) return null;
  const tokens = d.match(/[MLZ]|[^\sMLZ]+/g);
  if (!tokens || tokens[0] !== 'M' || tokens[tokens.length - 1] !== 'Z') return null;
  const raw: Pt[] = [];
  let i = 0;
  for (; i < tokens.length - 1; i += 3) {
    const xs = tokens[i + 1], ys = tokens[i + 2];
    if (tokens[i] !== (raw.length ? 'L' : 'M') || !xs || !ys || !NUMBER.test(xs) || !NUMBER.test(ys)) return null;
    const x = Number(xs), y = Number(ys);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    raw.push({ x, y });
  }
  if (i !== tokens.length - 1) return null;
  const pts: Pt[] = [];
  for (const p of raw) { const q = pts[pts.length - 1]; if (!q || q.x !== p.x || q.y !== p.y) pts.push(p); }
  while (pts.length > 1 && pts[0].x === pts[pts.length - 1].x && pts[0].y === pts[pts.length - 1].y) pts.pop();
  return pts.length >= 3 ? pts : null;
}

/** Andrew's monotone chain, counter-clockwise in the usual (y up) sense of `orient`. */
function hullOf(pts: readonly Pt[]): Pt[] {
  const sorted = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  const half = (list: Pt[]) => {
    const out: Pt[] = [];
    for (const p of list) {
      while (out.length >= 2 && orient(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...half(sorted), ...half([...sorted].reverse())];
}

function shapeOf(fill: SceneFill, index: number, spend: (n: number) => void): Shape | null {
  const pts = readOutline(fill?.d);
  if (!pts) return null;
  const twice = twiceArea(pts), area = Math.abs(twice) / 2;
  if (!(area > AREA_EPS)) return null;
  const n = pts.length;
  spend(n * n);
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const ax0 = Math.min(a.x, b.x) - TOUCH, ax1 = Math.max(a.x, b.x) + TOUCH, ay0 = Math.min(a.y, b.y) - TOUCH, ay1 = Math.max(a.y, b.y) + TOUCH;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = pts[j], d = pts[(j + 1) % n];
      if (Math.max(c.x, d.x) < ax0 || Math.min(c.x, d.x) > ax1 || Math.max(c.y, d.y) < ay0 || Math.min(c.y, d.y) > ay1) continue;
      if (segmentsMeet(a, b, c, d)) return null;
    }
  }
  let perimeter = 0;
  for (let i = 0; i < n; i++) perimeter += Math.hypot(pts[(i + 1) % n].x - pts[i].x, pts[(i + 1) % n].y - pts[i].y);
  const hull = hullOf(pts);
  spend(n * hull.length);
  const convex = hull.length >= 3 && pts.every(p => ringDistance(hull, p) <= CONVEX_SLACK);
  return { index, clip: Boolean(fill.clip), pts, sign: twice > 0 ? 1 : -1, area, perimeter, box: boundsOf(pts), convex };
}

/** Inner lies wholly inside outer, up to `tol` scene px (see the file comment). */
function liesInside(outer: Shape, inner: Shape, tol: number, spend: (n: number) => void): boolean {
  if (outer.clip !== inner.clip) return false;
  const a = outer.box, b = inner.box;
  if (b.x0 < a.x0 - tol || b.y0 < a.y0 - tol || b.x1 > a.x1 + tol || b.y1 > a.y1 + tol) return false;
  if (inner.area > outer.area + outer.perimeter * tol + Math.PI * tol * tol) return false;
  const near = (p: Pt) => { spend(2 * outer.pts.length); return insideRing(outer.pts, p) || ringDistance(outer.pts, p) <= tol; };
  if (outer.convex) return inner.pts.every(near);
  const n = inner.pts.length;
  for (let i = 0; i < n; i++) {
    const p = inner.pts[i], q = inner.pts[(i + 1) % n];
    const steps = Math.max(1, Math.ceil(Math.hypot(q.x - p.x, q.y - p.y) / tol));
    for (let k = 0; k < steps; k++) if (!near({ x: p.x + (q.x - p.x) * k / steps, y: p.y + (q.y - p.y) * k / steps })) return false;
  }
  for (const v of outer.pts) {
    spend(2 * n);
    if (insideRing(inner.pts, v) && ringDistance(inner.pts, v) > tol) return false;
  }
  return true;
}

/** Sutherland–Hodgman: the part of `subject` (any outline) inside the convex outline `clip`. */
function clipByConvex(subject: readonly Pt[], clip: readonly Pt[], spend: (n: number) => void): Pt[] {
  const side = twiceArea(clip) > 0 ? 1 : -1;
  let out: Pt[] = [...subject];
  for (let i = 0; i < clip.length && out.length; i++) {
    const a = clip[i], b = clip[(i + 1) % clip.length], input = out;
    spend(input.length);
    out = [];
    const inside = (p: Pt) => side * orient(a, b, p) >= 0;
    const cut = (p: Pt, q: Pt): Pt => {
      const dp = orient(a, b, p), dq = orient(a, b, q), t = dp / (dp - dq);
      return { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
    };
    for (let j = 0; j < input.length; j++) {
      const prev = input[(j + input.length - 1) % input.length], cur = input[j];
      if (inside(cur)) { if (!inside(prev)) out.push(cut(prev, cur)); out.push(cur); }
      else if (inside(prev)) out.push(cut(prev, cur));
    }
  }
  return out;
}

/** The common part of a piece and one more hole, or null when neither is convex (cannot be clipped here). */
function meet(piece: Piece, hole: Shape, spend: (n: number) => void): Piece | null {
  if (hole.convex) return { pts: clipByConvex(piece.pts, hole.pts, spend), convex: piece.convex, count: piece.count + 1 };
  if (piece.convex) return { pts: clipByConvex(hole.pts, piece.pts, spend), convex: false, count: piece.count + 1 };
  return null;
}

/** Do two non-convex holes share any area? Only asked when the answer decides whether a clip is needed. */
function outlinesOverlap(a: Shape, b: Shape, spend: (n: number) => void): boolean {
  spend(a.pts.length * b.pts.length);
  for (let i = 0; i < a.pts.length; i++) for (let j = 0; j < b.pts.length; j++)
    if (segmentsMeet(a.pts[i], a.pts[(i + 1) % a.pts.length], b.pts[j], b.pts[(j + 1) % b.pts.length])) return true;
  return insideRing(a.pts, b.pts[0]) || insideRing(b.pts, a.pts[0]);
}

/**
 * The pieces that cut the union of `holes` out of a shaded shape: each hole once, and where k holes meet, their common
 * part once more, turned the hole's way when k is odd and the shaded shape's way when k is even. The winding inside
 * the union is then 0 and outside it unchanged.
 */
function cutPieces(holes: readonly Shape[], spend: (n: number) => void): Piece[] {
  const boxesMeet = (a: Bounds, b: Bounds) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
  const n = holes.length;
  const linked = holes.map(() => new Array<boolean>(n).fill(false));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const a = holes[i], b = holes[j];
    if (!boxesMeet(a.box, b.box)) continue;
    const both = meet({ pts: a.pts, convex: a.convex, count: 1 }, b, spend);
    linked[i][j] = linked[j][i] = both ? Math.abs(twiceArea(both.pts)) / 2 > AREA_EPS : outlinesOverlap(a, b, spend);
  }
  const pieces: Piece[] = [], seen = new Array<boolean>(n).fill(false);
  for (let start = 0; start < n; start++) {
    if (seen[start]) continue;
    const group: number[] = [];
    for (const queue = [start]; queue.length;) {
      const i = queue.pop()!;
      if (seen[i]) continue;
      seen[i] = true; group.push(i);
      for (let j = 0; j < n; j++) if (linked[i][j] && !seen[j]) queue.push(j);
    }
    group.sort((x, y) => x - y);
    const singles = group.map(i => ({ pts: holes[i].pts, convex: holes[i].convex, count: 1 }));
    if (group.length === 1) { pieces.push(...singles); continue; }
    const found: Piece[] = [];
    const walk = (from: number, piece: Piece): boolean => {
      for (let k = from; k < group.length; k++) {
        const next = meet(piece, holes[group[k]], spend);
        if (!next) return false;
        if (!(Math.abs(twiceArea(next.pts)) / 2 > AREA_EPS)) continue;
        found.push(next);
        if (found.length > MAX_PIECES || !walk(k + 1, next)) return false;
      }
      return true;
    };
    const exact = singles.every((single, k) => (found.push(single), walk(k + 1, single)));
    pieces.push(...(exact ? found : singles));
  }
  return pieces;
}

/** "M x y L … Z" turned so that its signed area has the wanted sign. */
function outlinePath(pts: readonly Pt[], sign: 1 | -1): string {
  const list = (twiceArea(pts) > 0 ? 1 : -1) === sign ? pts : [...pts].reverse();
  return list.map((p, i) => `${i ? 'L' : 'M'}${fmt(p.x)} ${fmt(p.y)}`).join(' ') + ' Z';
}

function tolerance(scene: FigureScene): number {
  const v = scene.viewBox, size = v && Number.isFinite(v.w) && Number.isFinite(v.h) ? Math.max(v.w, v.h) : 400;
  return Math.min(3, Math.max(0.5, size * 0.0025));
}

function cut(scene: FigureScene): FigureScene {
  const fills = scene?.fills;
  if (!Array.isArray(fills) || fills.length < 2 || fills.length > MAX_FILLS) return scene;
  let work = 0;
  const spend = (amount: number) => { work += amount; if (work > WORK_LIMIT) throw new TooMuchWork(); };
  const shapes = fills.map((fill, index) => shapeOf(fill, index, spend)).filter((shape): shape is Shape => shape !== null);
  const n = shapes.length;
  if (n < 2) return scene;
  const tol = tolerance(scene);
  // within[i][j]: shape j lies inside shape i (then closed under "inside of inside").
  const within = shapes.map((outer, i) => shapes.map((inner, j) => i !== j && liesInside(outer, inner, tol, spend)));
  if (!within.some(row => row.some(Boolean))) return scene;
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) if (within[i][k]) for (let j = 0; j < n; j++) if (within[k][j]) within[i][j] = true;
  // Shapes inside each other are one shape written more than once.
  const classes: number[][] = [], classOf = new Array<number>(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (classOf[i] >= 0) continue;
    const members = [i, ...shapes.map((_, j) => j).filter(j => j > i && within[i][j] && within[j][i])];
    for (const j of members) classOf[j] = classes.length;
    classes.push(members);
  }
  const m = classes.length;
  const inside = (u: number, v: number) => u !== v && within[classes[u][0]][classes[v][0]];
  const ids = classes.map((_, u) => u);
  const containers = ids.map(v => ids.filter(u => inside(u, v)));
  const depth = new Array<number>(m).fill(0);
  for (const v of [...ids].sort((a, b) => containers[a].length - containers[b].length))
    for (const u of containers[v]) depth[v] = Math.max(depth[v], depth[u] + 1);
  const dropped = new Set<number>(), holed = new Map<number, string>();
  for (const u of ids) {
    if (depth[u] % 2 === 1) { for (const i of classes[u]) dropped.add(shapes[i].index); continue; }
    const direct = ids.filter(v => inside(u, v) && !ids.some(w => w !== v && inside(u, w) && inside(w, v)));
    if (!direct.length) continue;
    const pieces = cutPieces(direct.map(v => shapes[classes[v][0]]), spend);
    for (const i of classes[u]) {
      const sign = shapes[i].sign;
      holed.set(shapes[i].index, pieces.map(piece => outlinePath(piece.pts, (piece.count % 2 ? -sign : sign) as 1 | -1)).join(' '));
    }
  }
  if (!dropped.size && !holed.size) return scene;
  return { ...scene, fills: fills.flatMap((fill, index) => dropped.has(index) ? [] : holed.has(index) ? [{ ...fill, d: `${fill.d} ${holed.get(index)}` }] : [fill]) };
}

/**
 * Rule 「겹친 채움은 뺀다」 on a laid-out scene (see the file comment). Pure: the scene passed in is never changed; when
 * nothing is nested, or anything about the fills cannot be read, the same scene comes back.
 */
export function cutNestedFills(scene: FigureScene): FigureScene {
  try { return cut(scene); }
  catch { return scene; }
}

/**
 * The figure as 배움잇다 draws it, as SVG text: gate → the teacher's label edits (presentation) → cutNestedFills → the
 * shared SVG writer, the steps FigureView takes plus one. Character for character the shared renderer's when no fill is
 * nested; null when the gate refuses the figure. BaeumFigureView draws the same picture.
 */
export function baeumFigureSvg(figure: unknown, presentation?: unknown): string | null {
  try {
    const result = gateFigure(figure);
    if (!result.ok) return null;
    return sceneSvg(cutNestedFills(applyFigurePresentation(result.scene, readFigurePresentation(presentation, figure, result.scene))));
  } catch { return null; }
}
