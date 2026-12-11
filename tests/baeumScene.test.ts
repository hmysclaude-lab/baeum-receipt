/**
 * Rule 「겹친 채움은 뺀다」 (src/lib/figure/baeumScene.ts, src/components/figure/BaeumFigureView.tsx).
 *
 * What is held here: a filled shape wholly inside another filled shape is drawn white and a shape inside that is shaded
 * again; holes are made by the path's winding, never by painting white; fills that are apart or only partly overlap,
 * outlines, labels and every figure without nested fills come out character for character as the shared renderer
 * draws them; the scene passed in is never changed; anything unreadable is left alone; and the app's figure element
 * (ExamItem → BaeumFigureView) shows exactly that picture.
 *
 * Shading is read the way the driver's probe reads it: the nonzero winding of a point against each grey fill path.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { baeumFigureSvg, cutNestedFills } from '../src/lib/figure/baeumScene.ts';
import { gateFigure } from '../src/lib/figure/gate.ts';
import type { FigureScene } from '../src/lib/figure/layout.ts';
import { applyFigurePresentation, figureSourceKey, readFigurePresentation } from '../src/lib/figure/presentation.ts';
import { sceneSvg } from '../src/lib/figure/render.ts';
import { FigureView } from '../src/lib/figure/FigureView.tsx';
import type { FigureItem, FigurePoint, FigureSpec } from '../src/lib/figure/spec.ts';
import { BaeumFigureView } from '../src/components/figure/BaeumFigureView.tsx';
import { ExamItem } from '../src/components/exam/ExamItem.tsx';
import * as prompts from '../worker/ai/prompts.ts';

type Vec = { x: number; y: number };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const ZERO_AXES = { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false };
const pt = (name: string, x: number, y: number, mark: FigurePoint['mark'] = 'none', label = ''): FigurePoint => ({ name, rule: 'xy', refs: [], values: [x, y], mark, label });
const item = (type: FigureItem['type'], refs: string[], style: FigureItem['style'] = 'solid', values: number[] = [], text = ''): FigureItem => ({ type, refs, values, text, style });
const fill = (type: FigureItem['type'], refs: string[], values: number[] = []) => item(type, refs, 'fill', values);
const geometry = (caption: string, points: FigurePoint[], items: FigureItem[]): FigureSpec =>
  ({ schemaVersion: 'ati-figure/1', kind: 'geometry', caption, axes: { ...ZERO_AXES }, points, functions: [], items, checks: [] });

/** The gate's result for a fixture; a fixture the gate refuses is a broken test, not a pass. */
function gated(spec: unknown) {
  const result = gateFigure(clone(spec));
  if (!result.ok) throw new Error(`fixture refused by the gate: ${result.errors.join(' | ')}`);
  return result;
}
/** What the shared renderer (FigureView's path) draws for the same figure. */
const sharedSvg = (spec: unknown, presentation?: unknown) => {
  const result = gated(spec);
  return sceneSvg(applyFigurePresentation(result.scene, readFigurePresentation(presentation, spec, result.scene)));
};
const drawn = (spec: unknown, presentation?: unknown) => {
  const svg = baeumFigureSvg(clone(spec), presentation);
  if (svg === null) throw new Error('baeumFigureSvg refused a fixture the gate accepts');
  return svg;
};

const fillPaths = (svg: string) => [...svg.matchAll(/<path d="([^"]+)" fill="#d9d9d9"[^>]*>/g)].map(match => match[1]);
const outlines = (svg: string) => [...svg.matchAll(/<path[^>]*stroke="#111"[^>]*\/>/g)].map(match => match[0]);
const withoutFills = (svg: string) => svg.replace(/<path d="[^"]+" fill="#d9d9d9"[^>]*\/>/g, '');
/** Nonzero winding of p against a path of M/L/Z subpaths (the probe's reading). */
function winding(d: string, p: Vec): number {
  let w = 0;
  for (const sub of d.split(/(?=M)/).map(s => s.trim()).filter(Boolean)) {
    const nums = sub.replace(/[MLZ]/g, ' ').trim().split(/[\s,]+/).map(Number);
    const pts: [number, number][] = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
    for (let i = 0; i < pts.length; i++) {
      const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
      const cross = (x2 - x1) * (p.y - y1) - (p.x - x1) * (y2 - y1);
      if (y1 <= p.y) { if (y2 > p.y && cross > 0) w++; } else if (y2 <= p.y && cross < 0) w--;
    }
  }
  return w;
}
const shadedAt = (svg: string, p: Vec) => fillPaths(svg).some(d => winding(d, p) !== 0);
/** Scene pixels of a world point of a geometry figure (one scale, y flipped), from two of its xy points. */
function pixels(spec: FigureSpec): (x: number, y: number) => Vec {
  const scene = gated(spec).scene, xy = spec.points.filter(p => p.rule === 'xy');
  const a = xy[0], b = xy.find(p => p.values[0] !== a.values[0])!;
  const pa = scene.points[a.name], pb = scene.points[b.name], s = (pb.x - pa.x) / (b.values[0] - a.values[0]);
  return (x, y) => ({ x: pa.x + (x - a.values[0]) * s, y: pa.y - (y - a.values[1]) * s });
}
/** "shaded" / "white" at each world point, for one readable assertion per figure. */
const reading = (spec: FigureSpec, at: [number, number][]) => {
  const svg = drawn(spec), px = pixels(spec);
  return at.map(([x, y]) => shadedAt(svg, px(x, y)) ? 'shaded' : 'white');
};
const decodeImg = (html: string) => {
  const src = /<img src="data:image\/svg\+xml;base64,([^"]+)"/.exec(html)?.[1];
  if (!src) throw new Error('no drawn figure in the markup');
  return Buffer.from(src, 'base64').toString('utf8');
};

