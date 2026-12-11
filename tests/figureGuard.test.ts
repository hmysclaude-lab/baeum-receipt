/**
 * The answer guard for figures (src/lib/figure/variantFigureGuard.ts): a figure that writes the answer is taken
 * away; a figure that only writes what the problem itself gives is kept.
 *
 * The first block holds the two ways correct figures were being taken away. Every test in it fails on the guard
 * as it was before 2026-12-11 (checked by running this file against `git show HEAD:…/variantFigureGuard.ts`).
 * The second block is what must still be caught; it passes on both.
 */
import { describe, expect, it } from 'vitest';
import { gateFigure } from '../src/lib/figure/gate.ts';
import { FIGURE_EXEMPLARS } from '../src/lib/figure/promptRules.ts';
import type { FigureItem, FigureSpec } from '../src/lib/figure/spec.ts';
import { assertStudentSafeSnapshot, figureRevealsAnswer } from '../src/lib/figure/variantFigureGuard.ts';
import type { ExamBox, ReceiptSnapshot } from '../src/types/domain.ts';

const GEOMETRY_AXES = { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false };
const figure = (over: Partial<FigureSpec>): FigureSpec => ({ schemaVersion: 'ati-figure/1', kind: 'geometry', caption: '그림', axes: GEOMETRY_AXES, points: [], functions: [], items: [], checks: [], ...over });
const fn = (label: string, expr = 'x') => ({ name: 'f', expr, min: 0, max: 0, style: 'solid' as const, label });
const item = (type: FigureItem['type'], refs: string[], text: string, values: number[] = []): FigureItem => ({ type, refs, values, text, style: 'solid' });
const point = (label: string) => ({ name: 'A', rule: 'xy' as const, refs: [], values: [0, 0], mark: 'none' as const, label });
const short = (prompt: string, answer: string, box?: ExamBox) => ({ prompt, choices: [], answer: { canonical: answer }, ...(box ? { box } : {}) });
const conditions = (...items: string[]): ExamBox => ({ kind: 'conditions', items });

/** An isosceles triangle with its two equal sides labelled 4 and the angle between them 60°: passes the gate. */
const ISOSCELES = figure({
  caption: '두 변 AB, AC의 길이가 4이고 각 A가 60°인 삼각형 ABC',
  points: [{ name: 'B', rule: 'xy', refs: [], values: [0, 0], mark: 'none', label: 'B' }, { name: 'C', rule: 'xy', refs: [], values: [4, 0], mark: 'none', label: 'C' }, { name: 'A', rule: 'circle-circle', refs: ['B', 'C'], values: [4, 4, 1], mark: 'none', label: 'A' }],
  items: [item('polygon', ['A', 'B', 'C'], ''), item('length', ['A', 'B'], '4'), item('length', ['A', 'C'], '4'), item('angle', ['B', 'A', 'C'], '60°'), item('length', ['B', 'C'], 'x')],
});

