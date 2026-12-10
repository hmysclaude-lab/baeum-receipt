/**
 * 배움잇다 addition to the figure editor ported from ATIMATH: change the numbers a figure is built from (point
 * positions, graph formulas) together with the labels that state them, in one checked step.
 *
 * A figure is held to its numbers by the gate (a length label must match the drawn ratio, an angle label the
 * drawn angle, a coordinate label the point). Changing a length therefore means moving a point and rewriting
 * its label at once; one at a time, the step in between would never pass. Nothing here weakens the gate: the
 * whole change is checked as one figure, and refused with the gate's own reasons.
 */
import { gateFigure } from './gate.ts';
import { editableFigureLabels, type FigureEditResult } from './edit.ts';
import { parseFigureSpec, type FigurePointRule, type FigureSpec } from './spec.ts';

/** What each rule's numbers mean, for the form. */
export const POINT_RULE_VALUE_NAMES: Partial<Record<FigurePointRule, string[]>> = {
  xy: ['x', 'y'],
  polar: ['거리', '각도(°)'],
  along: ['비율'],
  divide: ['m', 'n'],
  rotate: ['각도(°)'],
  translate: ['가로 이동', '세로 이동'],
  'on-graph': ['x'],
};

export const POINT_RULE_NAMES: Record<FigurePointRule, string> = {
  xy: '좌표',
  polar: '거리·각도',
  along: '선분 위',
  midpoint: '중점',
  divide: '내분점',
  foot: '수선의 발',
  intersect: '교점',
  circumcenter: '외심',
  incenter: '내심',
  centroid: '무게중심',
  orthocenter: '수심',
  rotate: '회전',
  reflect: '대칭',
  translate: '평행이동',
  'line-circle': '직선과 원의 교점',
  'circle-circle': '두 원의 교점',
  'on-graph': '그래프 위',
};

export interface FigureValueFields {
  points: Array<{ name: string; rule: FigurePointRule; values: number[]; names: string[] }>;
  functions: Array<{ name: string; expr: string; min: number; max: number }>;
  labels: Array<{ id: string; text: string; name: string }>;
}

/** The numbers and labels of a figure, as the form shows them. Points with no numbers (midpoint, …) are left out. */
export function figureValueFields(spec: FigureSpec): FigureValueFields {
  return {
    points: spec.points
      .filter((p) => p.values.length > 0)
      .map((p) => ({
        name: p.name,
        rule: p.rule,
        values: [...p.values],
        names: p.values.map((_, i) => POINT_RULE_VALUE_NAMES[p.rule]?.[i] ?? `값 ${i + 1}`),
      })),
    functions: spec.functions.map((f) => ({ name: f.name, expr: f.expr, min: f.min, max: f.max })),
    labels: editableFigureLabels(spec),
  };
}

export interface FigureValueChanges {
  points?: Record<string, number[]>;
  functions?: Record<string, { expr?: string; min?: number; max?: number }>;
  labels?: Record<string, string>;
}

const MAX_EXPR = 200;
const MAX_LABEL = 40;

/** Applies all changes and checks the result as one figure. Unknown names and malformed numbers are refused. */
export function setFigureValues(source: unknown, changes: FigureValueChanges): FigureEditResult {
  let spec: FigureSpec;
  try {
    const original = gateFigure(source);
    if (!original.ok) return original;
    spec = JSON.parse(JSON.stringify(parseFigureSpec(source))) as FigureSpec;
  } catch {
    return { ok: false, errors: ['그림을 읽지 못했습니다.'] };
  }
  const errors: string[] = [];
  for (const [name, values] of Object.entries(changes.points ?? {})) {
    const point = spec.points.find((p) => p.name === name);
    if (!point) { errors.push(`점 ${name}을(를) 찾지 못했습니다.`); continue; }
    if (!Array.isArray(values) || values.length !== point.values.length || !values.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      errors.push(`점 ${name}의 수 ${point.values.length}개를 모두 숫자로 적어 주세요.`);
      continue;
    }
    point.values = values.map((v) => Math.round(v * 1e6) / 1e6);
  }
  for (const [name, change] of Object.entries(changes.functions ?? {})) {
    const fn = spec.functions.find((f) => f.name === name);
    if (!fn) { errors.push(`함수 ${name}을(를) 찾지 못했습니다.`); continue; }
    if (change.expr !== undefined) {
      const expr = String(change.expr).trim();
      if (!expr || expr.length > MAX_EXPR) { errors.push(`함수 ${name}의 식을 확인해 주세요.`); continue; }
      fn.expr = expr;
    }
    for (const key of ['min', 'max'] as const) {
      const value = change[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value)) { errors.push(`함수 ${name}의 범위를 숫자로 적어 주세요.`); continue; }
      fn[key] = value;
    }
  }
  const editable = new Map(editableFigureLabels(spec).map((l) => [l.id, l] as const));
  for (const [id, raw] of Object.entries(changes.labels ?? {})) {
    if (!editable.has(id)) { errors.push('이 라벨의 글자는 바꿀 수 없습니다.'); continue; }
    const text = String(raw).trim().slice(0, MAX_LABEL);
    const [kind, ref] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
    if (kind === 'point') {
      const p = spec.points.find((x) => x.name === ref);
      if (p) p.label = text;
    } else if (kind === 'curve') {
      const f = spec.functions.find((x) => x.name === ref);
      if (f) f.label = text;
    } else {
      const item = spec.items[Number(ref)];
      if (item && 'text' in item) (item as { text: string }).text = text;
    }
  }
  if (errors.length) return { ok: false, errors };
  const gated = gateFigure(spec);
  if (!gated.ok) return gated;
  const labelMap = Object.fromEntries(gated.scene.labels.map((l) => [l.id, l.id] as const));
  return { ok: true, spec: gated.spec, scene: gated.scene, labelMap, warnings: [] };
}