/* ─────────── fixtures ─────────── */
const O = pt('O', 0, 0, 'dot', 'O');
/** The probe's ring: big circle radius 4, small circle radius 2, both filled. */
const RING = geometry('큰 원에서 작은 원을 뺀 색칠한 부분', [O, pt('A', 4, 0), pt('B', 2, 0)], [fill('circle', ['O', 'A']), fill('circle', ['O', 'B'])]);
/** The user's screenshot (2026-12-11 08:06): radius 8 big circle, diameter 8 small circle, dashed radius and diameter. */
const USER_RING = geometry('반지름이 8인 큰 원 안에 지름이 8인 작은 원', [O, pt('T', 0, 8), pt('L', -4, 0), pt('R', 4, 0)], [
  fill('circle', ['O', 'T']), fill('circle', ['O', 'R']), item('segment', ['O', 'T'], 'dashed'), item('segment', ['L', 'R'], 'dashed'),
  item('length', ['O', 'T'], 'solid', [], '8'), item('length', ['L', 'R'], 'solid', [], '8')]);
const SQUARE_HOLE = geometry('정사각형에서 원을 뺀 색칠한 부분', [pt('P', -4, -4), pt('Q', 4, -4), pt('R', 4, 4), pt('S', -4, 4), O, pt('B', 2, 0)],
  [fill('polygon', ['P', 'Q', 'R', 'S']), fill('circle', ['O', 'B'])]);
/** A square inscribed in the circle: its corners lie on the circle (the outlines touch). */
const CIRCLE_MINUS_SQUARE = geometry('원에서 내접하는 정사각형을 뺀 색칠한 부분', [O, pt('A', 4, 0), pt('B', 0, 4), pt('C', -4, 0), pt('D', 0, -4)],
  [fill('circle', ['O', 'A']), fill('polygon', ['A', 'B', 'C', 'D'])]);
const concentric = (radii: number[]) => geometry('동심원', [O, ...radii.map((r, i) => pt('ABCDEFGHIJKLMNPQRSTUVWXYZ'[i], r, 0))],
  radii.map((_, i) => fill('circle', ['O', 'ABCDEFGHIJKLMNPQRSTUVWXYZ'[i]])));
const SINGLE_FILL = geometry('색칠한 삼각형 ABC', [pt('A', 0, 0, 'none', 'A'), pt('B', 5, 0, 'none', 'B'), pt('C', 1, 3, 'none', 'C')], [fill('polygon', ['A', 'B', 'C'])]);
const SHADED_GRAPH: FigureSpec = {
  schemaVersion: 'ati-figure/1', kind: 'graph', caption: '곡선 아래 색칠한 넓이',
  axes: { xMin: -1, xMax: 4, yMin: -1, yMax: 5, xStep: 1, yStep: 1, xName: 'x', yName: 'y', equal: false, grid: true },
  points: [], functions: [{ name: 'f', expr: 'x^2/4+1', min: 0, max: 0, style: 'solid', label: '' }],
  items: [item('curve', ['f']), item('area', ['f'], 'solid', [0, 3])], checks: [],
};