describe('figures the guard used to take away for nothing', () => {
  it('the test figures are real ones: they pass the gate', () => {
    expect(gateFigure(FIGURE_EXEMPLARS.parabola).ok).toBe(true);
    expect(gateFigure(ISOSCELES).ok).toBe(true);
  });

  it('an exponent in a function label, when the problem gives the same function (answer 2 for y=x^2-4x+3)', () => {
    const q = short('이차함수 $y=x^2-4x+3$의 그래프가 점 C(4, 3)을 지난다. 이 그래프의 꼭짓점의 $x$좌표를 구하시오.', '2');
    expect(FIGURE_EXEMPLARS.parabola.functions[0].label).toBe('y=x^2-4x+3');
    expect(figureRevealsAnswer(FIGURE_EXEMPLARS.parabola, q)).toBeNull();
  });

  it('the exponent written with braces, on the label or in the problem', () => {
    expect(figureRevealsAnswer(figure({ kind: 'graph', functions: [fn('y=x^{2}', 'x^2')] }), short('함수 $y=x^{2}$의 그래프 위의 점 A의 $y$좌표가 4일 때 양수인 $x$좌표는?', '2'))).toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', functions: [fn('y=x^3-3x', 'x^3-3*x')] }), short('함수 $y=x^{3}-3x$의 극댓값과 극솟값의 차를 $a$라 할 때 $a-1$의 값은?', '3'))).toBeNull();
  });

  it('the degree given in words: 이차함수, with the formula only on the figure', () => {
    const q = short('그림은 이차함수 $y=f(x)$의 그래프이다. 꼭짓점의 $x$좌표를 구하시오.', '2');
    expect(figureRevealsAnswer(figure({ kind: 'graph', functions: [fn('y=x^2-4x+3', 'x^2-4*x+3')] }), q)).toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', caption: '포물선 y=x^2-4x+3', functions: [fn('', 'x^2-4*x+3')] }), short('그림의 포물선에서 꼭짓점의 $x$좌표를 구하시오.', '2'))).toBeNull();
    // 제곱 as a word gives the square too (x의 n제곱, where the power is the unknown, does not: see the second block).
    expect(figureRevealsAnswer(figure({ kind: 'graph', functions: [fn('y=x^2', 'x^2')] }), short('$y$가 $x$의 제곱에 정비례하는 그래프가 그림과 같다. 비례상수가 1일 때 $y=4$인 양수 $x$의 값은?', '2'))).toBeNull();
  });

  it('a formula in the caption (the alternative text), not only on a label', () => {
    const q = short('이차함수 $y=x^2-4x+3$의 그래프의 축의 방정식이 $x=k$일 때 $k$의 값은?', '2');
    expect(figureRevealsAnswer(figure({ kind: 'graph', caption: '이차함수 y=x^2-4x+3의 그래프', functions: [fn('', 'x^2-4*x+3')] }), q)).toBeNull();
  });

  it('a subscript is a name, not a value: x_1 on the axis when the answer is 1', () => {
    const guides = figure({ kind: 'graph', items: [item('vguide', ['A'], 'x_1'), item('vguide', ['B'], 'x_2')] });
    expect(figureRevealsAnswer(guides, short('두 점 A, B의 $x$좌표를 각각 $x_1$, $x_2$라 할 때 $x_2-x_1$의 값을 구하시오.', '1'))).toBeNull();
    expect(figureRevealsAnswer(figure({ points: [point('A_1')] }), short('점 A에서 출발하여 한 칸씩 움직인 횟수를 구하시오.', '1'))).toBeNull();
  });

  it('the exponent of a unit is not a value: cm^2 in the caption when the answer is 2', () => {
    const q = short('넓이가 $12\\,\\mathrm{cm}^2$이고 밑변의 길이가 12 cm인 삼각형의 높이는?', '2');
    expect(figureRevealsAnswer(figure({ caption: '넓이가 12 cm^2인 삼각형 ABC', items: [item('length', ['B', 'C'], '12 cm'), item('length', ['A', 'H'], 'x')] }), q)).toBeNull();
  });

  it('a number the (가)(나) box gives: the two sides labelled 4 when the answer is 4 too', () => {
    const q = short('다음 조건을 만족시키는 삼각형 ABC에서 변 BC의 길이는?', '4', conditions('$\\overline{AB}=\\overline{AC}=4$', '$\\angle A=60^\\circ$'));
    expect(figureRevealsAnswer(ISOSCELES, q)).toBeNull();
    // The same question without its box is what the guard saw before: the 4 looked like the answer written out.
    expect(figureRevealsAnswer(ISOSCELES, { prompt: q.prompt, choices: [], answer: q.answer })).toContain('4');
  });

  it('an expression the <보기> gives, for a multiple-choice item', () => {
    const q = { prompt: '옳은 것만을 <보기>에서 있는 대로 고른 것은?', choices: [{ id: '1', text: 'ㄱ' }, { id: '2', text: '$2\\sqrt{3}$' }], answer: { choiceId: '2', canonical: '2' }, box: { kind: 'statements' as const, items: ['$\\overline{AB}=2\\sqrt{3}$이다.', '$\\angle A=30^\\circ$이다.'] } };
    expect(figureRevealsAnswer(figure({ items: [item('length', ['A', 'B'], '2√3')] }), q)).toBeNull();
  });

  it('the receipt check reads the box too (assertStudentSafeSnapshot)', () => {
    const snapshot = { problemText: '', prereqs: [], questions: [], strategies: [], reconstructedItem: { prompt: '다음 조건을 만족시키는 삼각형 ABC에서 변 BC의 길이는?', box: conditions('$\\overline{AB}=\\overline{AC}=4$', '$\\angle A=60^\\circ$'), figure: ISOSCELES, choices: [] } } as unknown as ReceiptSnapshot;
    expect(assertStudentSafeSnapshot(snapshot, ['4'])).toBeNull();
  });
});

