/**
 * The gate for figures an AI model writes (src/lib/figure/normalize.ts) and the prompt rules that go with it
 * (src/lib/figure/promptRules.ts).
 *
 * What is held here: the form a model writes is repaired and nothing it claims is; a contradiction stays refused
 * however it is written; a graph's frame is fitted without touching points, functions or labels; a refusal says
 * what to change; and the examples and the construction rules the prompts give are true of the solver and the gate.
 */
import { describe, expect, it } from 'vitest';
import { completeFigureDraft } from '../src/lib/figure/draft.ts';
import { compileExpr } from '../src/lib/figure/expr.ts';
import { gateFigure } from '../src/lib/figure/gate.ts';
import { fitFigureAxes, gateAiFigure, normalizeFigureInput, sanitizeFigureLabel } from '../src/lib/figure/normalize.ts';
import { FIGURE_EXEMPLARS, FIGURE_PROMPT_RULES, figureExemplarsFor, figurePromptBlock, terseFigure } from '../src/lib/figure/promptRules.ts';
import { solveFigure } from '../src/lib/figure/solve.ts';
import { FIGURE_ITEM_TYPES, FIGURE_POINT_RULES, FIGURE_CHECK_TYPES, parseFigureSpec, type FigureItem, type FigurePoint, type FigureSpec } from '../src/lib/figure/spec.ts';
import { figureRevealsAnswer } from '../src/lib/figure/variantFigureGuard.ts';

type Raw = Record<string, any>;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const ZERO_AXES = { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false };
const pt = (name: string, rule: FigurePoint['rule'], refs: string[], values: number[], mark: FigurePoint['mark'] = 'none', label = name): FigurePoint => ({ name, rule, refs, values, mark, label });
const it_ = (type: FigureItem['type'], refs: string[], text = '', style: FigureItem['style'] = 'solid', values: number[] = []): FigureItem => ({ type, refs, values, text, style });

/** A right triangle with two labelled legs: every key written, as the spec wants it. */
const TRIANGLE: FigureSpec = {
  schemaVersion: 'ati-figure/1', kind: 'geometry', caption: '각 C가 직각인 직각삼각형 ABC', axes: ZERO_AXES,
  points: [pt('C', 'xy', [], [0, 0]), pt('B', 'xy', [], [4, 0]), pt('A', 'xy', [], [0, 3])],
  functions: [],
  items: [it_('polygon', ['A', 'B', 'C']), it_('right-angle', ['A', 'C', 'B']), it_('length', ['A', 'C'], '3'), it_('length', ['C', 'B'], '4'), it_('length', ['A', 'B'], 'x'), it_('angle', ['C', 'B', 'A'], '36.87°')],
  checks: [{ type: 'len', refs: ['A', 'C'], values: [3] }, { type: 'len', refs: ['C', 'B'], values: [4] }, { type: 'angle', refs: ['A', 'C', 'B'], values: [90] }],
};
/** A line with its two intercepts and the triangle it cuts off. */
const GRAPH: FigureSpec = {
  schemaVersion: 'ati-figure/1', kind: 'graph', caption: '일차함수의 그래프와 두 축의 교점 A, B',
  axes: { xMin: -2, xMax: 6, yMin: -2, yMax: 8, xStep: 2, yStep: 2, xName: 'x', yName: 'y', equal: true, grid: true },
  points: [pt('A', 'xy', [], [4, 0], 'dot'), pt('B', 'xy', [], [0, 6], 'dot')],
  functions: [{ name: 'f', expr: '-1.5*x+6', min: -1, max: 5, style: 'solid', label: 'y=-3/2 x+6' }],
  items: [it_('curve', ['f']), it_('segment', ['A', 'B'], '', 'dashed')],
  checks: [{ type: 'ongraph', refs: ['f', 'A', 'B'], values: [] }],
};
const PLAIN = { triangle: gateFigure(clone(TRIANGLE)), graph: gateFigure(clone(GRAPH)) };
const specOf = (result: ReturnType<typeof gateFigure>): FigureSpec => { if (!result.ok) throw new Error(result.errors.join(' | ')); return result.spec; };
const edit = (base: FigureSpec, change: (figure: Raw) => unknown): unknown => { const copy = clone(base) as Raw; const out = change(copy); return out === undefined ? copy : out; };
/** The repaired figure says exactly what the base says: same spec out of the gate. */
const expectSameAs = (raw: unknown, base: FigureSpec) => {
  const got = gateAiFigure(raw);
  expect(got.ok ? [] : got.errors).toEqual([]);
  expect(specOf(got)).toEqual(specOf(gateFigure(clone(base))));
};

describe('the two base figures', () => {
  it('pass the plain gate, so every test below changes only how they are written', () => {
    expect(PLAIN.triangle.ok).toBe(true);
    expect(PLAIN.graph.ok).toBe(true);
    expectSameAs(clone(TRIANGLE), TRIANGLE);
    expectSameAs(clone(GRAPH), GRAPH);
  });
});

describe('normalizeFigureInput: the form a model writes, repaired', () => {
  const FORMS: [string, FigureSpec, (figure: Raw) => unknown][] = [
    ['a plane figure without axes, functions and checks keys', TRIANGLE, (f) => { delete f.axes; delete f.functions; f.checks = TRIANGLE.checks; }],
    ['no schemaVersion, or another spelling of it', TRIANGLE, (f) => { f.schemaVersion = 'ATI-Figure/1.0'; }],
    ['items and points with only the keys that say something', TRIANGLE, (f) => { f.points = f.points.map((p: Raw) => ({ name: p.name, rule: p.rule, values: p.values })); f.items = f.items.map((i: Raw) => (i.text ? { type: i.type, refs: i.refs, text: i.text } : { type: i.type, refs: i.refs })); }],
    ['the figure inside {figure: …}', TRIANGLE, (f) => ({ figure: f })],
    ['the figure inside {spec: …} inside a one-element list', TRIANGLE, (f) => [{ spec: f }]],
    ['the figure as a JSON string', TRIANGLE, (f) => JSON.stringify(f)],
    ['the figure as a JSON string in a code fence', GRAPH, (f) => '```json\n' + JSON.stringify({ figure: f }, null, 2) + '\n```'],
    ['numbers written as text', TRIANGLE, (f) => { f.points = f.points.map((p: Raw) => ({ ...p, values: p.values.map(String) })); f.checks = f.checks.map((c: Raw) => ({ ...c, values: c.values.map(String) })); }],
    ['numbers written as fractions, roots and with a unicode minus', GRAPH, (f) => { f.functions[0].min = '−1'; f.functions[0].max = '10/2'; f.points[1].values = ['0', '\\frac{12}{2}']; f.axes.yMax = '2√16'; }],
    ['a root inside a fraction, a power as a superscript sign', GRAPH, (f) => { f.points[0].values = ['\\dfrac{\\sqrt{64}}{2}', '0²']; f.axes.xMax = '(√6)²'; }],
    ['points as {name, x, y}', TRIANGLE, (f) => { f.points = f.points.map((p: Raw) => ({ name: p.name, x: p.values[0], y: p.values[1] })); }],
    ['keys nobody asked for', TRIANGLE, (f) => { f.note = '직각삼각형'; f.id = 7; f.items = f.items.map((i: Raw) => ({ ...i, comment: 'x', color: 'black' })); f.points = f.points.map((p: Raw) => ({ ...p, hint: '' })); f.checks = f.checks.map((c: Raw) => ({ ...c, tol: 0.001 })); }],
    ['LaTeX in labels: $…$, \\text, ^\\circ', TRIANGLE, (f) => { f.items[2].text = '$3$'; f.items[3].text = '\\text{4}'; f.items[4].text = '$x$'; f.items[5].text = '$36.87^{\\circ}$'; f.points[0].label = '$\\mathrm{C}$'; }],
    ['item types in other spellings', TRIANGLE, (f) => { f.items[0].type = 'Polygon'; f.items[1].type = 'right_angle'; f.items[2].type = 'LENGTH'; f.items[3].type = 'length-label'; f.items[5].type = 'angleMark'; }],
    ['rightAngle and rightangle', TRIANGLE, (f) => { f.items[1].type = 'rightAngle'; f.items.push({ type: 'rightangle', refs: ['A', 'C', 'B'] }); f.items.pop(); }],
    ['a dashed flag for the style word', GRAPH, (f) => { f.items[1] = { type: 'segment', refs: ['A', 'B'], dashed: true }; f.functions[0].style = 'line'; }],
    ['style words: dotted', GRAPH, (f) => { f.items[1].style = 'dotted'; }],
    ['style words: dash', GRAPH, (f) => { f.items[1].style = 'Dash'; }],
    ['style words: hidden', GRAPH, (f) => { f.items[1].style = 'hidden'; }],
    ['a polygon written by its name', TRIANGLE, (f) => { f.items[0].type = 'triangle'; }],
    ['point rules and check types in other spellings', GRAPH, (f) => { f.points[0].rule = 'XY'; f.points[1].rule = 'coordinate'; f.checks[0].type = 'on_graph'; }],
    ['refs written as one word', TRIANGLE, (f) => { f.items[0].refs = 'ABC'; f.items[1].refs = '∠ACB'; f.items[2].refs = 'A, C'; f.checks[2].refs = ['ACB']; }],
    ['refs as vertices, an angle by its vertex, a segment by from/to', TRIANGLE, (f) => { f.items[0] = { type: 'polygon', vertices: ['A', 'B', 'C'] }; f.items[1] = { type: 'right-angle', vertex: 'C', points: ['A', 'B'] }; f.items[2] = { type: 'length', from: 'A', to: 'C', text: '3' }; f.items[5] = { type: 'angle', vertex: 'B', refs: 'CA', text: '36.87°' }; }],
    ['mark spellings: filled-dot, Solid_Dot', GRAPH, (f) => { f.points[0].mark = 'filled-dot'; f.points[1].mark = 'Solid_Dot'; }],
    ['a label under `label`, a length under `values`', TRIANGLE, (f) => { f.items[2] = { type: 'length', refs: ['A', 'C'], label: '3' }; f.items[3] = { type: 'length', refs: ['C', 'B'], values: [4] }; f.items[4] = { type: 'length', refs: ['A', 'B'], text: '', label: 'x' }; }],
    ['a caption under `description`', TRIANGLE, (f) => { f.description = f.caption; delete f.caption; }],
    ['no kind on a figure that draws a function: a graph', GRAPH, (f) => { delete f.kind; }],
    ['"geometry" on a figure that draws a function: a graph', GRAPH, (f) => { f.kind = 'geometry'; }],
    ['no kind on a figure without functions or ranges: a plane figure', TRIANGLE, (f) => { delete f.kind; delete f.axes; }],
    ['kind under `type`, in another spelling', TRIANGLE, (f) => { f.type = 'Euclidean'; delete f.kind; }],
    ['a `type` that names the object, not its kind (plane figure)', TRIANGLE, (f) => { f.type = 'ati-figure/1'; delete f.kind; delete f.axes; }],
    ['a `type` that names the object, not its kind (graph)', GRAPH, (f) => { f.type = 'figure'; delete f.kind; }],
    ['axes as ranges, lower-case keys, numbers as text', GRAPH, (f) => { f.axes = { x: [-2, 6], yRange: ['-2', '8'], xstep: '2', ystep: 2, xname: 'x', yLabel: 'y', equal: 'true', grid: true }; }],
    ['a range written backwards', GRAPH, (f) => { f.axes.xMin = 6; f.axes.xMax = -2; f.functions[0].min = 5; f.functions[0].max = -1; }],
    ['a function range as `domain`', GRAPH, (f) => { f.functions[0].domain = [-1, 5]; delete f.functions[0].min; delete f.functions[0].max; }],
    ['the same entry written twice', TRIANGLE, (f) => { f.items.push(clone(f.items[2])); f.checks.push(clone(f.checks[0])); f.points.push(clone(f.points[1])); }],
  ];
  it.each(FORMS)('%s', (_name, base, change) => {
    expectSameAs(edit(base, change), base);
  });

  it('fills a missing or empty caption with words made from the figure, never with nothing', () => {
    const noCaption = gateAiFigure(edit(TRIANGLE, (f) => { f.caption = ''; }));
    expect(noCaption.ok && noCaption.spec.caption).toBe('삼각형 ABC 그림');
    const graph = gateAiFigure(edit(GRAPH, (f) => { delete f.caption; }));
    expect(graph.ok && graph.spec.caption).toBe('좌표평면 위의 그래프 그림');
    const long = gateAiFigure(edit(TRIANGLE, (f) => { f.caption = '가'.repeat(400); }));
    expect(long.ok && long.spec.caption.length).toBe(300);
  });

  it('reads a function rule written as an equation, in LaTeX or with other signs: the same function', () => {
    const same = (expr: string, as: string) => {
      const out = normalizeFigureInput(edit(GRAPH, (f) => { f.functions[0].expr = expr; f.functions[0].label = ''; })) as Raw;
      const f = compileExpr(out.functions[0].expr), g = compileExpr(as);
      for (const x of [-2, -0.5, 0.25, 1, 3]) expect(f(x), `${expr} at ${x}`).toBeCloseTo(g(x), 12);
    };
    same('$y = -\\frac{3}{2}x + 6$', '-1.5*x+6');
    same('f(x) = x**2 - 4x + 3', 'x^2-4*x+3');
    same('y=|x-1|', 'abs(x-1)');
    same('\\sqrt{x^{2}+1}', 'sqrt(x^2+1)');
    same('2\\cdot x²', '2*x^2');
    // Everything else about the figure is as it was written.
    const got = specOf(gateAiFigure(edit(GRAPH, (f) => { f.functions[0].expr = '$y = -\\frac{3}{2}x + 6$'; f.functions[0].label = '$y=-3/2 x+6$'; }))), base = specOf(PLAIN.graph);
    expect({ ...got, functions: [{ ...got.functions[0], expr: '' }] }).toEqual({ ...base, functions: [{ ...base.functions[0], expr: '' }] });
  });

  it('reads a circle given by centre and radius and a mark given as true', () => {
    const circle = gateAiFigure({ kind: 'geometry', caption: '원 O', points: [{ name: 'O', x: 0, y: 0, mark: true }, { name: 'A', rule: 'polar', refs: ['O'], values: [5, 30] }], items: [{ type: 'circle', center: 'O', radius: '5' }, { type: 'segment', refs: ['O', 'A'] }, { type: 'length', refs: 'OA', text: '5' }], checks: [{ type: 'oncircle', refs: ['O', 'A'] }] });
    expect(circle.ok ? [] : circle.errors).toEqual([]);
    if (!circle.ok) return;
    expect(circle.spec.items).toEqual([it_('circle', ['O'], '', 'solid', [5]), it_('segment', ['O', 'A']), it_('length', ['O', 'A'], '5')]);
    expect(circle.spec.points[0].mark).toBe('dot');
    expect(circle.spec.checks).toEqual([{ type: 'oncircle', refs: ['O', 'A'], values: [0] }]); // no radius = the spec's "all at the same distance"
    const through = gateAiFigure({ kind: 'geometry', caption: '원 O', points: [{ name: 'O', x: 0, y: 0, mark: 'dot' }, { name: 'A', rule: 'polar', refs: ['O'], values: [5, 30] }], items: [{ type: 'circle', center: 'O', through: 'A' }, { type: 'segment', from: 'O', to: 'A' }] });
    expect(through.ok && through.spec.items).toEqual([it_('circle', ['O', 'A']), it_('segment', ['O', 'A'])]);
  });

  it('a text on an item that draws none is not part of the figure: it is left out, never turned into a label', () => {
    const raw = edit(TRIANGLE, (f) => { f.items.push({ type: 'segment', refs: ['C', 'A'], text: '이 변은 문제에서 높이로 주어진 보조선이다 (길이 3)' }); f.items[0].text = '99'; });
    const got = gateAiFigure(raw);
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    expect(got.spec.items[0].text).toBe('');
    expect(got.spec.items[6]).toEqual(it_('segment', ['C', 'A']));
    expect(got.spec.items.filter((i) => i.type === 'length')).toHaveLength(3); // no label was made from it
    expect(got.scene.labels.some((label) => label.runs.some((run) => run.text.includes('99')))).toBe(false);
  });

  it('an empty key beside a filled one says nothing: text "" with a label, values [] with a radius, refs [] with a centre', () => {
    const got = gateAiFigure({ kind: 'geometry', caption: '원 O', points: [{ name: 'O', rule: 'xy', refs: [], values: [], x: 0, y: 0, mark: 'dot' }, { name: 'A', rule: 'polar', refs: ['O'], values: [5, 30] }],
      items: [{ type: 'circle', refs: [], values: [], center: 'O', radius: 5, text: '', style: 'solid' }, { type: 'segment', refs: ['O', 'A'] }, { type: 'length', refs: ['O', 'A'], values: [], text: '', label: '5' }] });
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (got.ok) expect(got.spec.items).toEqual([it_('circle', ['O'], '', 'solid', [5]), it_('segment', ['O', 'A']), it_('length', ['O', 'A'], '5')]);
  });

  it('a polygon name with the wrong number of corners is not a polygon', () => {
    const got = gateAiFigure(edit(TRIANGLE, (f) => { f.items[0].type = 'square'; }));
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.errors[0]).toContain('「square」');
  });

  it('keeps a one-sided range of a function one-sided (not the whole axis)', () => {
    const half = normalizeFigureInput(edit(GRAPH, (f) => { f.functions[0] = { name: 'f', expr: '-1.5*x+6', min: 0 }; })) as Raw;
    expect([half.functions[0].min, half.functions[0].max]).toEqual([0, 1000]);
    const whole = normalizeFigureInput(edit(GRAPH, (f) => { f.functions[0] = { name: 'f', expr: '-1.5*x+6' }; })) as Raw;
    expect([whole.functions[0].min, whole.functions[0].max]).toEqual([0, 0]);
  });
});