describe('cutNestedFills: a filled shape inside a filled shape is a hole', () => {
  it('the probe ring: white centre, shaded band, nothing outside', () => {
    expect(reading(RING, [[0, 0], [1.9, 0], [0, 3], [-2.5, -2.5], [0, 4.4]])).toEqual(['white', 'white', 'shaded', 'shaded', 'white']);
  });

  it('the hole is the outer fill\'s own path with the inner outline appended the other way round (no white paint)', () => {
    const scene = gated(RING).scene, cut = cutNestedFills(scene);
    expect(cut.fills).toHaveLength(1);
    const [outer, inner] = scene.fills;
    expect(cut.fills[0].d.startsWith(`${outer.d} M`)).toBe(true);
    const subpaths = cut.fills[0].d.split(/(?=M)/).map(s => s.trim());
    expect(subpaths).toHaveLength(2);
    // Opposite turning: the inner outline's points, reversed.
    const pointsOf = (d: string) => d.replace(/[MLZ]/g, ' ').trim().split(/\s+/).map(Number);
    const area = (nums: number[]) => { let s = 0; for (let i = 0; i < nums.length; i += 2) { const j = (i + 2) % nums.length; s += nums[i] * nums[j + 1] - nums[j] * nums[i + 1]; } return s; };
    const pairsOf = (d: string) => { const nums = pointsOf(d); return new Set(nums.flatMap((_, i) => i % 2 ? [] : [`${nums[i]} ${nums[i + 1]}`])); };
    expect(Math.sign(area(pointsOf(subpaths[1])))).toBe(-Math.sign(area(pointsOf(outer.d))));
    expect(Math.sign(area(pointsOf(inner.d)))).toBe(Math.sign(area(pointsOf(outer.d))));
    expect(pairsOf(subpaths[1])).toEqual(pairsOf(inner.d));
    const svg = sceneSvg(cut);
    expect(svg).not.toMatch(/fill="#fff"[^>]*d=|<path[^>]*fill="#fff"/);
    expect((svg.match(/fill="#fff"/g) ?? []).length).toBe((sceneSvg(scene).match(/fill="#fff"/g) ?? []).length);
  });

  it('the user\'s screenshot: the small circle is white, the band grey, the dashed radius and diameter and both labels stay', () => {
    expect(reading(USER_RING, [[0, 0], [2, 1], [0, 6], [-6, 0], [6, 6]])).toEqual(['white', 'white', 'shaded', 'shaded', 'white']);
    const svg = drawn(USER_RING), shared = sharedSvg(USER_RING);
    expect(withoutFills(svg)).toBe(withoutFills(shared));
    expect(outlines(svg).filter(line => line.includes('stroke-dasharray'))).toHaveLength(2);
  });

  it('a square with a circular hole: the hole white, the corners grey', () => {
    expect(reading(SQUARE_HOLE, [[0, 0], [1.5, 1], [3.5, 3.5], [-3.5, 0], [0, -3]])).toEqual(['white', 'white', 'shaded', 'shaded', 'shaded']);
  });

  it('a circle with an inscribed square cut out: corners touching the circle still count as inside', () => {
    expect(reading(CIRCLE_MINUS_SQUARE, [[0, 0], [1.9, 1.9], [2.5, 2.5], [-2.6, -2.6], [0, 3.9]])).toEqual(['white', 'white', 'shaded', 'shaded', 'white']);
    expect(gated(CIRCLE_MINUS_SQUARE).scene.fills).toHaveLength(2);
    expect(cutNestedFills(gated(CIRCLE_MINUS_SQUARE).scene).fills).toHaveLength(1);
  });

  it('three levels: shaded, white, shaded again', () => {
    expect(reading(concentric([6, 4, 2]), [[0, 0], [1.5, 0], [3, 0], [5, 0], [0, -5], [6.5, 0]])).toEqual(['shaded', 'shaded', 'white', 'shaded', 'shaded', 'white']);
  });

  it('four and twelve levels keep alternating', () => {
    expect(reading(concentric([8, 6, 4, 2]), [[1, 0], [3, 0], [5, 0], [7, 0]])).toEqual(['white', 'shaded', 'white', 'shaded']);
    const radii = Array.from({ length: 12 }, (_, i) => 12 - i);
    expect(reading(concentric(radii), radii.map(r => [r - 0.5, 0] as [number, number]))).toEqual(radii.map((_, i) => i % 2 ? 'white' : 'shaded'));
  });

  it('a circle touching the outer circle from inside is still a hole', () => {
    const touching = geometry('안에서 접하는 두 원', [O, pt('A', 4, 0), pt('C', 2, 0)], [fill('circle', ['O', 'A']), fill('circle', ['C', 'O'])]);
    expect(reading(touching, [[2, 0], [3.8, 0], [-2, 0], [0, 3]])).toEqual(['white', 'white', 'shaded', 'shaded']);
  });

  it('touching between the circle\'s sample points (a corner or a tangent just outside the 72-gon) is inside, a visible bulge is not', () => {
    // The circle is drawn as a 72-gon (a vertex every 5°). At 2.5° the true circle lies ~0.14 px outside that polygon,
    // so a corner or a tangent point there sits just outside it: the tolerance has to take it in.
    const polar = (name: string, r: number, deg: number): FigurePoint => ({ name, rule: 'polar', refs: ['O'], values: [r, deg], mark: 'none', label: '' });
    const inscribed = geometry('원에 내접하는 기울어진 정사각형', [O, pt('A', 4, 0), polar('P', 4, 2.5), polar('Q', 4, 92.5), polar('R', 4, 182.5), polar('S', 4, 272.5)],
      [fill('circle', ['O', 'A']), fill('polygon', ['P', 'Q', 'R', 'S'])]);
    const scene = gated(inscribed).scene;
    expect(cutNestedFills(scene).fills).toHaveLength(1);
    const deg = (r: number, d: number): [number, number] => [r * Math.cos(d * Math.PI / 180), r * Math.sin(d * Math.PI / 180)];
    expect(reading(inscribed, [[0, 0], deg(2.7, 47.5), deg(3.6, 47.5), deg(3.6, 227.5)])).toEqual(['white', 'white', 'shaded', 'shaded']);
    const tangent = geometry('2.5° 방향에서 안에서 접하는 원', [O, pt('A', 4, 0), polar('C', 2, 2.5)], [fill('circle', ['O', 'A']), fill('circle', ['C', 'O'])]);
    expect(cutNestedFills(gated(tangent).scene).fills).toHaveLength(1);
    expect(reading(tangent, [deg(2, 2.5), [-2, 0]])).toEqual(['white', 'shaded']);
    // Poking out by a twentieth of the radius (several pixels) is a partial overlap: left alone.
    const bulge = geometry('조금 삐져나온 원', [O, pt('A', 4, 0), pt('C', 2.2, 0), pt('B', 0.2, 0)], [fill('circle', ['O', 'A']), fill('circle', ['C', 'B'])]);
    const bulging = gated(bulge).scene;
    expect(bulging.fills).toHaveLength(2);
    expect(cutNestedFills(bulging)).toBe(bulging);
    expect(drawn(bulge)).toBe(sharedSvg(bulge));
  });

  it('a quarter circle at a corner of the square (sharing two sides) is cut out', () => {
    const corner = geometry('정사각형에서 사분원을 뺀 부분', [pt('P', 0, 0), pt('Q', 4, 0), pt('R', 4, 4), pt('S', 0, 4), pt('A', 3, 0), pt('B', 0, 3)],
      [fill('polygon', ['P', 'Q', 'R', 'S']), fill('arc', ['P', 'A', 'B'])]);
    expect(reading(corner, [[1, 1], [0.2, 2.5], [3.5, 3.5], [3.5, 0.3], [0.3, 3.5]])).toEqual(['white', 'white', 'shaded', 'shaded', 'shaded']);
  });

  it('the inner outline is turned against the outer one whichever way either was written', () => {
    const square = ['P', 'Q', 'R', 'S'], inner = ['E', 'F', 'G', 'H'];
    const points = [pt('P', -4, -4), pt('Q', 4, -4), pt('R', 4, 4), pt('S', -4, 4), pt('E', -1, -1), pt('F', 1, -1), pt('G', 1, 1), pt('H', -1, 1)];
    for (const [outerRefs, innerRefs] of [[square, inner], [square, [...inner].reverse()], [[...square].reverse(), inner], [[...square].reverse(), [...inner].reverse()]])
      expect(reading(geometry('정사각형 속 정사각형', points, [fill('polygon', outerRefs), fill('polygon', innerRefs)]), [[0, 0], [2.5, 2.5]])).toEqual(['white', 'shaded']);
  });

  it('a shape inside two partly overlapping shapes is a hole in both', () => {
    const lens = geometry('겹친 두 원 속의 작은 원', [pt('C', -1, 0), pt('A', 2, 0), pt('D', 1, 0), pt('E', -2, 0), O, pt('F', 0.8, 0)],
      [fill('circle', ['C', 'A']), fill('circle', ['D', 'E']), fill('circle', ['O', 'F'])]);
    expect(reading(lens, [[0, 0], [0.5, 0.3], [-3, 0], [3, 0], [0, 1.8]])).toEqual(['white', 'white', 'shaded', 'shaded', 'shaded']);
    const cut = cutNestedFills(gated(lens).scene);
    expect(cut.fills).toHaveLength(2);
    expect(cut.fills.every(f => f.d.split('M').length - 1 === 2)).toBe(true);
  });

  it('of two separate shaded shapes only the one around the small shape gets the hole', () => {
    const spec = geometry('떨어진 두 원, 왼쪽에만 작은 원', [pt('C', -5, 0), pt('A', -2, 0), pt('D', 5, 0), pt('E', 2, 0), pt('F', -4, 0)],
      [fill('circle', ['C', 'A']), fill('circle', ['D', 'E']), fill('circle', ['C', 'F'])]);
    const scene = gated(spec).scene, cut = cutNestedFills(scene);
    expect(cut.fills).toHaveLength(2);
    expect(cut.fills[1]).toBe(scene.fills[1]);
    expect(reading(spec, [[-5, 0], [-2.5, 0], [5, 0]])).toEqual(['white', 'shaded', 'shaded']);
  });

  it('two holes that overlap each other leave their overlap white too (cut as their union)', () => {
    const spec = geometry('정사각형에서 겹친 두 원을 뺀 부분', [pt('P', -6, -6), pt('Q', 6, -6), pt('R', 6, 6), pt('S', -6, 6), pt('C', -1.5, 0), pt('D', 1.5, 0)],
      [fill('polygon', ['P', 'Q', 'R', 'S']), fill('circle', ['C', 'D']), fill('circle', ['D', 'C'])]);
    expect(reading(spec, [[0, 0], [0, 1], [-3, 0], [3, 0], [5, 5], [0, 4], [-5, 0]])).toEqual(['white', 'white', 'white', 'white', 'shaded', 'shaded', 'shaded']);
  });

  it('three mutually overlapping holes: every part of their union is white', () => {
    const at = (name: string, deg: number, r = 1.2) => pt(name, +(r * Math.cos(deg * Math.PI / 180)).toFixed(4), +(r * Math.sin(deg * Math.PI / 180)).toFixed(4));
    const spec = geometry('세 원을 뺀 부분', [pt('P', -6, -6), pt('Q', 6, -6), pt('R', 6, 6), pt('S', -6, 6), at('A', 90), at('B', 210), at('C', 330), at('D', 90, 3.2), at('E', 210, 3.2), at('F', 330, 3.2)],
      [fill('polygon', ['P', 'Q', 'R', 'S']), fill('circle', ['A', 'D']), fill('circle', ['B', 'E']), fill('circle', ['C', 'F'])]);
    expect(reading(spec, [[0, 0], [0, 2.6], [-2.2, -1.2], [2.2, -1.2], [0.9, 0.6], [-0.9, 0.6], [0, -1], [5.5, 5.5], [0, -5.5]]))
      .toEqual(['white', 'white', 'white', 'white', 'white', 'white', 'white', 'shaded', 'shaded']);
  });
});