describe('figures that do write the answer are still taken away', () => {
  const leak = (fig: FigureSpec, q: Parameters<typeof figureRevealsAnswer>[1], shown: string) => expect(figureRevealsAnswer(fig, q)).toContain(shown);

  it('a number on the line: a coordinate, a length with its unit, a level line, a guide text', () => {
    leak(figure({ kind: 'graph', points: [point('A(4, 0)')] }), short('직선이 $x$축과 만나는 점 A의 $x$좌표를 구하시오.', '4'), '4');
    leak(figure({ items: [item('length', ['A', 'B'], '13 cm')] }), short('두 변의 길이가 5 cm, 12 cm인 직각삼각형의 빗변의 길이를 구하시오.', '13 cm'), '13');
    leak(figure({ kind: 'graph', items: [item('hline', [], '', [7])] }), short('함수의 최댓값을 구하시오.', '7'), '7');
    leak(figure({ kind: 'graph', items: [item('vguide', ['A'], '-3')] }), short('점 A의 $x$좌표를 구하시오.', '$x=-3$'), '-3');
    leak(figure({ kind: 'graph', points: [point('P(1/2, 3)')] }), short('점 P의 $x$좌표를 구하시오.', '$\\frac{1}{2}$'), '1');
  });

  it('an exponent the problem does not give: the n of y=x^n drawn as y=x^3', () => {
    leak(figure({ kind: 'graph', functions: [fn('y=x^3', 'x^3')] }), short('함수 $y=x^n$의 그래프가 그림과 같을 때 자연수 $n$의 값은?', '3'), '3');
    leak(figure({ kind: 'graph', functions: [fn('y=2^10', '1024')] }), short('$2^n=1024$일 때 $n$의 값은?', '10'), '10');
    leak(figure({ kind: 'graph', functions: [fn('y=x^{2}', 'x^2')] }), short('그림과 같은 곡선 $y=x^n$에서 $n$의 값을 구하시오.', '2'), '2');
  });

  it('an exponent is not excused by the word 제곱 when the power is the unknown (x의 n제곱)', () => {
    const squared = figure({ kind: 'graph', functions: [fn('y=x^2', 'x^2')] });
    leak(squared, short('함수 $y$가 $x$의 $n$제곱이고 그 그래프가 그림과 같을 때 자연수 $n$의 값은?', '2'), '2');
    leak(squared, short('$x$의 세제곱과 그림의 곡선 $y=x^n$이 만나는 점에서 $n$의 값은?', '2'), '2'); // 세제곱 gives 3, not 2
  });

  it('an exponent is not excused by a unit exponent or by a subscript in the problem', () => {
    leak(figure({ kind: 'graph', functions: [fn('y=x^2', 'x^2')] }), short('넓이가 $12\\,\\mathrm{cm}^2$인 도형을 그리는 곡선 $y=x^n$에서 $n$의 값은?', '2'), '2');
    leak(figure({ kind: 'graph', functions: [fn('y=x^2', 'x^2')] }), short('두 근 $x_1$, $x_2$를 갖는 곡선 $y=x^n$에서 $n$의 값은?', '2'), '2');
  });

  it('a number on the line is not excused by an exponent in the problem (cm^2 does not hide a height of 2)', () => {
    leak(figure({ caption: '높이는 2이다' }), short('넓이가 $10\\text{ cm}^2$일 때 높이를 구하시오.', '2'), '2');
    leak(figure({ kind: 'graph', points: [point('A(2, 0)')] }), short('이차함수 $y=x^2-4x+4$의 그래프가 $x$축과 만나는 점의 $x$좌표는?', '2'), '2');
  });

  it('a number that is not in the box: the box gives 4, the figure writes the answer 7', () => {
    leak(figure({ items: [item('length', ['A', 'B'], '4'), item('length', ['B', 'C'], '7')] }), short('조건을 만족시키는 삼각형에서 변 BC의 길이는?', '7', conditions('$\\overline{AB}=4$', '$\\angle B=90^\\circ$')), '7');
  });

  it('an expression, and the text of the right choice (never the choice number alone)', () => {
    leak(figure({ kind: 'graph', functions: [fn('y=2x+1', '2*x+1')] }), short('그림의 직선을 그래프로 하는 일차함수의 식을 구하시오.', '$y=2x+1$'), '2x+1');
    const mc = { prompt: '옳은 것을 고르시오.', choices: [{ id: '1', text: '10' }, { id: '2', text: '11' }, { id: '3', text: '15' }, { id: '4', text: '12' }], answer: { choiceId: '4', canonical: '4' } };
    leak(figure({ items: [item('length', ['A', 'B'], '12')] }), mc, '12');
    expect(figureRevealsAnswer(figure({ kind: 'graph', points: [point('A(4, 0)')] }), mc)).toBeNull();
  });

  it('keeps its call shape (no box) and never throws: a figure it cannot read counts as a leak', () => {
    expect(figureRevealsAnswer(ISOSCELES, { prompt: '삼각형 ABC에서 $\\overline{AB}=\\overline{AC}=4$, $\\angle A=60^\\circ$일 때 $\\overline{BC}$의 길이는?', choices: [], answer: { canonical: '4' } })).toBeNull();
    expect(figureRevealsAnswer(ISOSCELES, { prompt: '변 BC의 길이는?', choices: [], answer: { canonical: '4' }, box: null })).toContain('4');
    expect(figureRevealsAnswer(ISOSCELES, { prompt: '변 BC의 길이는?', choices: [], answer: { canonical: '4' }, box: { kind: 'conditions', items: [null, 4] as unknown as string[] } })).toContain('4');
    expect(typeof figureRevealsAnswer(null as unknown as FigureSpec, short('x', '1'))).toBe('string');
  });

  it('the receipt check still stops a figure with the answer on it', () => {
    const snapshot = { problemText: '', prereqs: [], questions: [], strategies: [], reconstructedItem: { prompt: '조건을 만족시키는 삼각형에서 변 BC의 길이는?', box: conditions('$\\overline{AB}=4$'), figure: figure({ items: [item('length', ['B', 'C'], '7')] }), choices: [] } } as unknown as ReceiptSnapshot;
    expect(assertStudentSafeSnapshot(snapshot, ['7'])).toContain('7');
  });
});