describe('what the repair must leave for the gate to refuse', () => {
  const refused = (raw: unknown): string[] => { const got = gateAiFigure(raw); expect(got.ok).toBe(false); return got.ok ? [] : got.errors; };

  it('an item type nobody knows is kept in place, never dropped, and refused by name', () => {
    const raw = edit(TRIANGLE, (f) => { f.items.push({ type: 'spiral', refs: ['A', 'B'] }, { type: 'ellipse', refs: ['C'] }); });
    const normal = normalizeFigureInput(raw) as Raw;
    expect(normal.items.map((i: Raw) => i.type)).toEqual([...TRIANGLE.items.map((i) => i.type), 'spiral', 'ellipse']);
    const errors = refused(raw);
    expect(errors[0]).toContain('「spiral」, 「ellipse」');
    for (const type of FIGURE_ITEM_TYPES) expect(errors[0]).toContain(type);
  });

  it('a check of an unknown type is kept and refused: dropping it would leave its claim unverified', () => {
    const raw = edit(TRIANGLE, (f) => { f.checks.push({ type: 'isosceles', refs: ['A', 'B', 'C'] }); });
    expect((normalizeFigureInput(raw) as Raw).checks).toHaveLength(4);
    const errors = refused(raw);
    expect(errors.join(' ')).toContain('「isosceles」');
    for (const type of FIGURE_CHECK_TYPES) expect(errors.join(' ')).toContain(type);
  });

  it('a point rule, a mark, a style or a kind that is not a spelling of a known one', () => {
    expect(refused(edit(TRIANGLE, (f) => { f.points[2].rule = 'on-segment'; })).join(' ')).toContain('「on-segment」');
    for (const rule of FIGURE_POINT_RULES) expect(refused(edit(TRIANGLE, (f) => { f.points[2].rule = 'ratio'; }))[0]).toContain(rule);
    expect(refused(edit(TRIANGLE, (f) => { f.points[0].mark = 'cross'; })).join(' ')).toContain('none, dot, open');
    expect(refused(edit(TRIANGLE, (f) => { f.items[0].style = 'arrow'; })).join(' ')).toContain('solid, dashed, fill');
    expect(refused(edit(TRIANGLE, (f) => { f.kind = '3d'; })).join(' ')).toContain('geometry, graph');
  });

  it('names and labels it cannot write in the plain notation, each under its own text', () => {
    expect(refused(edit(TRIANGLE, (f) => { f.points[0].name = 'Ma'; })).join(' ')).toContain('「Ma」');
    expect(refused(edit(TRIANGLE, (f) => { f.items[4].text = '\\vec{a}'; })).join(' ')).toContain('\\vec');
    expect(refused(edit(TRIANGLE, (f) => { f.items[4].text = '2\\frac{1}{3}'; })).join(' ')).toContain('2\\frac{1}{3}');
    expect(refused(edit(TRIANGLE, (f) => { f.items[4].text = '가나다라마바사아자차카타파하가나다라마바사아자차카타파하'; })).join(' ')).toContain('24자');
    expect(refused(edit(GRAPH, (f) => { f.axes.xName = '시간(분)'; })).join(' ')).toContain('4자');
    const axes = refused(edit(GRAPH, (f) => { f.axes.xName = '시간(분)'; f.axes.yStep = 'many'; f.axes.grid = 'yes'; }));
    expect(axes.map((e) => e.split(':')[0])).toEqual(['axes.yStep', 'axes.xName', 'axes.grid']); // every field, not only the first the parser meets
    expect(refused(edit(TRIANGLE, (f) => { delete f.points[0].name; })).join(' ')).toContain('name이 없습니다');
    expect(refused(edit(TRIANGLE, (f) => { f.points[1].values = [4, 'x']; })).join(' ')).toContain('「x」');
  });

  it('lists every problem of form at once, so one retry can fix them all', () => {
    const errors = refused(edit(TRIANGLE, (f) => { f.items.push({ type: 'spiral', refs: ['A'] }); f.points[0].name = 'c'; f.points[1].rule = 'guess'; f.checks.push({ type: 'area', refs: ['A', 'B', 'C'], values: [6] }); }));
    expect(errors).toHaveLength(4);
    for (const error of errors) expect(error.length).toBeLessThanOrEqual(300);
  });

  it('what is not a figure at all', () => {
    for (const raw of [null, undefined, 5, 'triangle', '{"hello":"world"}', [], [1, 2], { hello: 'world' }, { figure: null }, { figures: [] }, '```json\nnot json\n```']) {
      expect(refused(raw)).toEqual([expect.stringContaining('그림 자료가 아닙니다')]);
      expect(normalizeFigureInput(raw)).toEqual(raw);
    }
    expect(refused({ kind: 'geometry', caption: 'c', points: [], items: [] }).join(' ')).toContain('items가 비어 있습니다');
  });

  const CONTRADICTIONS: [string, FigureSpec, (figure: Raw) => unknown, string][] = [
    ['a length label that is not the drawn length', TRIANGLE, (f) => { f.items[3].text = '$5\\,\\mathrm{cm}$'; f.checks = []; }, '길이 글자'],
    ['a stated length the drawing does not have', TRIANGLE, (f) => { f.checks[0] = { type: 'length', refs: 'AC', values: ['5'] }; }, 'AC=5'],
    ['an angle label that is not the drawn angle', TRIANGLE, (f) => { f.items[5].text = '$40^\\circ$'; }, '40°'],
    ['a stated angle the drawing does not have', TRIANGLE, (f) => { f.checks[2].values = ['60']; }, '60°'],
    ['a right-angle mark on an angle that is not right', TRIANGLE, (f) => { f.items.push({ type: 'right_angle', refs: 'CBA' }); }, '직각 표시'],
    ['equal-length marks on unequal sides', TRIANGLE, (f) => { f.items.push({ type: 'tick', refs: 'AC' }, { type: 'tick', refs: 'CB' }); }, '같은 길이 표시'],
    ['a point that is not on the graph it claims', GRAPH, (f) => { f.points[1] = { name: 'B', x: 0, y: '5' }; }, 'B'],
    ['a function label that is not the function drawn', GRAPH, (f) => { f.functions[0].label = '$y=-\\frac{3}{2}x+5$'; }, '이름표'],
    ['a coordinate label that is not where the point is', GRAPH, (f) => { f.points[0].label = '$A(3, 0)$'; }, 'A(3, 0)'],
    ['a construction that cannot be made', TRIANGLE, (f) => { f.points[2] = { name: 'A', rule: 'circle_circle', refs: 'CB', values: ['1', '1', '1'] }; }, '두 원이 만나지 않습니다'],
  ];
  it.each(CONTRADICTIONS)('a contradiction stays refused however it is written: %s', (_name, base, change, word) => {
    const raw = edit(base, change);
    expect(refused(raw).join(' ')).toContain(word);
    expect(refused({ figure: JSON.stringify(raw) }).join(' ')).toContain(word);
  });

  it('a contradiction in a frame that is also too small is refused for the contradiction alone', () => {
    const raw = edit(GRAPH, (f) => { f.points[1] = { name: 'B', x: 0, y: 5, mark: 'dot' }; f.axes.yMax = 4; });
    const plain = gateFigure(normalizeFigureInput(raw));
    expect(!plain.ok && plain.errors.some((e) => /좌표축 범위 밖/.test(e))).toBe(true); // what the retry was told too
    const errors = refused(raw);
    expect(errors.join(' ')).toMatch(/B/);
    expect(errors.some((e) => /좌표축 범위 밖/.test(e))).toBe(false);
    expect(gateAiFigure(edit(GRAPH, (f) => { f.axes.yMax = 4; })).ok).toBe(true); // without the contradiction the frame alone is fitted
  });

  it('says how long the labelled segments are drawn when the labels disagree with the drawing', () => {
    const errors = refused(edit(TRIANGLE, (f) => { f.items[3].text = '5'; f.checks = []; }));
    expect(errors[1]).toContain('AC 글자 「3」·그린 길이 3');
    expect(errors[1]).toContain('CB 글자 「5」·그린 길이 4');
  });
});