describe('cutNestedFills: what is left exactly as it was', () => {
  it('two separate fills: the very same scene, the shared renderer\'s SVG', () => {
    const spec = geometry('서로 떨어진 두 원', [O, pt('A', 2, 0), pt('C', 6, 0), pt('D', 8, 0)], [fill('circle', ['O', 'A']), fill('circle', ['C', 'D'])]);
    const scene = gated(spec).scene;
    expect(cutNestedFills(scene)).toBe(scene);
    expect(drawn(spec)).toBe(sharedSvg(spec));
  });

  it('partly overlapping fills and circles touching from outside are not holes', () => {
    const overlap = geometry('일부 겹친 두 원', [O, pt('A', 3, 0), pt('C', 4, 0), pt('D', 7, 0)], [fill('circle', ['O', 'A']), fill('circle', ['C', 'D'])]);
    const touching = geometry('밖에서 접하는 두 원', [O, pt('A', 2, 0), pt('C', 4, 0)], [fill('circle', ['O', 'A']), fill('circle', ['C', 'A'])]);
    for (const spec of [overlap, touching]) {
      const scene = gated(spec).scene;
      expect(scene.fills).toHaveLength(2);
      expect(cutNestedFills(scene)).toBe(scene);
      expect(drawn(spec)).toBe(sharedSvg(spec));
    }
    expect(reading(overlap, [[2, 0], [3.5, 0], [5, 0]])).toEqual(['shaded', 'shaded', 'shaded']);
  });

  it('the same shape written twice is not a hole in itself; a small circle written twice is one hole', () => {
    const twice = geometry('같은 원 두 번', [O, pt('A', 3, 0)], [fill('circle', ['O', 'A']), fill('circle', ['O', 'A'])]);
    expect(drawn(twice)).toBe(sharedSvg(twice));
    const innerTwice = geometry('작은 원 두 번', [O, pt('A', 4, 0), pt('B', 2, 0)], [fill('circle', ['O', 'A']), fill('circle', ['O', 'B']), fill('circle', ['O', 'B'])]);
    expect(cutNestedFills(gated(innerTwice).scene).fills).toHaveLength(1);
    expect(reading(innerTwice, [[0, 0], [3, 0]])).toEqual(['white', 'shaded']);
    const outerTwice = geometry('큰 원 두 번', [O, pt('A', 4, 0), pt('B', 2, 0)], [fill('circle', ['O', 'A']), fill('circle', ['O', 'B']), fill('circle', ['O', 'A'])]);
    const cut = cutNestedFills(gated(outerTwice).scene);
    expect(cut.fills).toHaveLength(2);
    expect(reading(outerTwice, [[0, 0], [3, 0]])).toEqual(['white', 'shaded']);
  });

  it('outlines, dots and labels are the shared renderer\'s, also with a hole', () => {
    for (const spec of [RING, SQUARE_HOLE, CIRCLE_MINUS_SQUARE, USER_RING]) {
      const svg = drawn(spec), shared = sharedSvg(spec);
      expect(outlines(svg)).toEqual(outlines(shared));
      expect(outlines(svg).length).toBeGreaterThanOrEqual(2);
      expect(withoutFills(svg)).toBe(withoutFills(shared));
    }
  });

  it('both prompt exemplars are drawn character for character as the shared renderer draws them', () => {
    for (const spec of [prompts.PROMPT_GEOMETRY_EXEMPLAR, prompts.PROMPT_FIGURE_EXEMPLAR]) {
      expect(drawn(spec)).toBe(sceneSvg(gated(spec).scene));
      const scene = gated(spec).scene;
      expect(cutNestedFills(scene)).toBe(scene);
    }
  });

  it('a single fill, and a graph with a shaded area under a curve, are unchanged', () => {
    for (const spec of [SINGLE_FILL, SHADED_GRAPH]) {
      expect(gated(spec).scene.fills).toHaveLength(1);
      expect(drawn(spec)).toBe(sharedSvg(spec));
    }
  });

  it('a graph: a filled triangle inside a filled triangle becomes a hole and stays clipped to the plot', () => {
    const spec: FigureSpec = {
      schemaVersion: 'ati-figure/1', kind: 'graph', caption: '삼각형에서 삼각형을 뺀 부분',
      axes: { xMin: -1, xMax: 7, yMin: -1, yMax: 7, xStep: 1, yStep: 1, xName: 'x', yName: 'y', equal: true, grid: true },
      points: [pt('A', 0, 0), pt('B', 6, 0), pt('C', 0, 6), pt('D', 1, 1), pt('E', 3, 1), pt('F', 1, 3)], functions: [],
      items: [fill('polygon', ['A', 'B', 'C']), fill('polygon', ['D', 'E', 'F'])], checks: [],
    };
    const scene = gated(spec).scene, svg = drawn(spec);
    expect(fillPaths(svg)).toHaveLength(1);
    expect(svg).toMatch(/<path d="[^"]+" fill="#d9d9d9" fill-opacity="0.75" stroke="none" clip-path="url\(#plot\)"\/>/);
    const inside = { x: (scene.points.D.x + scene.points.E.x + scene.points.F.x) / 3, y: (scene.points.D.y + scene.points.E.y + scene.points.F.y) / 3 };
    expect(shadedAt(svg, inside)).toBe(false);
    expect(shadedAt(svg, { x: (scene.points.A.x * 0.2 + scene.points.B.x * 0.7 + scene.points.C.x * 0.1), y: (scene.points.A.y * 0.2 + scene.points.B.y * 0.7 + scene.points.C.y * 0.1) })).toBe(true);
    // the grid under the hole is still drawn, nothing paints over it
    expect(withoutFills(svg)).toBe(withoutFills(sharedSvg(spec)));
  });

  it('a non-convex outline: a shape in its notch or across its notch is left alone, a shape in its arm is a hole', () => {
    const L = [pt('A', 0, 0), pt('B', 6, 0), pt('C', 6, 2), pt('D', 2, 2), pt('E', 2, 6), pt('F', 0, 6)];
    const shape = fill('polygon', ['A', 'B', 'C', 'D', 'E', 'F']);
    const notch = geometry('ㄱ자 도형과 홈 속 사각형', [...L, pt('P', 3, 3), pt('Q', 5, 3), pt('R', 5, 5), pt('S', 3, 5)], [shape, fill('polygon', ['P', 'Q', 'R', 'S'])]);
    const across = geometry('ㄱ자 도형과 홈을 가로지르는 삼각형', [...L, pt('P', 1, 5), pt('Q', 1, 1), pt('R', 5, 1)], [shape, fill('polygon', ['P', 'Q', 'R'])]);
    const arm = geometry('ㄱ자 도형 팔 속 사각형', [...L, pt('P', 0.5, 0.5), pt('Q', 1.5, 0.5), pt('R', 1.5, 1.5), pt('S', 0.5, 1.5)], [shape, fill('polygon', ['P', 'Q', 'R', 'S'])]);
    for (const spec of [notch, across]) expect(drawn(spec)).toBe(sharedSvg(spec));
    expect(reading(arm, [[1, 1], [4, 1], [1, 4], [4, 4]])).toEqual(['white', 'shaded', 'shaded', 'white']);
  });

  it('two non-convex holes that overlap: each is cut, only their overlap stays grey (the stated limit)', () => {
    // Two L shapes: l1 has arms along the bottom and the left, l2 along the top and the right; they overlap in two
    // small rectangles. Clipping needs one convex outline, so the overlap is drawn grey (each hole cut on its own).
    const big = [pt('P', -8, -8), pt('Q', 8, -8), pt('R', 8, 8), pt('S', -8, 8)];
    const l1 = [pt('A', -4, -4), pt('B', 2, -4), pt('C', 2, -2), pt('D', -2, -2), pt('E', -2, 2), pt('F', -4, 2)];
    const l2 = [pt('G', 4, -3), pt('H', 4, 4), pt('I', -3, 4), pt('J', -3, 1), pt('K', 0, 1), pt('M', 0, -3)];
    const spec = geometry('두 오목 도형', [...big, ...l1, ...l2], [fill('polygon', ['P', 'Q', 'R', 'S']), fill('polygon', ['A', 'B', 'C', 'D', 'E', 'F']), fill('polygon', ['G', 'H', 'I', 'J', 'K', 'M'])]);
    expect(reading(spec, [[-3.5, 0], [-1, -3], [3, 3], [-1, 3], [-1, 0], [7, 7], [-2.5, 1.5], [1, -2.5]]))
      .toEqual(['white', 'white', 'white', 'white', 'shaded', 'shaded', 'shaded', 'shaded']);
  });

  it('the scene passed in is never changed', () => {
    for (const spec of [RING, SQUARE_HOLE, concentric([6, 4, 2]), prompts.PROMPT_FIGURE_EXEMPLAR]) {
      const scene = gated(spec).scene, before = clone(scene), fills = scene.fills, first = scene.fills[0];
      const cut = cutNestedFills(scene);
      expect(scene).toEqual(before);
      expect(scene.fills).toBe(fills);
      expect(scene.fills[0]).toBe(first);
      expect(cutNestedFills(scene)).toEqual(cut);
    }
  });
});

