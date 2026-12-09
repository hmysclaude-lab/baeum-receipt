/**
 * Coordinates from constructions. Every point is computed in order from earlier points (the skills' "조건은 눈으로 맞추지 말고
 * 매크로로 계산한다"); a construction that has no answer (parallel lines, a line missing a circle) is an error, never a guess.
 */
import { compileExpr, type Fn } from './expr.ts';
import type { FigurePoint, FigureSpec } from './spec.ts';

export type Vec = { x: number; y: number };
export type SolvedFigure = { spec: FigureSpec; points: Map<string, Vec>; functions: Map<string, Fn> };

const EPS = 1e-9;
export const sub = (a: Vec, b: Vec): Vec => ({ x: a.x - b.x, y: a.y - b.y });
export const add = (a: Vec, b: Vec): Vec => ({ x: a.x + b.x, y: a.y + b.y });
export const scale = (a: Vec, k: number): Vec => ({ x: a.x * k, y: a.y * k });
export const dot = (a: Vec, b: Vec) => a.x * b.x + a.y * b.y;
export const cross = (a: Vec, b: Vec) => a.x * b.y - a.y * b.x;
export const dist = (a: Vec, b: Vec) => Math.hypot(a.x - b.x, a.y - b.y);
export const rad = (deg: number) => deg * Math.PI / 180;
export const deg = (r: number) => r * 180 / Math.PI;
const rotate = (v: Vec, r: number): Vec => ({ x: v.x * Math.cos(r) - v.y * Math.sin(r), y: v.x * Math.sin(r) + v.y * Math.cos(r) });
const unit = (v: Vec): Vec => { const n = Math.hypot(v.x, v.y); return { x: v.x / n, y: v.y / n }; };