describe('sanitizeFigureLabel: LaTeX and markup into the plain notation of labels', () => {
  const B = '\\';
  const CASES: [string, string][] = [
    [`$5${B}text{cm}$`, '5cm'], [`$12${B},${B}mathrm{cm}$`, '12 cm'], [`$40^${B}circ$`, '40°'], [`40^{${B}circ}`, '40°'], ['40^o', '40°'], [`$x^${B}circ$`, 'x°'],
    [`${B}angle ABC = 40^${B}circ`, '∠ABC = 40°'], [`${B}triangle ABC`, '△ABC'], [`${B}frac{3}{2}`, '3/2'], [`${B}dfrac{1}{2}x`, '(1/2)x'], [`y=-${B}frac{3}{2}x+6`, 'y=-(3/2)x+6'],
    [`${B}frac{1}{2x}`, '1/(2x)'], [`${B}frac{x+1}{2}`, '(x+1)/2'], [`${B}frac{5}{2}${B}text{cm}`, '5/2 cm'], [`${B}frac{${B}sqrt{3}}{2}`, '√3/2'], [`${B}frac12`, '1/2'],
    [`${B}sqrt{2}`, '√2'], [`3${B}sqrt{2}`, '3√2'], [`${B}sqrt{x+1}`, '√(x+1)'], [`${B}sqrt[3]{2}`, '∛2'], ['x^{2}', 'x^2'], ['a_{1}', 'a_1'], ['x^{n+1}', 'x^{n+1}'], ['x^{-1}', 'x^-1'],
    [`${B}overline{${B}mathrm{AB}}=5`, `${B}overline{AB}=5`], [`${B}bar{x}`, `${B}overline{x}`], [`2${B}pi`, '2π'], [`${B}alpha+${B}beta`, 'α+β'], [`l ${B}parallel m`, 'l ∥ m'], [`x ${B}le 3`, 'x ≤ 3'],
    ['0<x<2', '0＜x＜2'], ['a>=1', 'a≥1'], ['a<b', 'a＜b'], [`${B}left(1, 2${B}right)`, '(1, 2)'], ['A"', "A''"],
    [`${B}${B}frac{1}{2}`, '1/2'], [`${B}(x${B})`, 'x'], [`{${B}rm cm}`, 'cm'], ['a\nb\tc', 'a b c'], ['`x`', 'x'], ['0~5', '0~5'], ['  x  ', 'x'],
    [`${B}triangle ABC ${B}equiv ${B}triangle DEF`, '△ABC ≡ △DEF'], [`A ${B}cap B=${B}emptyset`, 'A ∩ B=∅'], [`y=${B}sin x`, 'y=sin x'], [`${B}log_2 x`, 'log_2 x'], [`${B}infty`, '∞'],
  ];
  it.each(CASES)('%s → %s', (input, output) => {
    expect(sanitizeFigureLabel(input)).toBe(output);
    expect(sanitizeFigureLabel(output)).toBe(output);
  });

  it('writes numbers as text and nothing as the empty label; other values are left for the parser', () => {
    expect([sanitizeFigureLabel(5), sanitizeFigureLabel(-3.5), sanitizeFigureLabel(null), sanitizeFigureLabel(undefined)]).toEqual(['5', '-3.5', '', '']);
    expect(sanitizeFigureLabel(true)).toBe(true);
    expect(sanitizeFigureLabel(['x'])).toEqual(['x']);
  });

  it('leaves a label it cannot write plainly exactly as it was (so the parser refuses it, twice the same)', () => {
    for (const text of [`${B}vec{a}`, `${B}overrightarrow{AB}`, `2${B}frac{1}{3}`, `2${B}frac13`, `${B}sqrt[5]{2}`, `${B}begin{matrix}a${B}end{matrix}`, '<b>A</b>', 'x<sup>2</sup>', 'a&lt;b', `${B}constructor`]) {
      expect(sanitizeFigureLabel(text)).toBe(text);
      expect(gateAiFigure(edit(TRIANGLE, (f) => { f.items[4].text = text; })).ok).toBe(false);
    }
  });

  it('never makes a fraction mean something else: the rewritten label has the same value', () => {
    const value = (text: string) => { const got = gateAiFigure(edit(TRIANGLE, (f) => { f.items[2].text = text; f.items[3].text = '4'; })); return got.ok; };
    expect(value(`${B}frac{6}{2}`)).toBe(true); // 3, the drawn length
    expect(value(`${B}frac{3}{2}`)).toBe(false); // 1.5: not the drawn length
    expect(value(`${B}frac{3${B}sqrt{4}}{2}`)).toBe(true); // 3√4/2 = 3
    expect(value(`${B}sqrt{9}${B},${B}mathrm{cm}`)).toBe(true);
  });

  it('is a fixed point whatever order the pieces come in, and leaves what it cannot pair or name alone', () => {
    const again = (text: string) => { const once = sanitizeFigureLabel(text); expect(sanitizeFigureLabel(once), text).toBe(once); return once; };
    expect(again(`40^^${B}circ`)).toBe('40°');
    expect(again(`${B}angle{ x}`)).toBe('∠x');
    expect(again(`^${'`'}${B}circ`)).toBe('°');
    expect(again('~</b>"=x')).toBe('~</b>=x'); // markup: left in for the parser to refuse, the same on every pass
    expect(again('{π)')).toBe('{π)'); // a brace without its partner is not a grouping brace
    expect(again(`${B}sqrt{2}}`)).toBe('√2}');
    expect(again('x!=3')).toBe('x!=3'); // the gate reads this label its own way; it is not rewritten
    expect(again(`${B}${B}${B}${B})${B}vec{a}`)).toBe(`${B}${B}${B}${B})${B}vec{a}`); // never "veca"
  });

  it('shortens only by taking spaces out, and only when the label is too long', () => {
    expect(sanitizeFigureLabel('y = x^2 - 4x + 3')).toBe('y = x^2 - 4x + 3');
    expect(sanitizeFigureLabel('y = x^2 - 4x + 3 (x >= 0 일 때)')).toBe('y=x^2-4x+3(x≥0 일 때)');
  });
});

describe('fitFigureAxes and the frame of a graph', () => {
  const inside = (spec: FigureSpec) => { const a = spec.axes; for (const p of solveFigure(spec).points.values()) { expect(p.x).toBeGreaterThanOrEqual(a.xMin); expect(p.x).toBeLessThanOrEqual(a.xMax); expect(p.y).toBeGreaterThanOrEqual(a.yMin); expect(p.y).toBeLessThanOrEqual(a.yMax); } };
  const onGrid = (spec: FigureSpec) => { const a = spec.axes; for (const [v, step] of [[a.xMin, a.xStep], [a.xMax, a.xStep], [a.yMin, a.yStep], [a.yMax, a.yStep]]) expect(Math.abs(v / step - Math.round(v / step))).toBeLessThan(1e-9); };

  it('a graph with no axes gets a frame made from what it draws', () => {
    const got = gateAiFigure(edit(GRAPH, (f) => { delete f.axes; }));
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    expect(got.spec.axes).toMatchObject({ xMin: -2, xMax: 6, yMin: -2, yMax: 8 }); // the frame its author had chosen
    expect(got.spec.axes.xMin).toBeLessThan(-1); // the graph is drawn from −1 to 5: its ends are inside, with room
    expect(got.spec.axes.xMax).toBeGreaterThan(5);
    expect(got.warnings.join(' ')).toContain('좌표축 범위가 없어');
    inside(got.spec);
    onGrid(got.spec);
    // Axes that give no ranges but say how to draw: the switches, names and steps are kept.
    const partial = gateAiFigure(edit(GRAPH, (f) => { f.axes = { equal: true, grid: true, xName: 't', xStep: 2 }; }));
    expect(partial.ok && partial.spec.axes).toMatchObject({ xMin: -2, xMax: 6, equal: true, grid: true, xName: 't', yName: 'y', xStep: 2 });
  });

  it('a parabola with no axes and no kind is shown with its roots, its vertex and where it crosses the y-axis', () => {
    const got = gateAiFigure({ caption: '이차함수의 그래프', points: [{ name: 'A', rule: 'on_graph', refs: 'f', values: ['1'], mark: 'dot' }, { name: 'B', rule: 'on-graph', refs: ['f'], values: [3], mark: 'dot' }], functions: [{ name: 'f', expr: 'x^2 - 4x + 3', label: '$y=x^2-4x+3$' }], items: [{ type: 'curve', refs: ['f'] }] });
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    const a = got.spec.axes;
    expect(got.spec.kind).toBe('graph');
    expect(a.yMin).toBeLessThan(-1); // the vertex (2, −1)
    expect(a.yMax).toBeGreaterThanOrEqual(3); // (0, 3)
    expect(a.xMin).toBeLessThan(0);
    expect(a.xMax).toBeGreaterThan(3);
    expect(a.yMax - a.yMin).toBeLessThanOrEqual(1.5 * (a.xMax - a.xMin)); // not a sliver
    inside(got.spec);
    onGrid(got.spec);
  });

  it('a turning point far from the marked points is still in the frame (units of their own on each axis)', () => {
    // y=-x^2+10x with its roots marked: the vertex (5, 25) is the shape a reader looks for.
    const hill = gateAiFigure({ caption: '포물선', points: [{ name: 'A', rule: 'on-graph', refs: ['f'], values: [0] }, { name: 'B', rule: 'on-graph', refs: ['f'], values: [10], mark: 'dot' }], functions: [{ name: 'f', expr: '-x^2+10*x' }], items: [{ type: 'curve', refs: ['f'] }] });
    expect(hill.ok ? [] : hill.errors).toEqual([]);
    if (hill.ok) { expect(hill.spec.axes.yMax).toBeGreaterThan(25); expect(hill.spec.axes.equal).toBe(false); inside(hill.spec); onGrid(hill.spec); }
    // y=x^3-12x with A(0, 0) and B(2√3, 0): the turn at (2, −16) between them.
    const cubic = gateAiFigure({ caption: '삼차함수', points: [{ name: 'A', x: 0, y: 0, label: '' }, { name: 'B', rule: 'on-graph', refs: ['f'], values: [3.4641016], mark: 'dot' }], functions: [{ name: 'f', expr: 'x^3-12*x' }], items: [{ type: 'curve', refs: ['f'] }] });
    expect(cubic.ok ? [] : cubic.errors).toEqual([]);
    if (cubic.ok) expect(cubic.spec.axes.yMin).toBeLessThan(-16);
  });

  it('a curve with nothing else to go by is framed around where it crosses the axis and turns', () => {
    const got = gateAiFigure({ kind: 'graph', caption: '삼차함수의 그래프', functions: [{ name: 'f', expr: 'x^3-3x', label: 'y=x^3-3x' }], items: [{ type: 'curve', refs: ['f'] }], points: [] });
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    expect(got.spec.axes.xMin).toBeLessThanOrEqual(-2); // roots at ±√3, turns at ±1
    expect(got.spec.axes.xMax).toBeGreaterThanOrEqual(2);
    expect(got.spec.axes.yMin).toBeLessThanOrEqual(-2);
    expect(got.spec.axes.yMax).toBeGreaterThanOrEqual(2);
  });

  it('a point outside the axes: the frame is opened on that side only, on tick multiples', () => {
    const raw = edit(GRAPH, (f) => { f.axes.yMax = 4; });
    expect(gateFigure(raw).ok).toBe(false);
    const got = gateAiFigure(raw);
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    expect(got.spec.axes).toMatchObject({ xMin: -2, xMax: 6, yMin: -2, yMax: 8, xStep: 2, yStep: 2 });
    expect(got.warnings.join(' ')).toContain('넓혔습니다');
    inside(got.spec);
  });

  it('a curve that cannot be seen in the frame: the frame is opened to where the curve runs', () => {
    const raw = { kind: 'graph', caption: '이차함수의 그래프', axes: { xMin: -3, xMax: 3, yMin: -1, yMax: 5, xStep: 1, yStep: 1 }, points: [], functions: [{ name: 'f', expr: 'x^2+20', label: 'y=x^2+20' }], items: [{ type: 'curve', refs: ['f'] }] };
    expect(gateFigure(completeFigureDraft(raw)).ok).toBe(false);
    const got = gateAiFigure(raw);
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (got.ok) expect(got.spec.axes.yMax).toBeGreaterThan(20);
  });

  it('equal units with a frame too tall: the short side is opened until the gate accepts the ratio', () => {
    const raw = { kind: 'graph', caption: '원', axes: { xMin: -1, xMax: 1, yMin: -1, yMax: 9, xStep: 1, yStep: 1, equal: true }, points: [{ name: 'C', x: 0, y: 4, mark: 'dot' }], items: [{ type: 'circle', refs: ['C'], values: [0.5] }] };
    expect(gateFigure(completeFigureDraft(raw)).ok).toBe(false);
    const got = gateAiFigure(raw);
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (got.ok) expect((got.spec.axes.yMax - got.spec.axes.yMin) / (got.spec.axes.xMax - got.spec.axes.xMin)).toBeLessThanOrEqual(3);
  });

  it('a circle cut off by an accepted frame is shown whole', () => {
    const raw = { kind: 'graph', caption: '원', axes: { xMin: -1, xMax: 4, yMin: -1, yMax: 4, xStep: 1, yStep: 1 }, points: [{ name: 'C', rule: 'xy', values: [2, 2], mark: 'dot' }], items: [{ type: 'circle', refs: ['C'], values: [3] }] };
    expect(gateFigure(completeFigureDraft(raw)).ok).toBe(true); // the gate does not look at circles
    const got = gateAiFigure(raw);
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    // The circle runs from −1 to 5 on both axes: inside on all four sides, never on an edge where the stroke is clipped.
    expect(got.spec.axes.xMin).toBeLessThanOrEqual(-1 - 1e-9);
    expect(got.spec.axes.yMin).toBeLessThanOrEqual(-1 - 1e-9);
    expect(got.spec.axes.xMax).toBeGreaterThan(5);
    expect(got.spec.axes.yMax).toBeGreaterThan(5);
    expect(got.spec.axes.equal).toBe(true);
  });

  it('changes nothing but the axes: points, functions, items and checks are the very same objects', () => {
    const spec = parseFigureSpec(edit(GRAPH, (f) => { f.axes.yMax = 4; }));
    const fitted = fitFigureAxes(spec);
    expect(fitted).not.toBe(spec);
    expect(fitted.points).toBe(spec.points);
    expect(fitted.functions).toBe(spec.functions);
    expect(fitted.items).toBe(spec.items);
    expect(fitted.checks).toBe(spec.checks);
    expect(fitted.caption).toBe(spec.caption);
    const anew = fitFigureAxes(spec, 'refit');
    expect(anew.points).toBe(spec.points);
    expect(anew.items).toBe(spec.items);
  });

  it('leaves a frame that already shows everything, and a plane figure, alone', () => {
    const graph = parseFigureSpec(clone(GRAPH)), triangle = parseFigureSpec(clone(TRIANGLE));
    expect(fitFigureAxes(graph)).toBe(graph);
    expect(fitFigureAxes(triangle)).toBe(triangle);
    expect(fitFigureAxes(triangle, 'refit')).toBe(triangle);
    const first = gateAiFigure(clone(GRAPH));
    expect(first.ok && first.warnings).toEqual([]);
  });

  it('an edge that is an axis may be touched (a first-quadrant graph stays one)', () => {
    const raw = { kind: 'graph', caption: '시간과 거리', axes: { xMin: 0, xMax: 6, yMin: 0, yMax: 8, xStep: 1, yStep: 2 }, points: [{ name: 'A', x: 0, y: 0, label: '' }, { name: 'B', x: 4, y: 6, mark: 'dot' }], items: [{ type: 'segment', refs: ['A', 'B'] }] };
    const got = gateAiFigure(raw);
    expect(got.ok && got.spec.axes).toMatchObject({ xMin: 0, xMax: 6, yMin: 0, yMax: 8 });
  });

  it('the axes print O themselves: a point at the origin labelled O is not printed a second time', () => {
    const raw = edit(GRAPH, (f) => { f.points.unshift({ name: 'O', rule: 'xy', refs: [], values: [0, 0], mark: 'none', label: 'O' }); f.items.push({ type: 'polygon', refs: ['O', 'A', 'B'], style: 'filled' }); });
    const got = gateAiFigure(raw);
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    expect(got.spec.points[0]).toMatchObject({ name: 'O', label: '' });
    expect(got.scene.labels.filter((label) => label.runs.map((run) => run.text).join('') === 'O')).toHaveLength(1);
    expect(got.spec.items[2]).toEqual(it_('polygon', ['O', 'A', 'B'], '', 'fill'));
    // A point called O somewhere else keeps its label.
    const elsewhere = gateAiFigure(edit(GRAPH, (f) => { f.points.push({ name: 'O', x: 1, y: 1, label: 'O' }); }));
    expect(elsewhere.ok && elsewhere.spec.points[2].label).toBe('O');
  });

  it('labels with no room among the tick numbers: the tick numbers are thinned, the labels stay', () => {
    const raw = { kind: 'graph', caption: '세 점', axes: { xMin: -10, xMax: 10, yMin: -10, yMax: 10, xStep: 1, yStep: 1 }, points: [{ name: 'A', x: 1, y: 0, label: 'A(1, 0)', mark: 'dot' }, { name: 'B', x: 0, y: 1, label: 'B(0, 1)', mark: 'dot' }, { name: 'C', x: 1, y: 1, label: 'C(1, 1)', mark: 'dot' }], items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }] };
    expect(gateFigure(completeFigureDraft(raw)).ok).toBe(false);
    const got = gateAiFigure(raw);
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    expect(got.spec.points.map((p) => p.label)).toEqual(['A(1, 0)', 'B(0, 1)', 'C(1, 1)']);
    expect(got.scene.overlaps).toEqual([]);
  });

  it('a guide whose text would sit on the axis name: the frame is opened past the point', () => {
    const raw = { kind: 'graph', caption: '점 A', axes: { xMin: -1, xMax: 4, yMin: -1, yMax: 5, xStep: 1, yStep: 1 }, points: [{ name: 'A', x: 4, y: 3, mark: 'dot' }], items: [{ type: 'vguide', refs: ['A'], text: '−1/2+a' }, { type: 'hguide', refs: ['A'], text: '3' }] };
    const got = gateAiFigure(raw);
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (got.ok) expect(got.spec.axes.xMax).toBeGreaterThan(4);
  });
});