describe('cutNestedFills and baeumFigureSvg on what cannot be read', () => {
  const square = (x0: number, y0: number, x1: number, y1: number) => `M${x0} ${y0} L${x1} ${y0} L${x1} ${y1} L${x0} ${y1} Z`;
  const scene = (fills: unknown): FigureScene => ({ ...gated(RING).scene, fills } as FigureScene);

  it('garbage figures give null, never a throw', () => {
    for (const bad of [null, undefined, 'circle', 42, [], {}, { schemaVersion: 'ati-figure/1' }, { ...RING, items: 'x' }, { ...RING, points: [pt('O', NaN, 0)] }])
      expect(baeumFigureSvg(bad)).toBeNull();
    expect(baeumFigureSvg(RING, 'not a presentation')).toBe(drawn(RING));
  });

  it('a scene whose fills cannot be read comes back as it is', () => {
    for (const fills of [undefined, null, 'x', [null, { d: square(0, 0, 10, 10) }], [{ d: 'M0 0 C1 1 2 2 3 3 Z' }, { d: square(1, 1, 2, 2) }],
      [{ d: square(0, 0, 10, 10) }, { d: 'M1 1 L NaN 2 L 2 2 Z' }], [{ d: square(0, 0, 10, 10) }, { d: 'M1 1 L2 1 L2 2 L1 2' }], [{ d: square(0, 0, 10, 10) }, { d: 42 }]]) {
      const input = scene(fills);
      expect(cutNestedFills(input)).toBe(input);
    }
    expect(cutNestedFills(null as unknown as FigureScene)).toBeNull();
  });

  it('a fill that crosses itself is neither a hole nor a container', () => {
    const bowtie = 'M4 4 L8 6 L8 4 L4 5 Z';
    const input = scene([{ d: square(0, 0, 10, 10), clip: false }, { d: bowtie, clip: false }]);
    expect(cutNestedFills(input)).toBe(input);
    const around = scene([{ d: bowtie.replace(/(\d+)/g, n => String(Number(n) * 10 - 40)), clip: false }, { d: square(5, 5, 6, 6), clip: false }]);
    expect(cutNestedFills(around)).toBe(around);
  });

  it('a clipped and an unclipped fill are never related', () => {
    const input = scene([{ d: square(0, 0, 10, 10), clip: true }, { d: square(2, 2, 4, 4), clip: false }]);
    expect(cutNestedFills(input)).toBe(input);
    const same = scene([{ d: square(0, 0, 10, 10), clip: true }, { d: square(2, 2, 4, 4), clip: true }]);
    expect(cutNestedFills(same).fills).toEqual([{ d: `${square(0, 0, 10, 10)} M2 4 L4 4 L4 2 L2 2 Z`, clip: true }]);
  });

  it('many nested fills stay quick', () => {
    const radii = Array.from({ length: 25 }, (_, i) => 25 - i);
    const scene25 = gated(concentric(radii)).scene;
    const started = performance.now();
    const cut = cutNestedFills(scene25);
    expect(performance.now() - started).toBeLessThan(500);
    expect(cut.fills).toHaveLength(13);
  });

  it('a scene too large to analyse within the work limit is drawn exactly as before', () => {
    // Thirty nested areas under a curve, 322 points each: past the fixed amount of work, nothing is cut.
    const spec: FigureSpec = { ...SHADED_GRAPH, axes: { ...SHADED_GRAPH.axes, xMax: 6, yMax: 8 },
      items: [item('curve', ['f']), ...Array.from({ length: 30 }, (_, k) => item('area', ['f'], 'solid', [k * 0.08, 5 - k * 0.08]))] };
    const scene = gated(spec).scene;
    expect(scene.fills).toHaveLength(30);
    expect(cutNestedFills(scene)).toBe(scene);
    expect(drawn(spec)).toBe(sharedSvg(spec));
    // Two of them are analysed and cut.
    const two = { ...spec, items: spec.items.slice(0, 1).concat([item('area', ['f'], 'solid', [0, 5]), item('area', ['f'], 'solid', [1, 3])]) };
    expect(fillPaths(drawn(two))).toHaveLength(1);
  });
});

