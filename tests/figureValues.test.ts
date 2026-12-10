import { describe, expect, it } from 'vitest';
import { gateFigure } from '../src/lib/figure/gate.ts';
import { figureValueFields, setFigureValues } from '../src/lib/figure/values.ts';
import { PROMPT_FIGURE_EXEMPLAR } from '../worker/ai/prompts.ts';

const triangle = {
  schemaVersion: 'ati-figure/1',
  kind: 'geometry',
  caption: '직각삼각형 ABC',
  axes: { xMin: 0, xMax: 10, yMin: 0, yMax: 10, xStep: 0, yStep: 0, xName: 'x', yName: 'y', equal: true, grid: false },
  points: [
    { name: 'A', rule: 'xy', refs: [], values: [0, 0], mark: 'none', label: 'A' },
    { name: 'B', rule: 'xy', refs: [], values: [4, 0], mark: 'none', label: 'B' },
    { name: 'C', rule: 'xy', refs: [], values: [0, 3], mark: 'none', label: 'C' },
  ],
  functions: [],
  items: [
    { type: 'polygon', refs: ['A', 'B', 'C'], values: [], text: '', style: 'solid' },
    { type: 'length', refs: ['A', 'B'], values: [], text: '4', style: 'solid' },
    { type: 'length', refs: ['A', 'C'], values: [], text: '3', style: 'solid' },
    { type: 'right-angle', refs: ['B', 'A', 'C'], values: [], text: '', style: 'solid' },
  ],
  checks: [],
};

describe('figure editor: change the numbers and the labels that state them, as one checked step', () => {
  it('the test figures pass the gate as they are', () => {
    expect(gateFigure(triangle).ok).toBe(true);
    expect(gateFigure(PROMPT_FIGURE_EXEMPLAR).ok).toBe(true);
  });

  it('lists the numbers a figure is drawn from and its editable labels', () => {
    const gated = gateFigure(triangle);
    if (!gated.ok) throw new Error('gate');
    const fields = figureValueFields(gated.spec);
    expect(fields.points.map((p) => [p.name, p.values, p.names])).toEqual([
      ['A', [0, 0], ['x', 'y']],
      ['B', [4, 0], ['x', 'y']],
      ['C', [0, 3], ['x', 'y']],
    ]);
    expect(fields.labels.map((l) => l.text)).toEqual(expect.arrayContaining(['4', '3']));
  });

  it('accepts a new length when the point and its label change together, and refuses half a change', () => {
    const gated = gateFigure(triangle);
    if (!gated.ok) throw new Error('gate');
    const lengthId = figureValueFields(gated.spec).labels.find((l) => l.text === '4')!.id;
    const both = setFigureValues(triangle, { points: { B: [8, 0] }, labels: { [lengthId]: '8' } });
    expect(both.ok).toBe(true);
    if (both.ok) expect(both.spec.points.find((p) => p.name === 'B')!.values).toEqual([8, 0]);
    // Moving the point alone leaves the label saying 4: the gate says why, nothing is applied.
    const half = setFigureValues(triangle, { points: { B: [8, 0] } });
    expect(half.ok).toBe(false);
    if (!half.ok) expect(half.errors.join(' ')).toMatch(/길이/);
  });

  it('redraws a graph for a new formula when its points follow', () => {
    const ok = setFigureValues(PROMPT_FIGURE_EXEMPLAR, {
      functions: { f: { expr: '-1*x + 5' } },
      points: { A: [5, 0], B: [0, 5] },
      labels: { 'curve:f': 'y = -x + 5' },
    });
    expect(ok.ok).toBe(true);
    const stale = setFigureValues(PROMPT_FIGURE_EXEMPLAR, { functions: { f: { expr: '-1*x + 5' } } });
    expect(stale.ok).toBe(false); // A and B are no longer on the graph
  });

  it('refuses malformed input before checking anything', () => {
    expect(setFigureValues(triangle, { points: { B: [Number.NaN, 0] } })).toMatchObject({ ok: false });
    expect(setFigureValues(triangle, { points: { B: [1] } })).toMatchObject({ ok: false });
    expect(setFigureValues(triangle, { points: { Z: [1, 1] } })).toMatchObject({ ok: false });
    expect(setFigureValues(triangle, { labels: { 'nope:1': 'x' } })).toMatchObject({ ok: false });
    expect(setFigureValues({ schemaVersion: 'ati-figure/1' }, {})).toMatchObject({ ok: false });
  });
});