describe('labels that overlap', () => {
  const refusal = (raw: unknown): string => { const got = gateAiFigure(raw); expect(got.ok).toBe(false); return got.ok ? '' : got.errors[0]; };

  it('in a plane figure there is nothing honest to repair: the refusal names the labels, the room and what may change', () => {
    const raw = { kind: 'geometry', caption: '사각형과 두 대각선', points: [{ name: 'A', x: 3, y: 8 }, { name: 'B', x: 0, y: 0 }, { name: 'C', x: 5, y: 0 }, { name: 'D', x: 3, y: 9 }, { name: 'O', rule: 'intersect', refs: 'ACBD', mark: 'dot' }],
      items: [{ type: 'polygon', refs: 'ABCD' }, { type: 'segment', refs: 'AC' }, { type: 'segment', refs: 'BD' }, { type: 'length', refs: 'AO', text: 'a' }, { type: 'length', refs: 'OC', text: 'b' }, { type: 'length', refs: 'BO', text: 'c' }, { type: 'length', refs: 'OD', text: 'd' }, { type: 'length', refs: 'BC', text: '5' }, { type: 'length', refs: 'AD', text: '1' }] };
    expect(gateFigure(normalizeFigureInput(raw)).ok).toBe(false); // the plain gate refuses it too: 글자 「d」와 「1」가 겹칩니다.
    const error = refusal(raw);
    expect(error).toMatch(/^선분 OD의 길이 글자 「d」와 선분 AD의 길이 글자 「1」이 겹칩니다\./);
    expect(error).toMatch(/선분 OD가 그림에서 \d+픽셀로 아주 짧아/);
    expect(error).toContain('길이·각도 값은 그대로 두고');
    expect(error.length).toBeLessThanOrEqual(300);
    // Writing the items in another order does not help: the layout sorts labels by kind and tries the same spots.
    const reordered = { ...raw, items: [...raw.items].reverse() };
    expect(gateAiFigure(reordered).ok).toBe(false);
  });

  it('two angle labels at one narrow vertex: says to mark equal angles by arcs instead', () => {
    const raw = { kind: 'geometry', caption: '삼각형', points: [{ name: 'B', x: 0, y: 0 }, { name: 'C', x: 6, y: 0 }, { name: 'A', x: 0, y: 10 }, { name: 'D', rule: 'divide', refs: ['B', 'C'], values: [6, 8] }],
      items: [{ type: 'polygon', refs: 'ABC' }, { type: 'length', refs: 'BC', text: 'y' }, { type: 'length', refs: 'CA', text: 'z cm' }, { type: 'angle', refs: 'BCA', text: 'β' }, { type: 'angle', refs: 'CAB', text: 'z' }, { type: 'segment', refs: 'AD' }, { type: 'length', refs: 'BD', text: 'p' }, { type: 'length', refs: 'DC', text: 'q' }, { type: 'angle', refs: 'BAD', text: '•' }, { type: 'angle', refs: 'DAC', text: '×' }] };
    const error = refusal(raw);
    expect(error).toMatch(/^∠[A-Z]{3}의 글자 「.」[과와] ∠[A-Z]{3}의 글자 「.」[이가] 겹칩니다\. 꼭짓점 A에서 두 각이 좁아/);
    expect(error).toContain('호 개수로 표시');
    // …and the figure it describes does pass: the same two angles marked by arcs, without the letters.
    const arcs = { ...raw, items: raw.items.map((i) => (i.type === 'angle' && (i.refs === 'BAD' || i.refs === 'DAC') ? { type: 'angle', refs: i.refs, values: [1] } : i)) };
    expect(gateAiFigure(arcs).ok).toBe(true);
  });

  it('a guide for a point on an axis, with nowhere left for the origin’s O', () => {
    const raw = { kind: 'graph', caption: '두 직선의 교점', axes: { xMin: -4, xMax: 5, yMin: -5, yMax: 9, xStep: 1, yStep: 1 }, points: [{ name: 'P', x: 0, y: 0, label: 'P(0, 0)', mark: 'dot' }],
      functions: [{ name: 'f', expr: '2*x' }, { name: 'g', expr: '-x', style: 'dashed' }], items: [{ type: 'curve', refs: ['f'] }, { type: 'curve', refs: ['g'] }, { type: 'vguide', refs: ['P'], text: '0' }, { type: 'hguide', refs: ['P'], text: '0' }] };
    const error = refusal(raw);
    expect(error).toContain('점 P가 좌표축 위에 있어');
    expect(error).toContain('text를 ""로 두거나 안내선을 빼세요');
    // Without the two guide texts the same figure is accepted.
    expect(gateAiFigure({ ...raw, items: raw.items.map((i) => ({ ...i, text: '' })) }).ok).toBe(true);
  });

  it('two guides whose texts touch even in a fitted frame', () => {
    const raw = { kind: 'graph', caption: '포물선 위의 두 점', axes: { xMin: -1, xMax: 4, yMin: -2, yMax: 10 }, points: [{ name: 'A', rule: 'on-graph', refs: ['f'], values: [2], mark: 'dot' }, { name: 'B', rule: 'on-graph', refs: ['f'], values: [2.1], mark: 'dot' }],
      functions: [{ name: 'f', expr: 'x^2', label: 'y=x^2' }], items: [{ type: 'curve', refs: ['f'] }, { type: 'vguide', refs: ['A'], text: 'a' }, { type: 'vguide', refs: ['B'], text: 'a+h' }] };
    const error = refusal(raw);
    expect(error).toMatch(/^점 A의 x축 위 글자 「a」와 점 B의 x축 위 글자 「a\+h」가 겹칩니다\. 두 점이 가까워/);
  });

  it('two guides that only a wide frame pushed together: the frame is set anew around the points', () => {
    const raw = { kind: 'graph', caption: '포물선 위의 두 점', axes: { xMin: -10, xMax: 10, yMin: -2, yMax: 30 }, points: [{ name: 'A', rule: 'on-graph', refs: ['f'], values: [1.5], mark: 'dot' }, { name: 'B', rule: 'on-graph', refs: ['f'], values: [2], mark: 'dot' }],
      functions: [{ name: 'f', expr: 'x^2', label: 'y=x^2' }], items: [{ type: 'curve', refs: ['f'] }, { type: 'vguide', refs: ['A'], text: '3/2' }, { type: 'vguide', refs: ['B'], text: '2' }] };
    expect(gateFigure(normalizeFigureInput(raw)).ok).toBe(false);
    const got = gateAiFigure(raw);
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    expect(got.spec.axes.xMax - got.spec.axes.xMin).toBeLessThan(10);
    expect(got.warnings.join(' ')).toContain('다시 정했습니다');
    expect(got.spec.items).toEqual(specOf(gateFigure(normalizeFigureInput({ ...raw, axes: { xMin: -1, xMax: 4, yMin: -1, yMax: 8 } }))).items); // nothing but the frame changed
  });
});