/** The non-reflex angle AVB in degrees (0–180). */
export function angleAt(a: Vec, v: Vec, b: Vec): number {
  const u = sub(a, v), w = sub(b, v);
  return deg(Math.atan2(Math.abs(cross(u, w)), dot(u, w)));
}
export function lineIntersection(a: Vec, b: Vec, c: Vec, d: Vec): Vec | null {
  const r = sub(b, a), s = sub(d, c), den = cross(r, s);
  const size = Math.max(Math.hypot(r.x, r.y) * Math.hypot(s.x, s.y), EPS);
  if (Math.abs(den) / size < 1e-7) return null;
  const t = cross(sub(c, a), s) / den;
  return add(a, scale(r, t));
}
export function foot(p: Vec, a: Vec, b: Vec): Vec {
  const d = sub(b, a), t = dot(sub(p, a), d) / dot(d, d);
  return add(a, scale(d, t));
}
function circumcenter(a: Vec, b: Vec, c: Vec): Vec | null {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < EPS) return null;
  const a2 = dot(a, a), b2 = dot(b, b), c2 = dot(c, c);
  return { x: (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d, y: (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d };
}

function solvePoint(p: FigurePoint, at: (name: string) => Vec, fn: (name: string) => Fn): Vec {
  const r = p.refs, v = p.values;
  const need = (refs: number | number[], values: number | number[]) => {
    const okRefs = Array.isArray(refs) ? refs.includes(r.length) : r.length === refs;
    const okValues = Array.isArray(values) ? values.includes(v.length) : v.length === values;
    if (!okRefs || !okValues) throw new Error(`점 ${p.name}(${p.rule})의 refs·values 개수를 확인하세요.`);
  };
  const collinear3 = (a: Vec, b: Vec, c: Vec) => Math.abs(cross(sub(b, a), sub(c, a))) < 1e-9 * Math.max(1, dist(a, b) * dist(a, c));
  switch (p.rule) {
    case 'xy': need(0, 2); return { x: v[0], y: v[1] };
    case 'polar': {
      need([1, 2], 2);
      const base = at(r[0]);
      if (r.length === 1) return add(base, scale({ x: Math.cos(rad(v[1])), y: Math.sin(rad(v[1])) }, v[0]));
      const dir = sub(at(r[1]), base);
      if (Math.hypot(dir.x, dir.y) < EPS) throw new Error(`점 ${p.name}: 기준 방향의 두 점이 같습니다.`);
      return add(base, scale(rotate(unit(dir), rad(v[1])), v[0]));
    }
    case 'along': {
      need(2, 1);
      const a = at(r[0]), d = sub(at(r[1]), a);
      if (Math.hypot(d.x, d.y) < EPS) throw new Error(`점 ${p.name}: 두 점이 같습니다.`);
      return add(a, scale(unit(d), v[0]));
    }
    case 'midpoint': need(2, 0); return scale(add(at(r[0]), at(r[1])), 0.5);
    case 'divide': {
      need(2, 2);
      if (!(v[0] > 0 && v[1] > 0)) throw new Error(`점 ${p.name}: 내분 비 m:n은 양수여야 합니다.`);
      const a = at(r[0]), b = at(r[1]);
      return add(a, scale(sub(b, a), v[0] / (v[0] + v[1])));
    }
    case 'foot': {
      need(3, 0);
      const a = at(r[1]), b = at(r[2]);
      if (dist(a, b) < EPS) throw new Error(`점 ${p.name}: 직선을 정하는 두 점이 같습니다.`);
      return foot(at(r[0]), a, b);
    }
    case 'intersect': {
      need(4, 0);
      const x = lineIntersection(at(r[0]), at(r[1]), at(r[2]), at(r[3]));
      if (!x) throw new Error(`점 ${p.name}: 두 직선이 평행해서 만나지 않습니다.`);
      return x;
    }
    case 'circumcenter': case 'incenter': case 'centroid': case 'orthocenter': {
      need(3, 0);
      const a = at(r[0]), b = at(r[1]), c = at(r[2]);
      if (collinear3(a, b, c)) throw new Error(`점 ${p.name}: 세 점이 한 직선 위에 있어 삼각형이 아닙니다.`);
      if (p.rule === 'centroid') return scale(add(add(a, b), c), 1 / 3);
      const o = circumcenter(a, b, c)!;
      if (p.rule === 'circumcenter') return o;
      if (p.rule === 'orthocenter') return sub(add(add(a, b), c), scale(o, 2));
      const la = dist(b, c), lb = dist(c, a), lc = dist(a, b), s = la + lb + lc;
      return { x: (la * a.x + lb * b.x + lc * c.x) / s, y: (la * a.y + lb * b.y + lc * c.y) / s };
    }
    case 'rotate': { need(2, 1); const c = at(r[1]); return add(c, rotate(sub(at(r[0]), c), rad(v[0]))); }
    case 'reflect': {
      need([2, 3], 0);
      if (r.length === 2) return sub(scale(at(r[1]), 2), at(r[0]));
      const a = at(r[1]), b = at(r[2]);
      if (dist(a, b) < EPS) throw new Error(`점 ${p.name}: 대칭축을 정하는 두 점이 같습니다.`);
      return sub(scale(foot(at(r[0]), a, b), 2), at(r[0]));
    }
    case 'translate': need(3, 0); return add(at(r[0]), sub(at(r[2]), at(r[1])));
    case 'line-circle': {
      need([3, 4], r.length === 3 ? 2 : 1);
      const a = at(r[0]), b = at(r[1]), o = at(r[2]);
      const radius = r.length === 4 ? dist(o, at(r[3])) : v[0], k = v[v.length - 1];
      if (!(radius > EPS) || (k !== 0 && k !== 1)) throw new Error(`점 ${p.name}: 반지름(양수)과 고르는 번호(0 또는 1)를 확인하세요.`);
      const d = sub(b, a), f = sub(a, o), A = dot(d, d), B = 2 * dot(f, d), C = dot(f, f) - radius * radius;
      if (A < EPS) throw new Error(`점 ${p.name}: 직선을 정하는 두 점이 같습니다.`);
      const disc = B * B - 4 * A * C;
      if (disc < -1e-9 * Math.max(1, B * B)) throw new Error(`점 ${p.name}: 직선과 원이 만나지 않습니다.`);
      const root = Math.sqrt(Math.max(0, disc)), t1 = (-B - root) / (2 * A), t2 = (-B + root) / (2 * A);
      const [near, far] = Math.abs(t1) <= Math.abs(t2) ? [t1, t2] : [t2, t1];
      return add(a, scale(d, k === 0 ? near : far));
    }
    case 'circle-circle': {
      need(2, 3);
      const o1 = at(r[0]), o2 = at(r[1]), [r1, r2, side] = v, d = dist(o1, o2);
      if (!(r1 > EPS && r2 > EPS) || (side !== 1 && side !== -1)) throw new Error(`점 ${p.name}: 두 반지름(양수)과 방향(1 또는 −1)을 확인하세요.`);
      if (d < EPS || d > r1 + r2 + 1e-9 || d < Math.abs(r1 - r2) - 1e-9) throw new Error(`점 ${p.name}: 두 원이 만나지 않습니다(삼각형이 될 수 없는 길이).`);
      const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, r1 * r1 - a * a));
      const e = unit(sub(o2, o1)), base = add(o1, scale(e, a)), normal = { x: -e.y, y: e.x };
      return add(base, scale(normal, h * side));
    }
    case 'on-graph': {
      need(1, 1);
      const y = fn(r[0])(v[0]);
      if (!Number.isFinite(y)) throw new Error(`점 ${p.name}: x=${v[0]}에서 함수 ${r[0]}의 값이 없습니다.`);
      return { x: v[0], y };
    }
  }
}

/** Solve every point and compile every function. Throws a Korean sentence naming the first point that cannot be made. */
export function solveFigure(spec: FigureSpec): SolvedFigure {
  const functions = new Map<string, Fn>();
  for (const f of spec.functions) {
    try { functions.set(f.name, compileExpr(f.expr)); }
    catch (cause) { throw new Error(`함수 ${f.name}의 식: ${cause instanceof Error ? cause.message : '형식을 확인하세요.'}`); }
  }
  if (spec.kind === 'geometry' && spec.functions.length) throw new Error('기하 그림에는 함수를 넣지 않습니다(좌표평면은 graph).');
  const points = new Map<string, Vec>();
  const fn = (name: string) => { const f = functions.get(name); if (!f) throw new Error(`없는 함수를 썼습니다: ${name}`); return f; };
  for (const p of spec.points) {
    const at = (name: string) => {
      const found = points.get(name);
      if (!found) throw new Error(`점 ${p.name}이 아직 정의되지 않은 점 ${name}을 씁니다(앞에서 먼저 정의하세요).`);
      return found;
    };
    if (p.rule === 'on-graph' && spec.kind !== 'graph') throw new Error(`점 ${p.name}: 그래프 위의 점은 graph 그림에서만 씁니다.`);
    const value = solvePoint(p, at, fn);
    if (!Number.isFinite(value.x) || !Number.isFinite(value.y) || Math.abs(value.x) > 1e4 || Math.abs(value.y) > 1e4)
      throw new Error(`점 ${p.name}의 좌표가 너무 크거나 계산되지 않습니다.`);
    points.set(p.name, value);
  }
  return { spec, points, functions };
}