describe('BaeumFigureView and ExamItem draw this picture', () => {
  const view = (component: typeof FigureView, props: Parameters<typeof FigureView>[0]) => renderToStaticMarkup(createElement(component, props));

  it('the same element as FigureView when nothing is nested, including the refusal and the stored picture', () => {
    const cases: Parameters<typeof FigureView>[0][] = [
      { figure: prompts.PROMPT_FIGURE_EXEMPLAR, fallbackUrl: '', caption: '' },
      { figure: prompts.PROMPT_GEOMETRY_EXEMPLAR, fallbackUrl: '', caption: '그림 1', alt: '직각삼각형' },
      { figure: SHADED_GRAPH, fallbackUrl: '', caption: '' },
      { figure: { nonsense: true }, fallbackUrl: '', caption: '' },
      { figure: { nonsense: true }, fallbackUrl: 'data:image/png;base64,AAAA', caption: '저장된 그림', alt: '' },
    ];
    for (const props of cases) expect(view(BaeumFigureView, props)).toBe(view(FigureView, props));
    expect(view(BaeumFigureView, cases[3])).toContain('그림의 값과 범위를 확인하세요.');
  });

  it('the ring\'s image is baeumFigureSvg\'s picture, with the presentation applied', () => {
    const presentation = { schemaVersion: 'ati-figure-presentation/2', sourceKey: figureSourceKey(RING), labelOffsets: {}, lockedLabels: [], lengthArcs: [],
      annotations: [{ id: 'note', text: '색칠한 부분', x: 0, y: 0, size: 15, notation: 'plain', bold: false, color: 'ink', background: false, locked: false }] };
    const html = view(BaeumFigureView, { figure: RING, presentation, fallbackUrl: '', caption: '' });
    const svg = decodeImg(html);
    expect(svg).toBe(baeumFigureSvg(RING, presentation));
    expect(svg).toContain('색칠한 부분');
    expect(html).toContain(`alt="${RING.caption} / 색칠한 부분"`);
    expect(shadedAt(svg, gated(RING).scene.points.O)).toBe(false);
    expect(withoutFills(svg)).toBe(withoutFills(sharedSvg(RING, presentation)));
  });

  it('ExamItem (every problem card, receipt, pad and print) shows the ring with its hole', () => {
    const html = renderToStaticMarkup(createElement(ExamItem, { stem: '큰 원에서 작은 원을 제외한 색칠한 부분의 넓이는?', figure: USER_RING, number: 1, label: '재구성 문항' }));
    const svg = decodeImg(html);
    expect(svg).toBe(baeumFigureSvg(USER_RING));
    const px = pixels(USER_RING);
    expect(shadedAt(svg, px(0, 0))).toBe(false);
    expect(shadedAt(svg, px(0, 6))).toBe(true);
    expect(html).toContain('alt="재구성 문항 그림"');
  });

  it('the ring exemplar the prompts show (SHADED_REGION_EXEMPLAR) is drawn with a white centre', () => {
    const exemplar = (prompts as Record<string, unknown>).SHADED_REGION_EXEMPLAR as FigureSpec | undefined;
    expect(exemplar, 'worker/ai/prompts.ts exports SHADED_REGION_EXEMPLAR').toBeTruthy();
    const scene = gated(exemplar).scene, svg = drawn(exemplar);
    expect(scene.fills).toHaveLength(2);
    expect(fillPaths(svg)).toHaveLength(1);
    expect(shadedAt(svg, scene.points.O)).toBe(false);
    expect(shadedAt(svg, { x: (scene.points.O.x + scene.points.A.x * 3) / 4, y: (scene.points.O.y + scene.points.A.y * 3) / 4 })).toBe(true);
  });
});