/* A small seeded generator: format noise that says the same figure another way, one false claim, and junk. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function noisy(valid: FigureSpec, r: () => number): unknown {
  const B = '\\', f = clone(valid) as Raw, flip = (p: number) => r() < p;
  const spelled = (word: string) => [word, word.replace(/-/g, '_'), word.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), word.toUpperCase()][Math.floor(r() * 4)];
  const tex = (text: string) => { let s = text; if (flip(0.5)) s = s.replace(/°/g, `^{${B}circ}`); if (flip(0.5)) s = s.replace(/√(\d+)/g, `${B}sqrt{$1}`).replace(/\^(\d)/g, '^{$1}'); return flip(0.6) ? `$${s}$` : s; };
  f.points = f.points.map((p: Raw) => {
    let q: Raw = { ...p, values: p.values.map((n: number) => (flip(0.3) ? String(n) : n)) };
    if (q.rule === 'xy' && flip(0.4)) q = { name: q.name, x: q.values[0], y: q.values[1], mark: q.mark, label: q.label }; else if (flip(0.5)) q.rule = spelled(q.rule);
    if (q.refs && !q.refs.length && flip(0.5)) delete q.refs;
    if (q.values && !q.values.length && flip(0.5)) delete q.values;
    if (q.mark === 'none' && flip(0.5)) delete q.mark;
    if (q.label === q.name && flip(0.5)) delete q.label;
    return flip(0.2) ? { ...q, comment: '메모' } : q;
  });
  f.items = f.items.map((i: Raw) => {
    const q: Raw = { ...i, type: flip(0.5) ? spelled(i.type) : i.type };
    if (!q.values.length && flip(0.5)) delete q.values;
    if (q.text === '' && flip(0.5)) delete q.text; else if (q.text && flip(0.6)) q.text = tex(q.text);
    if (q.style === 'solid' && flip(0.5)) delete q.style; else if (q.style === 'dashed' && flip(0.6)) q.style = 'dotted'; else if (q.style === 'fill' && flip(0.6)) q.style = 'filled';
    if (q.refs.length > 1 && q.refs.every((n: string) => /^[A-Z]$/.test(n)) && flip(0.25)) q.refs = q.refs.join('');
    return q;
  });
  f.checks = f.checks.map((c: Raw) => ({ ...c, type: flip(0.4) ? ({ perp: 'perpendicular', len: 'length', oncircle: 'on_circle', ongraph: 'on-graph' } as Raw)[c.type] ?? c.type : c.type, values: c.values.map((n: number) => (flip(0.3) ? String(n) : n)) }));
  f.functions = f.functions.map((fn: Raw) => { const q: Raw = { ...fn }; if (q.style === 'solid' && flip(0.5)) delete q.style; if (q.label && flip(0.5)) q.label = `$${q.label}$`; if (q.min === 0 && q.max === 0 && flip(0.5)) { delete q.min; delete q.max; } return q; });
  if (f.kind === 'geometry') { if (flip(0.6)) delete f.axes; if (flip(0.6)) delete f.functions; } else if (flip(0.3)) f.axes = { x: [f.axes.xMin, f.axes.xMax], y: [f.axes.yMin, f.axes.yMax], xStep: f.axes.xStep, yStep: f.axes.yStep, xName: f.axes.xName, yName: f.axes.yName, equal: String(f.axes.equal), grid: f.axes.grid };
  if (!f.checks.length && flip(0.5)) delete f.checks;
  if (flip(0.5)) delete f.schemaVersion;
  if (flip(0.2)) { f.description = f.caption; delete f.caption; }
  const wrap = r();
  return wrap < 0.15 ? { figure: f } : wrap < 0.3 ? JSON.stringify(f) : wrap < 0.4 ? '```json\n' + JSON.stringify({ figure: f }) + '\n```' : f;
}
function falsify(valid: FigureSpec, r: () => number): FigureSpec | null {
  const f = clone(valid), kinds: (() => void)[] = [];
  const lengths = f.items.filter((i) => i.type === 'length' && /^\d+(\.\d+)?( ?cm)?$/.test(i.text));
  if (lengths.length >= 2) kinds.push(() => { const i = lengths[Math.floor(r() * lengths.length)]; i.text = i.text.replace(/^\d+(\.\d+)?/, (n) => String(Number(n) * 1.5 + 1)); });
  const angles = f.items.filter((i) => i.type === 'angle' && /^\d+(\.\d+)?°$/.test(i.text));
  if (angles.length) kinds.push(() => { const i = angles[Math.floor(r() * angles.length)]; i.text = `${((parseFloat(i.text) + 17) % 170) + 3}°`; });
  const numeric = f.checks.filter((c) => (c.type === 'len' || c.type === 'angle') && c.values.length === 1);
  if (numeric.length) kinds.push(() => { const c = numeric[Math.floor(r() * numeric.length)]; c.values = [c.values[0] * 1.3 + 2]; });
  const labelled = f.functions.filter((fn) => /^y ?=/.test(fn.label));
  if (labelled.length) kinds.push(() => { labelled[0].label = `${labelled[0].label}+7`; });
  if (!kinds.length) return null;
  kinds[Math.floor(r() * kinds.length)]();
  return f;
}
const BASES: FigureSpec[] = [TRIANGLE, GRAPH, ...Object.values(FIGURE_EXEMPLARS)].map((spec) => specOf(gateFigure(clone(spec))));

describe('properties', () => {
  it('format noise is invisible: 600 noisy writings of valid figures give the very same spec', () => {
    const r = rng(20261211);
    for (let n = 0; n < 600; n++) {
      const base = BASES[Math.floor(r() * BASES.length)], raw = noisy(base, r);
      const parsed = parseFigureSpec(normalizeFigureInput(clone(raw)));
      expect(parsed, JSON.stringify(raw).slice(0, 400)).toEqual(base);
      const gated = gateAiFigure(raw);
      expect(gated.ok ? [] : gated.errors).toEqual([]);
    }
  });

  it('a false claim is refused under the same noise: every figure the plain gate refuses stays refused', () => {
    const r = rng(7);
    let tried = 0;
    for (let n = 0; n < 900; n++) {
      const wrong = falsify(BASES[Math.floor(r() * BASES.length)], r);
      if (!wrong || gateFigure(clone(wrong)).ok) continue;
      tried++;
      expect(gateAiFigure(noisy(wrong, r)).ok, JSON.stringify(wrong).slice(0, 400)).toBe(false);
    }
    expect(tried).toBeGreaterThan(300);
  });

  it('is idempotent, and what it accepts passes the plain gate and is a fixed point', () => {
    const r = rng(3);
    for (let n = 0; n < 300; n++) {
      const raw = noisy(BASES[Math.floor(r() * BASES.length)], r);
      const once = normalizeFigureInput(clone(raw));
      expect(normalizeFigureInput(clone(once))).toEqual(once);
      const gated = gateAiFigure(raw);
      if (!gated.ok) continue;
      expect(gateFigure(clone(gated.spec)).ok).toBe(true); // the client and ATIMATH read it with the plain gate
      const again = gateAiFigure(clone(gated.spec));
      expect(again.ok && again.spec).toEqual(gated.spec);
    }
  });

  it('graphs in awkward frames: nothing the path on main accepts is refused, and nothing but the frame is changed', () => {
    const r = rng(17), ri = (a: number, b: number) => a + Math.floor(r() * (b - a + 1));
    const frame = () => { const w = [2, 4, 5, 6, 8, 10, 12, 20][ri(0, 7)]; return { xMin: -w + ri(0, 3), xMax: w - ri(0, 2) + 1, yMin: -w + ri(0, 3), yMax: w + ri(0, 6), xStep: [0, 1, 1, 1, 2, 5][ri(0, 5)], yStep: [0, 1, 1, 2, 5][ri(0, 4)], xName: 'x', yName: 'y', equal: r() < 0.3, grid: r() < 0.3 }; };
    const graph = (caption: string, points: FigurePoint[], functions: FigureSpec['functions'], items: FigureItem[]): FigureSpec => ({ schemaVersion: 'ati-figure/1', kind: 'graph', caption, axes: frame(), points, functions, items, checks: [] });
    const fn = (name: string, expr: string, label = '', style: 'solid' | 'dashed' = 'solid') => ({ name, expr, min: 0, max: 0, style, label });
    const make = (): FigureSpec => {
      const kind = ri(0, 3);
      if (kind === 0) { // a line and its intercepts, coordinates on the labels, O written out
        const a = ri(1, 9) * (r() < 0.5 ? 1 : -1), b = ri(1, 9);
        return graph('직선과 두 축의 교점', [pt('O', 'xy', [], [0, 0], 'none', r() < 0.5 ? 'O' : ''), pt('A', 'xy', [], [a, 0], 'dot', r() < 0.6 ? `A(${a}, 0)` : 'A'), pt('B', 'xy', [], [0, b], 'dot', r() < 0.6 ? `B(0, ${b})` : 'B')], [fn('f', `${-b / a}*x+${b}`)], [it_('curve', ['f'])]);
      }
      if (kind === 1) { // a parabola with its roots and its vertex read on the axis
        const p = ri(-4, 3), q = p + ri(1, 5), k = [1, 1, 2, 0.5, -1][ri(0, 4)];
        return graph('이차함수의 그래프', [pt('A', 'on-graph', ['f'], [p], 'dot'), pt('B', 'on-graph', ['f'], [q], 'dot'), pt('P', 'on-graph', ['f'], [(p + q) / 2], 'dot')], [fn('f', `${k}*(x-(${p}))*(x-(${q}))`, r() < 0.5 ? 'y=f(x)' : '')], [it_('curve', ['f']), it_('vguide', ['P'], String((p + q) / 2), 'dashed')]);
      }
      if (kind === 2) { // a circle with its centre and a radius: equal units are forced
        const cx = ri(-3, 3), cy = ri(-3, 3), radius = ri(1, 6);
        return graph('원과 중심', [pt('C', 'xy', [], [cx, cy], 'dot', `C(${cx}, ${cy})`), pt('P', 'polar', ['C'], [radius, ri(0, 359)], 'dot')], [], [it_('circle', ['C'], '', 'solid', [radius]), it_('segment', ['C', 'P']), it_('length', ['C', 'P'], String(radius))]);
      }
      const x0 = ri(-3, 3), y0 = ri(-3, 3); // two lines meeting at a point, guides to both axes
      return graph('두 직선의 교점', [pt('P', 'xy', [], [x0, y0], 'dot', `P(${x0}, ${y0})`)], [fn('f', `${ri(1, 3)}*(x-(${x0}))+(${y0})`), fn('g', `${-ri(1, 3)}*(x-(${x0}))+(${y0})`, '', 'dashed')], [it_('curve', ['f']), it_('curve', ['g']), it_('vguide', ['P'], String(x0), 'dashed'), it_('hguide', ['P'], String(y0), 'dashed')]);
    };
    const hidingO = (points: FigurePoint[]) => points.map((p) => (p.name === 'O' ? { ...p, label: '' } : p));
    let before = 0, after = 0;
    for (let n = 0; n < 500; n++) {
      const figure = make(), today = gateFigure(completeFigureDraft(clone(figure))), got = gateAiFigure(clone(figure));
      if (today.ok) { before++; expect(got.ok ? [] : got.errors, JSON.stringify(figure)).toEqual([]); }
      if (!got.ok) continue;
      after++;
      expect(gateFigure(clone(got.spec)).ok).toBe(true);
      const again = gateAiFigure(clone(got.spec));
      expect(again.ok && again.spec, JSON.stringify(figure)).toEqual(got.spec);
      expect({ ...got.spec, axes: null, points: hidingO(got.spec.points) }).toEqual({ ...figure, axes: null, points: hidingO(figure.points) });
    }
    console.log(`graphs in awkward frames accepted — before: ${before}/500, after: ${after}/500`);
    expect(before).toBeLessThan(400); // the frames are awkward on purpose: the path on main refuses many of these
    expect(after).toBeGreaterThan(480); // what is left is a guide for a point at the origin, which no frame can help
  });

  it('never throws on junk, and stays idempotent on it', () => {
    const r = rng(11), B = '\\';
    const atoms: unknown[] = [null, undefined, 0, -1, 2.5, 1e9, NaN, Infinity, true, '', 'A', 'f', 'xy', 'polygon', 'graph', 'dashed', '5', '1/2', `$5${B}text{cm}$`, `${B}vec{a}`, '{', '{"a":1}', '__proto__', 'constructor', '<b>', '&amp;', 'a'.repeat(300), String.fromCharCode(0), '\n', [], {}, [null], { name: 'A' }];
    const keys = ['schemaVersion', 'kind', 'type', 'caption', 'axes', 'points', 'functions', 'items', 'checks', 'name', 'rule', 'refs', 'values', 'mark', 'label', 'text', 'style', 'expr', 'min', 'max', 'x', 'y', 'xMin', 'xMax', 'figure', 'figures', 'constructor', 'prototype', 'radius', 'center', 'dashed', 'fill', 'domain', 'length'];
    const pick = <T,>(list: T[]): T => list[Math.floor(r() * list.length)];
    const junk = (depth: number): unknown => {
      const t = r();
      if (depth <= 0 || t < 0.45) return pick(atoms);
      if (t < 0.7) return Array.from({ length: Math.floor(r() * 4) }, () => junk(depth - 1));
      const o: Raw = {};
      for (let i = 0, n = Math.floor(r() * 6); i < n; i++) o[pick(keys)] = junk(depth - 1);
      return o;
    };
    const mutate = (node: any): void => {
      if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) { if (r() < 0.12) node[i] = junk(2); else mutate(node[i]); } }
      else if (node && typeof node === 'object') for (const key of Object.keys(node)) { const t = r(); if (t < 0.06) delete node[key]; else if (t < 0.16) node[key] = junk(2); else mutate(node[key]); }
    };
    const text = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v === undefined ? '∅' : v));
    for (let n = 0; n < 4000; n++) {
      let raw: unknown;
      if (n % 3 === 0) raw = junk(4); else { raw = clone(pick(BASES)); mutate(raw); }
      let once: unknown;
      expect(() => { once = normalizeFigureInput(raw); }).not.toThrow();
      expect(text(normalizeFigureInput(once))).toBe(text(once));
      const gated = gateAiFigure(raw);
      expect(typeof gated.ok).toBe('boolean');
      if (gated.ok) expect(gateFigure(clone(gated.spec)).ok).toBe(true);
      else expect(gated.errors.length > 0 && gated.errors.every((e) => typeof e === 'string' && e.length > 0)).toBe(true);
    }
  });

  it('is not led astray by keys of Object.prototype or by a huge label', () => {
    const raw = JSON.parse('{"__proto__":{"points":[]},"constructor":{"items":[]},"kind":"geometry","caption":"c"}');
    expect(gateAiFigure(raw).ok).toBe(false);
    expect(({} as Raw).points).toBeUndefined();
    const big = edit(TRIANGLE, (f) => { f.items[4].text = `$${'x'.repeat(50_000)}$`; });
    expect(gateAiFigure(big).ok).toBe(false);
  });
});

describe('realistic messy model outputs: today’s path against gateAiFigure', () => {
  const MESSY: Record<string, unknown> = {
    'right triangle, units in LaTeX, no axes': { kind: 'geometry', caption: '직각삼각형 ABC', points: [pt('C', 'xy', [], [0, 0]), pt('B', 'xy', [], [12, 0]), pt('A', 'xy', [], [0, 5])],
      items: [it_('polygon', ['A', 'B', 'C']), it_('right-angle', ['A', 'C', 'B']), it_('length', ['A', 'C'], '$5\\text{cm}$'), it_('length', ['C', 'B'], '$12\\,\\mathrm{cm}$'), it_('length', ['A', 'B'], '$x$')], checks: [{ type: 'len', refs: ['A', 'C'], values: [5] }, { type: 'len', refs: ['C', 'B'], values: [12] }] },
    'points as {name, x, y}, terse items': { kind: 'geometry', caption: '삼각형 ABC', points: [{ name: 'A', x: 2, y: 4 }, { name: 'B', x: 0, y: 0 }, { name: 'C', x: 6, y: 0 }], items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }, { type: 'length', refs: ['B', 'C'], text: '6' }] },
    'isosceles triangle from two circles, angle labels in LaTeX': { schemaVersion: 'ati-figure/1', kind: 'geometry', caption: '$\\overline{AB}=\\overline{AC}$인 이등변삼각형 ABC', points: [pt('B', 'xy', [], [0, 0]), pt('C', 'xy', [], [6, 0]), pt('A', 'circle-circle', ['B', 'C'], [5, 5, 1])], functions: [],
      items: [it_('polygon', ['A', 'B', 'C']), it_('ticks', ['A', 'B'], '', 'solid', [1]), it_('ticks', ['A', 'C'], '', 'solid', [1]), it_('angle', ['C', 'B', 'A'], '$x^\\circ$', 'solid', [1]), it_('angle', ['B', 'A', 'C'], '$73.74^{\\circ}$', 'solid', [1])], checks: [{ type: 'equal', refs: ['A', 'B', 'A', 'C'], values: [] }] },
    'graph whose points lie outside the axes': { schemaVersion: 'ati-figure/1', kind: 'graph', caption: '일차함수의 그래프와 두 축의 교점', axes: { xMin: -1, xMax: 4, yMin: -1, yMax: 5, xStep: 1, yStep: 1, xName: 'x', yName: 'y', equal: false, grid: false },
      points: [pt('A', 'xy', [], [5, 0], 'dot'), pt('B', 'xy', [], [0, 10], 'dot')], functions: [{ name: 'f', expr: '-2*x+10', min: 0, max: 0, style: 'solid', label: 'y=-2x+10' }], items: [it_('curve', ['f'])], checks: [{ type: 'ongraph', refs: ['f', 'A', 'B'], values: [] }] },
    'quadratic y=x^2-4x+3: no kind, no axes, LaTeX label': { caption: '이차함수 $y=x^2-4x+3$의 그래프', points: [{ name: 'A', rule: 'on-graph', refs: ['f'], values: [1], mark: 'dot', label: 'A' }, { name: 'B', rule: 'on-graph', refs: ['f'], values: [3], mark: 'dot', label: 'B' }, { name: 'P', rule: 'on-graph', refs: ['f'], values: [2], mark: 'dot', label: 'P' }],
      functions: [{ name: 'f', expr: 'x^2 - 4x + 3', label: '$y=x^2-4x+3$' }], items: [{ type: 'curve', refs: ['f'] }], checks: [{ type: 'ongraph', refs: ['f', 'A', 'B', 'P'] }] },
    'cuboid as an oblique projection, hidden edges by a dashed flag': { kind: 'geometry', caption: '직육면체 ABCD-EFGH', points: [{ name: 'E', x: 0, y: 0 }, { name: 'F', x: 4, y: 0 }, { name: 'B', x: 4, y: 2 }, { name: 'A', x: 0, y: 2 }, { name: 'H', rule: 'polar', refs: ['E'], values: [3, 35] }, { name: 'G', rule: 'translate', refs: ['F', 'E', 'H'] }, { name: 'C', rule: 'translate', refs: ['B', 'E', 'H'] }, { name: 'D', rule: 'translate', refs: ['A', 'E', 'H'] }],
      items: [{ type: 'polygon', refs: ['E', 'F', 'B', 'A'] }, { type: 'segment', refs: ['F', 'G'] }, { type: 'segment', refs: ['B', 'C'] }, { type: 'segment', refs: ['A', 'D'] }, { type: 'segment', refs: ['G', 'C'] }, { type: 'segment', refs: ['C', 'D'] }, { type: 'segment', refs: ['E', 'H'], dashed: true }, { type: 'segment', refs: ['H', 'G'], dashed: true }, { type: 'segment', refs: ['H', 'D'], dashed: true }, { type: 'length', refs: ['E', 'F'], text: 4 }, { type: 'length', refs: ['F', 'G'], text: 3 }, { type: 'length', refs: ['F', 'B'], text: 2 }],
      checks: [{ type: 'parallel', refs: ['E', 'H', 'F', 'G'] }] },
    'circle and chord, wrapped and fenced, aliases': '```json\n' + JSON.stringify({ figure: { kind: 'geometry', caption: '원 O와 현 AB', points: [{ name: 'O', rule: 'xy', values: [0, 0], mark: 'dot' }, { name: 'A', rule: 'polar', refs: ['O'], values: [5, 150] }, { name: 'B', rule: 'polar', refs: ['O'], values: [5, 30] }, { name: 'M', rule: 'midpoint', refs: ['A', 'B'] }],
      items: [{ type: 'circle', center: 'O', radius: 5 }, { type: 'segment', refs: ['A', 'B'] }, { type: 'segment', refs: ['O', 'M'], style: 'dotted' }, { type: 'right_angle', refs: ['O', 'M', 'B'] }, { type: 'length', refs: ['O', 'A'], label: '5' }, { type: 'segment', refs: ['O', 'A'] }], checks: [{ type: 'perpendicular', refs: ['O', 'M', 'A', 'B'] }, { type: 'on_circle', refs: ['O', 'A', 'B'] }] } }) + '\n```',
    'parallelogram, numbers as text': { kind: 'geometry', caption: '평행사변형 ABCD', points: [{ name: 'A', rule: 'xy', refs: [], values: ['2', '3'], mark: 'none', label: 'A' }, { name: 'B', rule: 'xy', refs: [], values: ['0', '0'], mark: 'none', label: 'B' }, { name: 'C', rule: 'xy', refs: [], values: ['6', '0'], mark: 'none', label: 'C' }, { name: 'D', rule: 'translate', refs: ['A', 'B', 'C'], values: [], mark: 'none', label: 'D' }, { name: 'O', rule: 'intersect', refs: ['A', 'C', 'B', 'D'], values: [], mark: 'dot', label: 'O' }],
      items: [it_('polygon', ['A', 'B', 'C', 'D']), it_('segment', ['A', 'C']), it_('segment', ['B', 'D']), { type: 'parallelMark', refs: ['A', 'D'], values: ['1'], text: '', style: 'solid' }, { type: 'parallelMark', refs: ['B', 'C'], values: ['1'], text: '', style: 'solid' }, it_('length', ['B', 'C'], '6')], checks: [{ type: 'parallel', refs: ['A', 'D', 'B', 'C'], values: [] }, { type: 'ratio', refs: ['A', 'O', 'C'], values: ['1', '1'] }] },
    'similar triangles, \\frac label, extra keys': { type: 'geometry', description: 'DE와 BC가 평행한 삼각형 ABC', note: '닮음', points: [{ name: 'B', rule: 'xy', values: [0, 0], comment: '기준' }, { name: 'C', rule: 'xy', values: [9, 0] }, { name: 'A', rule: 'circle-circle', refs: ['B', 'C'], values: [6, 7.5, 1] }, { name: 'D', rule: 'along', refs: ['A', 'B'], values: [4] }, { name: 'E', rule: 'along', refs: ['A', 'C'], values: [5] }],
      items: [{ type: 'polygon', refs: ['A', 'B', 'C'], id: 1 }, { type: 'segment', refs: ['D', 'E'] }, { type: 'length', refs: ['A', 'D'], text: '4' }, { type: 'length', refs: ['D', 'B'], text: '2' }, { type: 'length', refs: ['A', 'E'], text: '5' }, { type: 'length', refs: ['E', 'C'], text: '$\\frac{5}{2}$' }, { type: 'length', refs: ['B', 'C'], text: '9' }, { type: 'length', refs: ['D', 'E'], text: 'x' }], checks: [{ type: 'parallel', refs: ['D', 'E', 'B', 'C'] }] },
    'line and intercept triangle: no axes, O twice, \\frac in the rule': { kind: 'graph', caption: '직선 $y=-\\frac{1}{2}x+3$과 좌표축으로 둘러싸인 삼각형', points: [{ name: 'O', rule: 'xy', values: [0, 0], label: 'O' }, { name: 'A', rule: 'xy', values: [6, 0], mark: 'dot', label: 'A' }, { name: 'B', rule: 'xy', values: [0, 3], mark: 'dot', label: 'B' }],
      functions: [{ name: 'f', expr: '-\\frac{1}{2}x+3', style: 'solid', label: '$y=-\\frac{1}{2}x+3$' }], items: [{ type: 'polygon', refs: ['O', 'A', 'B'], style: 'filled' }, { type: 'curve', refs: ['f'] }], checks: [{ type: 'on-graph', refs: ['f', 'A', 'B'] }] },
    'inscribed angle, mark as a boolean': { kind: 'geometry', caption: '원 O에서 호 AB에 대한 원주각과 중심각', points: [{ name: 'O', rule: 'xy', values: [0, 0], mark: true }, { name: 'A', rule: 'polar', refs: ['O'], values: [3, 200] }, { name: 'B', rule: 'polar', refs: ['O'], values: [3, 340] }, { name: 'P', rule: 'polar', refs: ['O'], values: [3, 90] }],
      items: [{ type: 'circle', refs: ['O'], values: [3] }, { type: 'segment', refs: ['O', 'A'] }, { type: 'segment', refs: ['O', 'B'] }, { type: 'segment', refs: ['P', 'A'] }, { type: 'segment', refs: ['P', 'B'] }, { type: 'angle', refs: ['A', 'O', 'B'], text: '140°' }, { type: 'angle', refs: ['A', 'P', 'B'], text: 'x' }], checks: [{ type: 'oncircle', refs: ['O', 'A', 'B', 'P'], values: [3] }, { type: 'angle', refs: ['A', 'O', 'B'], values: [140] }] },
    'parabola and line, axes as ranges, x**2': { kind: 'graph', caption: '포물선과 직선의 두 교점 A, B', axes: { x: [-3, 4], y: [-2, 10] }, points: [{ name: 'A', rule: 'xy', values: [-1, 1], mark: 'dot' }, { name: 'B', rule: 'xy', values: [2, 4], mark: 'dot' }],
      functions: [{ name: 'f', expr: 'x**2', label: 'y=x^2' }, { name: 'g', expr: 'x+2', label: 'y=x+2' }], items: [{ type: 'curve', refs: ['f'] }, { type: 'curve', refs: ['g'] }, { type: 'vguide', refs: ['A'], text: '-1', style: 'dotted' }, { type: 'vguide', refs: ['B'], text: '2', style: 'dotted' }], checks: [{ type: 'ongraph', refs: ['f', 'A', 'B'] }, { type: 'ongraph', refs: ['g', 'A', 'B'] }] },
    'trapezoid with a height, refs as words': { kind: 'geometry', caption: '사다리꼴 ABCD와 높이 AH', points: [{ name: 'A', rule: 'xy', values: [2, 4] }, { name: 'B', rule: 'xy', values: [0, 0] }, { name: 'C', rule: 'xy', values: [9, 0] }, { name: 'D', rule: 'xy', values: [7, 4] }, { name: 'H', rule: 'foot', refs: 'A, B, C' }],
      items: [{ type: 'polygon', refs: 'ABCD' }, { type: 'segment', refs: 'AH', style: 'dashed', text: '4' }, { type: 'rightAngle', refs: 'AHC' }, { type: 'length', refs: 'AD', text: '5' }, { type: 'length', refs: 'BC', text: '9' }], checks: [{ type: 'perp', refs: ['A', 'H', 'B', 'C'] }] },
  };

  it('accepts all of them where the path on main today accepts one', () => {
    const today = (raw: unknown) => { try { return gateFigure(completeFigureDraft(raw)).ok; } catch { return false; } };
    const names = Object.keys(MESSY);
    const before = names.filter((name) => today(clone(MESSY[name]))), after = names.filter((name) => gateAiFigure(clone(MESSY[name])).ok);
    console.log(`messy model outputs accepted — before (gateFigure(completeFigureDraft(x))): ${before.length}/${names.length}, after (gateAiFigure(x)): ${after.length}/${names.length}`);
    expect(names.length).toBeGreaterThanOrEqual(10);
    expect(before.length).toBeLessThanOrEqual(2);
    expect(names.filter((name) => !after.includes(name))).toEqual([]);
  });

  it.each(Object.keys(MESSY))('%s: accepted, stable, and what the plain gate reads', (name) => {
    const got = gateAiFigure(clone(MESSY[name]));
    expect(got.ok ? [] : got.errors).toEqual([]);
    if (!got.ok) return;
    expect(gateFigure(clone(got.spec)).ok).toBe(true);
    expect(got.scene.overlaps).toEqual([]);
    const again = gateAiFigure(clone(got.spec));
    expect(again.ok && again.spec).toEqual(got.spec);
  });

  it('draws the hidden edges of the cuboid dashed and its three lengths at one scale', () => {
    const got = gateAiFigure(clone(MESSY['cuboid as an oblique projection, hidden edges by a dashed flag']));
    if (!got.ok) throw new Error(got.errors.join(' | '));
    expect(got.spec.items.filter((i) => i.type === 'segment' && i.style === 'dashed').map((i) => i.refs.join(''))).toEqual(['EH', 'HG', 'HD']);
    expect(got.spec.items.filter((i) => i.type === 'length').map((i) => i.text)).toEqual(['4', '3', '2']);
    expect(got.scene.strokes.filter((stroke) => stroke.dashed)).toHaveLength(3);
  });
});

describe('the prompt rules and their examples', () => {
  const block = figurePromptBlock();

  it.each(Object.entries(FIGURE_EXEMPLARS))('example %s passes the plain gate as it stands, without a warning', (_name, spec) => {
    const got = gateFigure(clone(spec));
    expect(got.ok ? [] : got.errors).toEqual([]);
    expect(got.ok && got.warnings).toEqual([]);
    expect(got.ok && got.scene.overlaps).toEqual([]);
  });

  it.each(Object.entries(FIGURE_EXEMPLARS))('example %s printed without its default keys is read back to the same spec', (_name, spec) => {
    const terse = terseFigure(spec);
    expect(JSON.stringify(terse).length).toBeLessThan(JSON.stringify(spec).length * 0.85);
    expectSameAs(JSON.parse(JSON.stringify(terse)), spec);
  });

  it('the examples do what the rules say: built from conditions, true sizes, the unknown as x, no answer written', () => {
    const { triangle, solid, pyramid, sector, parabola } = FIGURE_EXEMPLARS;
    const at = (spec: FigureSpec, name: string) => solveFigure(spec).points.get(name)!;
    const length = (spec: FigureSpec, a: string, b: string) => Math.hypot(at(spec, a).x - at(spec, b).x, at(spec, a).y - at(spec, b).y);
    // SAS 5, 8, 60° gives AC = 7: drawn at 7, labelled x, and 7 is nowhere on the figure.
    expect(length(triangle, 'A', 'C')).toBeCloseTo(7, 9);
    expect(triangle.points.map((p) => p.rule)).toEqual(['xy', 'xy', 'polar', 'foot']);
    expect(triangle.items.find((i) => i.type === 'length' && i.refs.join('') === 'AC')?.text).toBe('x');
    expect(figureRevealsAnswer(triangle, { prompt: '삼각형 ABC에서 $\\overline{AB}=5$, $\\overline{BC}=8$, $\\angle B=60^\\circ$일 때 $\\overline{AC}$의 길이는?', choices: [], answer: { canonical: '7' } })).toBeNull();
    // Placement: A on top, B lower left, C lower right; the base horizontal.
    expect(at(triangle, 'A').y).toBeGreaterThan(at(triangle, 'B').y);
    expect(at(triangle, 'B').x).toBeLessThan(at(triangle, 'C').x);
    expect(at(triangle, 'B').y).toBe(at(triangle, 'C').y);
    // A given height is a solid line; dashed is for hidden edges and auxiliary lines only.
    expect(triangle.items.every((i) => i.style === 'solid')).toBe(true);
    for (const spec of [solid, pyramid]) {
      expect(spec.kind).toBe('geometry');
      expect(spec.items.filter((i) => i.style === 'dashed').every((i) => i.type === 'segment')).toBe(true);
      expect(spec.checks.every((c) => ['parallel', 'ratio', 'collinear'].includes(c.type))).toBe(true);
      expect(spec.items.some((i) => i.type === 'right-angle' || i.type === 'angle')).toBe(false);
    }
    expect(solid.items.filter((i) => i.style === 'dashed').map((i) => i.refs.join(''))).toEqual(['EH', 'HG', 'HD']); // the three edges at the hidden corner
    expect(solid.items.filter((i) => i.type === 'polygon')).toHaveLength(1); // the back face is not closed
    expect(length(solid, 'F', 'G')).toBeCloseTo(3, 9); // a depth edge that carries a number is drawn at that length
    expect(length(pyramid, 'B', 'C')).toBeCloseTo(3, 9); // one that carries none is drawn at half (6 → 3)
    expect(sector.items.filter((i) => i.style === 'fill')).toHaveLength(1);
    expect(parabola.axes.xMin).toBeLessThan(0);
    expect(figureRevealsAnswer(parabola, { prompt: '이차함수 $y=x^2-4x+3$의 그래프의 꼭짓점의 $y$좌표는? 점 C(4, 3)은 그래프 위의 점이다.', choices: [], answer: { canonical: '-1' } })).toBeNull();
  });

  it('the construction rules mean what the rule text says (checked against the solver)', () => {
    const solved = solveFigure(parseFigureSpec({ schemaVersion: 'ati-figure/1', kind: 'geometry', caption: 'c', axes: ZERO_AXES, functions: [], checks: [], items: [it_('segment', ['A', 'B'])],
      points: [pt('A', 'xy', [], [0, 0]), pt('B', 'xy', [], [4, 0]), pt('P', 'polar', ['A', 'B'], [2, 90]), pt('Q', 'polar', ['A'], [2, 30]), pt('R', 'rotate', ['B', 'A'], [90]), pt('S', 'circle-circle', ['A', 'B'], [3, 3, 1]), pt('T', 'line-circle', ['A', 'B', 'B'], [1, 0]),
        pt('U', 'line-circle', ['A', 'B', 'B'], [1, 1]), pt('V', 'along', ['A', 'B'], [1]), pt('W', 'translate', ['P', 'A', 'B'], []), pt('X', 'reflect', ['P', 'A', 'B'], []), pt('Y', 'divide', ['A', 'B'], [1, 3]), pt('Z', 'foot', ['S', 'A', 'B'], [])] }));
    const xy = (name: string) => { const p = solved.points.get(name)!; return [+p.x.toFixed(6), +p.y.toFixed(6)]; };
    expect(xy('P')).toEqual([0, 2]); // turned counter-clockwise from ray AB
    expect(xy('Q')).toEqual([+(2 * Math.cos(Math.PI / 6)).toFixed(6), 1]); // from the +x direction
    expect(xy('R')).toEqual([0, 4]); // counter-clockwise about A
    expect(xy('S')[1]).toBeGreaterThan(0); // side 1: left of A→B
    expect(xy('T')).toEqual([3, 0]); // k 0: nearer A
    expect(xy('U')).toEqual([5, 0]); // k 1: farther
    expect(xy('V')).toEqual([1, 0]); // a distance, not a ratio
    expect(xy('W')).toEqual([4, 2]); // P moved by vector AB
    expect(xy('X')).toEqual([0, -2]);
    expect(xy('Y')).toEqual([1, 0]); // AP:PB = 1:3
    expect(xy('Z')).toEqual([2, 0]);
    // Every rule, item type and check type of the spec is named in the rules.
    const rules = FIGURE_PROMPT_RULES.join('\n');
    for (const word of [...FIGURE_POINT_RULES, ...FIGURE_ITEM_TYPES, ...FIGURE_CHECK_TYPES]) expect(rules).toContain(word);
  });

  it('the function labels the rules ask for are ones the gate reads (and the bare forms they steer away from are not)', () => {
    const graphWith = (expr: string, label: string) => gateFigure({ schemaVersion: 'ati-figure/1', kind: 'graph', caption: 'c', axes: { xMin: -1, xMax: 7, yMin: -3, yMax: 3, xStep: 1, yStep: 1, xName: 'x', yName: 'y', equal: false, grid: false },
      points: [], functions: [{ name: 'f', expr, min: 0.5, max: 6, style: 'solid', label }], items: [it_('curve', ['f'])], checks: [] });
    expect(graphWith('sin(x)', 'y=sin(x)').ok).toBe(true);
    expect(graphWith('x^2-4*x+3', 'y=x^2-4x+3').ok).toBe(true);
    expect(graphWith('ln(x)/ln(2)', '').ok).toBe(true);
    expect(graphWith('sin(x)', 'y=sin x').ok).toBe(false);
    expect(graphWith('ln(x)/ln(2)', 'y=log_2 x').ok).toBe(false);
  });

  it('carry the conventions of gf2 and gratik in words a model can follow', () => {
    for (const phrase of [
      '좌표를 어림하지 말고 조건을 rule로 옮긴다', // construct, do not guess
      'A 위·B 왼쪽 아래·C 오른쪽 아래', 'A 왼쪽 위·B 왼쪽 아래·C 오른쪽 아래·D 오른쪽 위', '마름모는 A 위·B 왼쪽·C 아래·D 오른쪽', // placement
      '닮음·평행선과 비례 그림에는 parallel 화살표를 달지 않는다', // no parallel arrows where the text carries the condition
      '글자의 비 = 그린 길이의 비', '정답의 크기로 그리고 글자만 x', // true lengths, the unknown as x
      '각은 180° 이하만', '같은 개수의 ticks(같은 길이)', '크기가 같은 각은 글자 없이 같은 호 개수로', // angles, tick marks, equal angles by arcs
      '문제에 주어진 조건만 표시한다', 'ticks는 두 종류까지만', // restraint
      'dashed는 보이지 않는 모서리와 풀이용 보조선·연장선에만', '변·대각선·중선·주어진 높이는 실선', // dashed only for hidden or auxiliary
      'fill은 묻는 영역 하나에만', '정답 값은 caption·label·text 어디에도 쓰지 않는다',
      '모든 점과 곡선이 여유 있게 들어가는 범위', '원·각·길이를 다루면 equal=true', // graph frame
      '"y=sin(x)"처럼 괄호를 쓴 식(밑이 있는 로그는 "")', // the label forms the gate can read
      '입체(직육면체·각기둥·각뿔·단면)는 kind=geometry 겨냥도', '보이지 않는 모서리만 dashed', '뒷면을 polygon으로 닫지 않는다', // solids
      '통계 그래프·표', 'figure를 null로 두고 figureText에 글로 적는다', // statistics as text
    ]) expect(block).toContain(phrase);
  });

  it('is one compact block: shorter than the rules it replaces, with one example of each kind', () => {
    expect(FIGURE_PROMPT_RULES.join('').length).toBeLessThan(3800);
    expect(block.length).toBeLessThan(5412); // the enum list, FIGURE_RULES.slice(2) and two full examples in the prompts today
    expect(block.split('\n').every((line) => line.startsWith('   - '))).toBe(true);
    expect(block.match(/예시\(geometry\)/g)).toHaveLength(1);
    expect(block.match(/예시\(graph\)/g)).toHaveLength(1);
    expect(figurePromptBlock({ exemplars: [], bullet: '* ' }).split('\n')).toHaveLength(FIGURE_PROMPT_RULES.length);
  });

  it('picks the example that fits the problem', () => {
    const captionFor = (stem: string) => figureExemplarsFor({ stem }).map((spec) => spec.caption.slice(0, 5));
    expect(captionFor('밑면의 가로가 3, 세로가 4이고 높이가 5인 직육면체의 겉넓이')).toEqual(['직육면체 ']);
    expect(captionFor('밑면이 정사각형인 사각뿔의 부피')).toEqual(['밑면이 정']);
    expect(captionFor('이차함수 $y=x^2-4x+3$의 그래프')).toEqual(['이차함수 ']);
    expect(captionFor('원 O의 반지름의 길이가 6일 때 부채꼴의 넓이')).toEqual(['반지름이 ']);
    expect(captionFor('삼각형 ABC에서 변 AC의 길이')).toEqual(['삼각형 A']);
    expect(figureExemplarsFor({ stem: '' })).toHaveLength(2);
    expect(figureExemplarsFor({ stem: '다음을 구하시오.', box: { kind: 'conditions', items: ['정육면체의 한 모서리의 길이는 3이다.'] } })[0]).toBe(FIGURE_EXEMPLARS.solid);
  });
});

describe('audit regression fixes: P0 contradictions, supplementary gate checks, P1/P2 repairs', () => {
  it('P0-1: withoutSecondOrigin does not hide coincident labelled points at the origin', () => {
    const withA = {
      schemaVersion: 'ati-figure/1', kind: 'graph', caption: '원점과 겹친 점 A',
      axes: { xMin: -2, xMax: 4, yMin: -2, yMax: 4, xStep: 1, yStep: 1, xName: 'x', yName: 'y', equal: false, grid: false },
      points: [
        { name: 'O', rule: 'xy', refs: [], values: [0, 0], mark: 'dot', label: 'O' },
        { name: 'A', rule: 'xy', refs: [], values: [0, 0], mark: 'dot', label: 'A' },
        { name: 'B', rule: 'xy', refs: [], values: [2, 2], mark: 'dot', label: 'B' },
      ],
      functions: [], items: [{ type: 'segment', refs: ['O', 'B'], values: [], text: '', style: 'solid' }], checks: [],
    };
    expect(gateFigure(withA).ok).toBe(false);
    expect(gateAiFigure(withA).ok).toBe(false);

    const bothO = {
      ...withA,
      points: [
        { name: 'O', rule: 'xy', refs: [], values: [0, 0], mark: 'dot', label: 'O' },
        { name: 'P', rule: 'xy', refs: [], values: [0, 0], mark: 'dot', label: 'O' },
        { name: 'B', rule: 'xy', refs: [], values: [2, 2], mark: 'dot', label: 'B' },
      ],
    };
    expect(gateFigure(bothO).ok).toBe(false);
    expect(gateAiFigure(bothO).ok).toBe(false);
  });

  it('P0-2: sanitizeFigureLabel preserves operator precedence of fractions around ^, /, ÷ and bare \\frac32', () => {
    expect(sanitizeFigureLabel('$\\frac{3}{2}^2$')).toBe('(3/2)^2');
    expect(sanitizeFigureLabel('$\\frac32^2$')).toBe('(3/2)^2');
    expect(sanitizeFigureLabel('$y=\\frac{3}{2}^x$')).toBe('y=(3/2)^x');
    expect(sanitizeFigureLabel('$1/\\frac{1}{2}$')).toBe('1/(1/2)');
    expect(sanitizeFigureLabel('6 ÷ \\frac{3}{2}')).toBe('6 ÷ (3/2)');
    expect(sanitizeFigureLabel('$2^\\frac{1}{2}$')).toBe('2^(1/2)');
    expect(sanitizeFigureLabel('$1/\\frac{1}{2}\\text{cm}$')).toBe('1/(1/2) cm');

    // Contradiction: \frac{3}{2}^2 (=2.25) on length 0.75 segment must be refused
    const contraLen = {
      kind: 'geometry', caption: '삼각형',
      points: [{ name: 'C', x: 0, y: 0 }, { name: 'B', x: 4, y: 0 }, { name: 'A', x: 0, y: 0.75 }],
      items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }, { type: 'length', refs: ['A', 'C'], text: '$\\frac{3}{2}^2$' }, { type: 'length', refs: ['C', 'B'], text: '4' }],
    };
    expect(gateAiFigure(contraLen).ok).toBe(false);
    expect(gateAiFigure({ ...contraLen, items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }, { type: 'length', refs: ['A', 'C'], text: '$\\frac32^2$' }, { type: 'length', refs: ['C', 'B'], text: '4' }] }).ok).toBe(false);

    // Contradiction: 3/(2^x) labelled y=\frac{3}{2}^x must be refused
    const contraExp = {
      kind: 'graph', caption: '지수함수',
      axes: { xMin: -2, xMax: 3, yMin: -1, yMax: 5, xStep: 1, yStep: 1 },
      points: [], functions: [{ name: 'f', expr: '3/(2^x)', label: '$y=\\frac{3}{2}^x$' }],
      items: [{ type: 'curve', refs: ['f'] }],
    };
    expect(gateAiFigure(contraExp).ok).toBe(false);

    // Valid curve (3/2)^x with label y=\frac{3}{2}^x must pass
    const validExp = {
      kind: 'graph', caption: '지수함수',
      axes: { xMin: -2, xMax: 3, yMin: -1, yMax: 5, xStep: 1, yStep: 1 },
      points: [], functions: [{ name: 'f', expr: '(3/2)^x', label: '$y=\\frac{3}{2}^x$' }],
      items: [{ type: 'curve', refs: ['f'] }],
    };
    expect(gateAiFigure(validExp).ok).toBe(true);
  });

  it('P0-3: plainLabel keeps script braces when followed by a digit', () => {
    expect(sanitizeFigureLabel('$1^{2}5$')).toBe('1^{2}5');
    expect(sanitizeFigureLabel('1^{2}5')).toBe('1^{2}5');
    const contra = {
      kind: 'geometry', caption: '삼각형',
      points: [{ name: 'C', x: 0, y: 0 }, { name: 'B', x: 4, y: 0 }, { name: 'A', x: 0, y: 1 }],
      items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }, { type: 'length', refs: ['A', 'C'], text: '$1^{2}5$' }, { type: 'length', refs: ['C', 'B'], text: '4' }],
    };
    expect(gateAiFigure(contra).ok).toBe(false);
  });

  it('P0-4: supplementary gate refuses contradictory m/m^2/km^2/mm^2 lengths while keeping algebraic 5m allowed', () => {
    // Contradiction in geometry: 999 m on len-3 segment alongside 4 m on len-4 segment
    const geoContra = gateAiFigure({
      kind: 'geometry', caption: '직각삼각형',
      points: [{ name: 'C', x: 0, y: 0 }, { name: 'B', x: 4, y: 0 }, { name: 'A', x: 0, y: 3 }],
      items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }, { type: 'length', refs: ['A', 'C'], text: '999 m' }, { type: 'length', refs: ['C', 'B'], text: '4 m' }],
    });
    expect(geoContra.ok).toBe(false);
    if (!geoContra.ok) expect(geoContra.errors.join(' ')).toContain('길이 글자');

    // Contradiction in graph: 999 m on len-3 segment
    const graphContra = gateAiFigure({
      kind: 'graph', caption: '좌표평면 선분',
      axes: { xMin: -1, xMax: 5, yMin: -1, yMax: 5, xStep: 1, yStep: 1, equal: true },
      points: [{ name: 'A', x: 0, y: 0, mark: 'dot' }, { name: 'B', x: 3, y: 0, mark: 'dot' }],
      items: [{ type: 'segment', refs: ['A', 'B'] }, { type: 'length', refs: ['A', 'B'], text: '999 m' }],
    });
    expect(graphContra.ok).toBe(false);

    // Contradiction with m^2, km^2, mm^2
    for (const unit of ['999 m^2', '999 km^2', '999 mm^2', '999(m)']) {
      expect(gateAiFigure({
        kind: 'geometry', caption: '직각삼각형',
        points: [{ name: 'C', x: 0, y: 0 }, { name: 'B', x: 4, y: 0 }, { name: 'A', x: 0, y: 3 }],
        items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }, { type: 'length', refs: ['A', 'C'], text: unit }, { type: 'length', refs: ['C', 'B'], text: '4' }],
      }).ok, unit).toBe(false);
    }

    // Valid metric lengths matching drawn ratio pass
    expect(gateAiFigure({
      kind: 'geometry', caption: '직각삼각형',
      points: [{ name: 'C', x: 0, y: 0 }, { name: 'B', x: 4, y: 0 }, { name: 'A', x: 0, y: 3 }],
      items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }, { type: 'length', refs: ['A', 'C'], text: '3 m' }, { type: 'length', refs: ['C', 'B'], text: '4 m' }],
    }).ok).toBe(true);

    // Algebraic 5m (no space before m) stays a symbol and is not falsely rejected
    expect(gateAiFigure({
      kind: 'geometry', caption: '직각삼각형',
      points: [{ name: 'C', x: 0, y: 0 }, { name: 'B', x: 4, y: 0 }, { name: 'A', x: 0, y: 3 }],
      items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }, { type: 'length', refs: ['A', 'C'], text: '5m' }, { type: 'length', refs: ['C', 'B'], text: '4' }],
    }).ok).toBe(true);
  });

  it('P0-5 & P0-6: supplementary gate checks f(x)= labels and disjoint function domains', () => {
    // P0-5: contradictory f(x)= label on x^2 is refused
    const badFx = gateAiFigure({
      kind: 'graph', caption: '이차함수',
      axes: { xMin: -3, xMax: 3, yMin: -1, yMax: 9, xStep: 1, yStep: 2 },
      points: [], functions: [{ name: 'f', expr: 'x^2', label: 'f(x)=x+99' }],
      items: [{ type: 'curve', refs: ['f'] }],
    });
    expect(badFx.ok).toBe(false);
    if (!badFx.ok) expect(badFx.errors[0]).toContain('이름표');

    // Valid f(x)= matching expr passes; symbolic f(x)=ax^2+bx+c passes
    expect(gateAiFigure({
      kind: 'graph', caption: '이차함수',
      axes: { xMin: -3, xMax: 3, yMin: -1, yMax: 9, xStep: 1, yStep: 2 },
      points: [], functions: [{ name: 'f', expr: 'x^2', label: 'f(x)=x^2' }],
      items: [{ type: 'curve', refs: ['f'] }],
    }).ok).toBe(true);
    expect(gateAiFigure({
      kind: 'graph', caption: '이차함수',
      axes: { xMin: -3, xMax: 3, yMin: -1, yMax: 9, xStep: 1, yStep: 2 },
      points: [], functions: [{ name: 'f', expr: 'x^2', label: 'f(x)=ax^2+bx+c' }],
      items: [{ type: 'curve', refs: ['f'] }],
    }).ok).toBe(true);

    // P0-6: sqrt(x) vs y=sqrt(-x) only overlapping at x=0 is refused
    const disjoint = gateAiFigure({
      kind: 'graph', caption: '무리함수',
      axes: { xMin: -4, xMax: 4, yMin: -1, yMax: 4, xStep: 1, yStep: 1 },
      points: [], functions: [{ name: 'f', expr: 'sqrt(x)', label: 'y=sqrt(-x)' }],
      items: [{ type: 'curve', refs: ['f'] }],
    });
    expect(disjoint.ok).toBe(false);
    if (!disjoint.ok) expect(disjoint.errors[0]).toContain('정의역');

    // Valid sqrt(x) with y=sqrt(x) still passes
    expect(gateAiFigure({
      kind: 'graph', caption: '무리함수',
      axes: { xMin: -4, xMax: 4, yMin: -1, yMax: 4, xStep: 1, yStep: 1 },
      points: [], functions: [{ name: 'f', expr: 'sqrt(x)', label: 'y=sqrt(x)' }],
      items: [{ type: 'curve', refs: ['f'] }],
    }).ok).toBe(true);
  });

  it('P1-1 ~ P1-3: sin x parens, coordinate limit clamp at ±1000, and no undefined in refusal text', () => {
    // P1-1: bare \sin x in expr and function label (while sanitizeFigureLabel('y=\\sin x') stays 'y=sin x')
    expect(gateAiFigure({
      kind: 'graph', caption: '사인', axes: { xMin: -4, xMax: 4, yMin: -2, yMax: 2, xStep: 1, yStep: 1 },
      points: [], functions: [{ name: 'f', expr: '\\sin x', label: '$y=\\sin x$' }], items: [{ type: 'curve', refs: ['f'] }],
    }).ok).toBe(true);

    // P1-2: points/curves near 950–980 clamp fitted axes within ±1000 and remain idempotent
    const big = gateAiFigure({
      kind: 'graph', caption: '큰 좌표', points: [{ name: 'A', x: 980, y: 0, mark: 'dot' }],
      functions: [{ name: 'f', expr: '0.5*x' }], items: [{ type: 'curve', refs: ['f'] }],
    });
    expect(big.ok && big.spec.axes.xMax <= 1000).toBe(true);
    if (big.ok) {
      const again = gateAiFigure(clone(big.spec));
      expect(again.ok && again.spec).toEqual(big.spec);
    }
    const bigWiden = gateAiFigure({
      kind: 'graph', caption: '큰 좌표 확장',
      axes: { xMin: -100, xMax: 500, yMin: -100, yMax: 500, xStep: 100, yStep: 100 },
      points: [{ name: 'A', x: 950, y: 0, mark: 'dot' }],
      items: [{ type: 'segment', refs: ['A', 'A'] }].slice(0, 0).concat([{ type: 'vguide', refs: ['A'], text: '950' }]),
    });
    expect(bigWiden.ok && bigWiden.spec.axes.xMax <= 1000).toBe(true);
    const bigCurve = gateAiFigure({
      kind: 'graph', caption: '높은 곡선', points: [],
      functions: [{ name: 'f', expr: 'x^2 + 950' }], items: [{ type: 'curve', refs: ['f'] }],
    });
    expect(bigCurve.ok && bigCurve.spec.axes.yMax <= 1000).toBe(true);

    // P1-3: missing rule refusal never leaks "undefined"
    const missingRule = gateAiFigure({
      kind: 'geometry', caption: '삼각형',
      points: [{ name: 'A', refs: ['B'] }, { name: 'B', x: 0, y: 0 }, { name: 'C', x: 4, y: 0 }],
      items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }],
    });
    expect(missingRule.ok).toBe(false);
    if (!missingRule.ok) expect(missingRule.errors.join(' ')).not.toContain('undefined');
  });

  it('P2-2: unambiguous model format aliases (LaTeX refs, bare \\frac12/em-dash in expr, fn/point/hline.y/vline.x/on-graph)', () => {
    expect(gateAiFigure({
      kind: 'geometry', caption: '직각삼각형',
      points: TRIANGLE.points,
      items: [
        { type: 'polygon', refs: '\\triangle ABC' },
        { type: 'right-angle', refs: '\\angle ACB' },
        { type: 'length', refs: '\\overline{AC}', text: '3' },
        { type: 'length', refs: '\\overline{CB}', text: '4' },
      ],
    }).ok).toBe(true);

    expect(gateAiFigure({
      kind: 'graph', caption: '직선과 포물선',
      axes: { xMin: -3, xMax: 5, yMin: -3, yMax: 5, xStep: 1, yStep: 1 },
      points: [{ name: 'A', rule: 'on-graph', function: 'f', x: 2, mark: 'dot' }],
      functions: [{ name: 'f', expr: '\\frac12 x + 1', label: 'y=1/2 x+1' }, { name: 'g', expr: 'x^2 — 1' }],
      items: [
        { type: 'curve', fn: 'f' },
        { type: 'curve', fn: 'g' },
        { type: 'vguide', point: 'A', text: '2', style: 'dashed' },
        { type: 'hline', y: 2, style: 'dashed', text: 'y=2' },
        { type: 'vline', x: 3, style: 'dashed', text: 'x=3' },
      ],
    }).ok).toBe(true);
  });
});