describe('figureRevealsAnswer audit fixes (P1-10~17, P2-4)', () => {
  it('catches pi, negative fractions, radical fractions, unicode powers, 거듭제곱, boundary leaks, and split coord guides', () => {
    expect(figureRevealsAnswer(figure({ items: [item('length', ['A', 'B'], '4π')] }), short('호의 길이는?', '$4\\pi$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ caption: '색칠한 부분의 넓이는 9π cm^2' }), short('색칠한 부분의 넓이를 구하시오.', '$9\\pi\\,\\mathrm{cm}^2$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ items: [item('angle', ['A', 'O', 'B'], 'π/3')] }), short('중심각의 크기는?', '$\\frac{\\pi}{3}$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', items: [item('vguide', ['A'], '-3/2')] }), short('x좌표는?', '$-\\frac{3}{2}$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', items: [item('vguide', ['A'], '-1.5')] }), short('x좌표는?', '$-\\frac{3}{2}$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', points: [point('P(-5/2, 0)')] }), short('점 P의 x좌표는?', '$x = -\\frac{5}{2}$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', items: [item('vguide', ['A'], '−1/2')] }), short('점 A의 x좌표는?', '$-\\frac{1}{2}$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ items: [item('length', ['A', 'H'], '√3/2')] }), short('높이는?', '$\\frac{\\sqrt{3}}{2}$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ items: [item('length', ['A', 'B'], '3√2/2')] }), short('선분 AB의 길이는?', '$\\frac{3\\sqrt{2}}{2}$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', functions: [fn('y=x³', 'x^3')] }), short('곡선 $y=x^n$에서 $n$은?', '3'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', functions: [fn('y=3^2', '9')] }), short('거듭제곱 $3^n=9$에서 $n$은?', '2'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', items: [item('vguide', ['A'], '-4')] }), short('이차함수 $y=x^2-4x+3$에서 점 A의 $x$좌표는?', '-4'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ items: [item('length', ['C', 'D'], '√2')] }), short('선분 AB가 $3\\sqrt{2}$일 때 CD는?', '$\\sqrt{2}$'))).not.toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', functions: [fn('y=2x+1', '2*x+1')] }), short('직선 $y=2x+10$에 평행한 직선은?', '$y=2x+1$'))).not.toBeNull();
    // P2-4: split vguide/hguide on same point reveals coordinate pair answer (2, 5)
    expect(figureRevealsAnswer(figure({ kind: 'graph', items: [item('vguide', ['P'], '2'), item('hguide', ['P'], '5')] }), short('꼭짓점 P의 좌표를 구하시오.', '$(2, 5)$'))).not.toBeNull();
  });

  it('does not false-positive on m/s^2, unicode x², spaced vs compact minus, √20, 3√2, or split guides on different points', () => {
    expect(figureRevealsAnswer(figure({ caption: '중력가속도 9.8 m/s^2' }), short('시간 $t$는?', '2'))).toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', functions: [fn('y=x^2', 'x^2')] }), short('함수 $y=x²$에서 $y=4$인 양수 $x$는?', '2'))).toBeNull();
    expect(figureRevealsAnswer(figure({ kind: 'graph', functions: [fn('y=x^2-4x+3', 'x^2-4*x+3')] }), short('이차함수 $y = x^2 - 4x + 3$에서 $k$는?', '-4'))).toBeNull();
    expect(figureRevealsAnswer(figure({ items: [item('length', ['A', 'B'], '√20')] }), short('변 CD의 길이는?', '$\\sqrt{2}$'))).toBeNull();
    expect(figureRevealsAnswer(figure({ items: [item('length', ['A', 'B'], '3√2')] }), short('변 CD의 길이는?', '$\\sqrt{2}$'))).toBeNull();
    // Split guides on DIFFERENT points do not reveal (2, 5)
    expect(figureRevealsAnswer(figure({ kind: 'graph', items: [item('vguide', ['A'], '2'), item('hguide', ['B'], '5')] }), short('꼭짓점 P의 좌표를 구하시오.', '$(2, 5)$'))).toBeNull();
  });
});
