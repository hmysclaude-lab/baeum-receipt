/**
 * The figure gate: a figure is used only when everything it says is true of what it draws (the skills' rule "게이트를 통과하지
 * 못한 그림은 산출물이 아니다"). Checks, in order:
 *   shape (parseFigureSpec) → normalisation (graph axes include the origin, sane tick steps, equal units when circles or
 *   angle marks need them) → construction (solveFigure) → item references → the spec's own checks → automatic claims:
 *   a degree label equals its angle, a right-angle mark is 90°, equal tick counts mean equal lengths, equal arrow counts mean
 *   parallel, the same arc count or the same symbol on two angles means equal angles, numeric length labels share one scale,
 *   axis-guide numbers equal the point's coordinate, "P(1, 2)", "y=…", "x=…" match the point, curve or line, every graph point
 *   is inside the axes, and no label carries digits the gate cannot read → layout (labels may not sit on each other).
 * Never throws: anything unexpected is a refusal.
 * Deterministic and data-only: the Edge route gates the model's proposal, the browser gates it again before preview and save.
 */
import { add, angleAt, cross, dist, dot, solveFigure, sub, type SolvedFigure, type Vec } from './solve.ts';
import { layoutFigure, type FigureScene } from './layout.ts';
import { parseFigureSpec, type FigureCheck, type FigureSpec } from './spec.ts';
import { equationClaim, pointLabelClaim, readClaim, type Claim } from './text.ts';

export type FigureGateResult = { ok: true; spec: FigureSpec; scene: FigureScene; warnings: string[] } | { ok: false; errors: string[] };

const unit = (v: Vec) => { const k = Math.hypot(v.x, v.y) || 1; return { x: v.x / k, y: v.y / k }; };

/** Deterministic repairs that do not change what the figure claims. */
function normalise(spec: FigureSpec): FigureSpec {
  if (spec.kind === 'geometry') return { ...spec, axes: { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false } };
  const a = { ...spec.axes };
  if (!(a.xMin < a.xMax) || !(a.yMin < a.yMax)) throw new Error('좌표축 범위는 최솟값 < 최댓값이어야 합니다.');
  if (a.xStep < 0 || a.yStep < 0) throw new Error('눈금 간격은 0 이상이어야 합니다.');
  // The origin is always on screen (O and both axes are drawn).
  const xm = (a.xMax - a.xMin) * 0.06, ym = (a.yMax - a.yMin) * 0.06;
  if (a.xMin > 0) a.xMin = -Math.max(xm, a.xStep || xm);
  if (a.xMax < 0) a.xMax = Math.max(xm, a.xStep || xm);
  if (a.yMin > 0) a.yMin = -Math.max(ym, a.yStep || ym);
  if (a.yMax < 0) a.yMax = Math.max(ym, a.yStep || ym);
  for (const [key, min, max] of [['xStep', a.xMin, a.xMax], ['yStep', a.yMin, a.yMax]] as const)
    if (a[key] > 0) while ((max - min) / a[key] > 20) a[key] *= 2;
  if (!a.xName) a.xName = 'x';
  if (!a.yName) a.yName = 'y';
  const needsEqual = spec.items.some(item => ['circle', 'arc', 'angle', 'right-angle', 'ticks'].includes(item.type))
    || spec.checks.some(check => ['angle', 'perp', 'oncircle', 'equal', 'len'].includes(check.type));
  if (needsEqual) a.equal = true;
  const ratio = (a.yMax - a.yMin) / (a.xMax - a.xMin);
  if (a.equal && (ratio > 3 || ratio < 1 / 4)) throw new Error('같은 단위로 그리기에는 가로·세로 범위 차이가 너무 큽니다. 축 범위를 조정하세요.');
  return { ...spec, axes: a };
}

/** Equivalent spellings of a check, rewritten to the one form the gate reads. Nothing is weakened: the same claim is checked. */
function readableCheck(check: FigureCheck, functions: ReadonlyMap<string, unknown>): FigureCheck {
  const r = check.refs;
  if ((check.type === 'ongraph' || check.type === 'tangent') && !functions.has(r[0] ?? '')) {
    const fn = r.find(name => functions.has(name));
    if (fn) return { ...check, refs: [fn, ...r.filter(name => name !== fn)] };
  }
  if ((check.type === 'perp' || check.type === 'parallel') && r.length === 3) return { ...check, refs: [r[1], r[0], r[1], r[2]] };
  if (check.type === 'ratio' && r.length === 4 && r[1] === r[2]) return { ...check, refs: [r[0], r[1], r[3]] };
  if (check.type === 'equal' && r.length === 3) return { ...check, refs: [r[1], r[0], r[1], r[2]] };
  return check;
}

export function gateFigure(raw: unknown): FigureGateResult {
  try { return gate(raw); }
  catch { return { ok: false, errors: ['그림을 검사하지 못했습니다.'] }; }
}

/** Equal-length, parallel and angle marks: how many strokes are drawn (values [] = 1). Anything else is refused, not clamped. */
function markCount(values: number[]): number | null {
  if (!values.length) return 1;
  return values.length === 1 && [1, 2, 3].includes(values[0]) ? values[0] : null;
}
const near = (a: number, b: number, rel = 1e-6) => Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b));

function gate(raw: unknown): FigureGateResult {
  const errors: string[] = [], warnings: string[] = [];
  let spec: FigureSpec, solved: SolvedFigure;
  try { spec = normalise(parseFigureSpec(raw)); solved = solveFigure(spec); }
  catch (cause) { return { ok: false, errors: [cause instanceof Error ? cause.message : '그림을 읽지 못했습니다.'] }; }
  const { points, functions } = solved;
  const graph = spec.kind === 'graph';
  const all = [...points.values()];
  const size = all.length ? Math.max(1, ...all.map(p => Math.hypot(p.x - all[0].x, p.y - all[0].y))) : 1;
  const tol = 1e-3 * size;
  const P = (name: string) => points.get(name);
  const known = (name: string, label: string) => { if (!points.has(name)) errors.push(`${label}에 없는 점 ${name}이 있습니다.`); return points.has(name); };
  const knownFn = (name: string, label: string) => { if (!functions.has(name)) errors.push(`${label}에 없는 함수 ${name}이 있습니다.`); return functions.has(name); };
  const want = (refs: string[], counts: number[], label: string) => { if (!counts.includes(refs.length)) { errors.push(`${label}의 점 개수를 확인하세요.`); return false; } return true; };
  const unreadable = (label: string, text: string, how: string) => errors.push(`${label}: 글자 「${text}」의 수를 읽을 수 없습니다(${how}).`);
  /** A line's own equation label in a graph: y=… must hold at both defining points, x=… needs a vertical line at that x. */
  const lineLabel = (label: string, text: string, a: Vec, b: Vec) => {
    const eq = equationClaim(text);
    if (!graph) { if (eq.kind !== 'none' || ['number', 'unreadable'].includes(readClaim(text).kind)) errors.push(`${label}: 기하 그림의 직선 이름에는 식이나 수를 쓰지 않습니다(l, m 꼴).`); return; }
    if (eq.kind === 'unreadable') unreadable(label, text, 'y=2x+1, x=3 꼴');
    else if (eq.kind === 'y' && (!near(eq.f(a.x), a.y, 1e-4) || !near(eq.f(b.x), b.y, 1e-4))) errors.push(`${label}: 이름표 「${text}」가 그린 직선과 다릅니다.`);
    else if (eq.kind === 'x' && (!near(a.x, eq.value, 1e-4) || !near(b.x, eq.value, 1e-4))) errors.push(`${label}: 이름표 「${text}」가 그린 직선과 다릅니다.`);
    else if (eq.kind === 'none' && ['number', 'unreadable'].includes(readClaim(text).kind)) errors.push(`${label}: 직선 이름에 수만 쓰지 않습니다.`);
  };
  const angleGroups = new Map<string, { label: string; value: number }[]>();
  const addAngle = (key: string, label: string, value: number) => angleGroups.set(key, [...(angleGroups.get(key) ?? []), { label, value }]);
  const markGroups = { ticks: new Map<number, [Vec, Vec][]>(), parallel: new Map<number, [Vec, Vec][]>() };
  const scales: { text: string; k: number }[] = [];

  /* items: references, shape and every number they write */
  for (const [i, item] of spec.items.entries()) {
    const label = `그림 요소 ${i + 1}(${item.type})`, r = item.refs;
    const pts = () => r.every(name => known(name, label));
    switch (item.type) {
      case 'polygon':
        if (r.length < 3) { errors.push(`${label}: 다각형은 점이 3개 이상이어야 합니다.`); break; }
        if (pts()) {
          const v = r.map(name => P(name)!);
          let area = 0;
          for (let k = 0; k < v.length; k++) area += cross(v[k], v[(k + 1) % v.length]);
          if (Math.abs(area) / 2 < 1e-4 * size * size) errors.push(`${label}: 넓이가 없는(한 직선 위의) 다각형입니다.`);
        }
        break;
      case 'segment': case 'line': case 'ray': case 'ticks': case 'length': case 'parallel': {
        if (!want(r, [2], label) || !pts()) break;
        const a = P(r[0])!, b = P(r[1])!;
        if (dist(a, b) < tol) { errors.push(`${label}: 두 점이 같은 자리입니다.`); break; }
        if (item.type === 'ticks' || item.type === 'parallel') {
          const count = markCount(item.values);
          if (count === null) { errors.push(`${label}: 표시 개수(values)는 1~3입니다.`); break; }
          const groups = markGroups[item.type];
          groups.set(count, [...(groups.get(count) ?? []), [a, b]]);
        }
        if (item.type === 'length') {
          const claim = readClaim(item.text, 'length');
          if (claim.kind === 'empty') errors.push(`${label}: 길이 글자가 비어 있습니다.`);
          else if (claim.kind === 'unreadable') unreadable(label, item.text, '6, 6 cm, 3√2, x 꼴');
          else if (claim.kind === 'number') {
            if (!(claim.value > 0)) errors.push(`${label}: 길이 글자 「${item.text}」는 양수여야 합니다.`);
            else scales.push({ text: item.text, k: claim.value / dist(a, b) });
          }
        }
        if ((item.type === 'line' || item.type === 'ray') && item.text) lineLabel(label, item.text, a, b);
        break;
      }
      case 'circle':
        if (r.length === 1 ? pts() && !(item.values[0] > 0) : r.length === 2 ? pts() && dist(P(r[0])!, P(r[1])!) < tol : true)
          errors.push(`${label}: 원은 refs[O]와 양수 반지름, 또는 refs[O,P]여야 합니다.`);
        break;
      case 'arc':
        if (want(r, [3], label) && pts()) {
          const o = P(r[0])!, rp = dist(o, P(r[1])!), rq = dist(o, P(r[2])!);
          if (rp < tol || Math.abs(rp - rq) > Math.max(tol, rp * 0.005)) errors.push(`${label}: 호의 두 끝점이 중심에서 같은 거리에 있지 않습니다.`);
        }
        break;
      case 'angle': case 'right-angle':
        if (want(r, [3], label) && pts()) {
          const a = P(r[0])!, v = P(r[1])!, b = P(r[2])!;
          if (dist(a, v) < tol || dist(b, v) < tol) { errors.push(`${label}: 각의 꼭짓점과 다른 점이 겹칩니다.`); break; }
          const actual = angleAt(a, v, b);
          if (actual < 0.5 || actual > 179.5) { errors.push(`${label}: 0° 또는 180°인 각에는 표시하지 않습니다.`); break; }
          if (item.type === 'right-angle') { if (Math.abs(actual - 90) > 0.5) errors.push(`${label}: 직각 표시를 했지만 실제 각은 ${actual.toFixed(1)}°입니다.`); break; }
          const arcs = markCount(item.values);
          if (arcs === null) { errors.push(`${label}: 호 개수(values)는 1~3입니다.`); break; }
          const claim = readClaim(item.text, 'angle');
          if (claim.kind === 'unreadable') unreadable(label, item.text, '40°, x, θ 꼴');
          if (claim.kind === 'number' && Math.abs(claim.value - actual) > 0.5) errors.push(`${label}: 각도 글자는 「${item.text}」인데 실제 ∠${r.join('')}는 ${actual.toFixed(1)}°입니다.`);
          // The same mark means the same angle: two or three arcs, or the same symbol (α, x, •) written on two angles.
          if (arcs >= 2) addAngle(`arcs:${arcs}`, `호 ${arcs}개`, actual);
          if (claim.kind === 'symbol') addAngle(`text:${item.text.trim()}`, `「${item.text.trim()}」`, actual);
        }
        break;
      case 'text': {
        if (want(r, [1], label)) pts();
        const claim = readClaim(item.text), eq = equationClaim(item.text);
        if (claim.kind === 'empty') errors.push(`${label}: 글자가 비어 있습니다.`);
        else if (claim.kind === 'number' || claim.kind === 'unreadable' || eq.kind === 'y' || eq.kind === 'x' || eq.kind === 'unreadable')
          errors.push(`${label}: 점 옆 글자 「${item.text}」에는 수·식을 쓰지 않습니다(길이는 length, 각은 angle, 식은 함수·직선 이름표).`);
        break;
      }
      case 'curve': if (!graph) errors.push(`${label}: 함수 그래프는 graph 그림에서만 씁니다.`); else if (want(r, [1], label)) knownFn(r[0], label); break;
      case 'vguide': case 'hguide': {
        if (!graph) { errors.push(`${label}: 축 안내선은 graph 그림에서만 씁니다.`); break; }
        if (!want(r, [1], label) || !pts()) break;
        const claim = readClaim(item.text), value = item.type === 'vguide' ? P(r[0])!.x : P(r[0])!.y;
        if (claim.kind === 'unreadable') unreadable(label, item.text, '2, a 꼴');
        else if (claim.kind === 'number' && !near(claim.value, value, 1e-4)) errors.push(`${label}: 축 위 글자 「${item.text}」와 점 ${r[0]}의 ${item.type === 'vguide' ? 'x' : 'y'}좌표 ${+value.toFixed(4)}가 다릅니다.`);
        break;
      }
      case 'hline': case 'vline': {
        if (!graph) { errors.push(`${label}: 기준선은 graph 그림에서만 씁니다.`); break; }
        if (r.length || item.values.length !== 1) { errors.push(`${label}: values에 값 하나만 씁니다.`); break; }
        if (!item.text) break;
        const eq = equationClaim(item.text), k = item.values[0];
        if (eq.kind === 'unreadable') unreadable(label, item.text, 'y=2, x=1 꼴');
        else if (eq.kind === 'x' ? item.type !== 'vline' || !near(eq.value, k) : eq.kind === 'y' ? item.type !== 'hline' || !near(eq.f(0), k) || !near(eq.f(1), k) : false)
          errors.push(`${label}: 이름표 「${item.text}」와 실제 ${item.type === 'hline' ? '가로선 y' : '세로선 x'}=${k}가 다릅니다.`);
        else if (eq.kind === 'none') {
          const claim = readClaim(item.text);
          if (claim.kind === 'unreadable') unreadable(label, item.text, 'y=2, x=1 꼴');
          else if (claim.kind === 'number' && !near(claim.value, k)) errors.push(`${label}: 이름표 「${item.text}」와 실제 위치 ${k}가 다릅니다.`);
        }
        break;
      }
      case 'area': {
        if (!graph) { errors.push(`${label}: 넓이 색칠은 graph 그림에서만 씁니다.`); break; }
        if (!want(r, [1, 2], label) || !r.every(name => knownFn(name, label))) break;
        if (item.values.length !== 2 || !(item.values[0] < item.values[1])) { errors.push(`${label}: values는 [a, b] (a<b)여야 합니다.`); break; }
        const fs = r.map(name => functions.get(name)!), [lo, hi] = item.values;
        for (let k = 0; k <= 40; k++) { const x = lo + (hi - lo) * k / 40; if (fs.some(f => !Number.isFinite(f(x)))) { errors.push(`${label}: x=${+x.toFixed(3)}에서 함수 값이 없어 넓이를 칠할 수 없습니다.`); break; } }
        break;
      }
    }
  }
  if (spec.items.filter(item => item.style === 'fill' || item.type === 'area').length > 1)
    warnings.push('색칠한 영역이 둘 이상이면 흑백 인쇄에서 구분하기 어렵습니다.');

  /* the same marks mean the same thing */
  for (const [type, groups] of Object.entries(markGroups)) for (const [count, segs] of groups) for (const [a, b] of segs.slice(1)) {
    const [a0, b0] = segs[0];
    if (type === 'ticks' && Math.abs(dist(a, b) - dist(a0, b0)) > Math.max(tol, dist(a0, b0) * 0.005)) errors.push(`같은 길이 표시(${count}개)를 한 선분의 길이가 서로 다릅니다.`);
    if (type === 'parallel' && Math.abs(cross(unit(sub(b, a)), unit(sub(b0, a0)))) > 0.009) errors.push(`평행 표시(${count}개)를 한 선분이 평행하지 않습니다.`);
  }
  for (const group of angleGroups.values()) for (const entry of group.slice(1))
    if (Math.abs(entry.value - group[0].value) > 0.5) errors.push(`같은 표시(${group[0].label})를 한 두 각의 크기가 다릅니다(${group[0].value.toFixed(1)}°, ${entry.value.toFixed(1)}°).`);
  /* numeric length labels: one common scale (geometry) or the real length (graph) */
  for (const s of scales.slice(1)) if (Math.abs(s.k / scales[0].k - 1) > 0.01)
    errors.push(`길이 글자 「${scales[0].text}」와 「${s.text}」의 비가 그림의 실제 길이 비와 다릅니다.`);
  if (graph && scales.some(s => Math.abs(s.k - 1) > 0.01)) errors.push('좌표평면의 길이 글자가 실제 좌표 길이와 다릅니다.');

  /* point labels: coordinates; graph points inside the axes; labelled points never coincide */
  for (const p of spec.points) {
    const at = P(p.name)!, claim = pointLabelClaim(p.label);
    if (claim.kind === 'unreadable') unreadable(`점 ${p.name}`, p.label, 'P, P(1, 2), P(a, b) 꼴');
    if (claim.kind === 'coords') {
      const parts: [Claim, number, string][] = [[claim.x, at.x, 'x'], [claim.y, at.y, 'y']];
      for (const [part, actual, axis] of parts) {
        if (part.kind === 'unreadable' || part.kind === 'empty') unreadable(`점 ${p.name}`, p.label, 'P(1, 2), P(a, b) 꼴');
        else if (part.kind === 'number' && !graph) errors.push(`점 ${p.name}의 이름표에 좌표가 있습니다. 좌표가 있는 그림은 graph로 그립니다.`);
        else if (part.kind === 'number' && Math.abs(part.value - actual) > 0.01)
          errors.push(`점 ${p.name}의 이름표는 「${p.label}」인데 실제 ${axis}좌표는 ${+actual.toFixed(3)}입니다.`);
      }
    }
    if (graph) {
      const a = spec.axes, ex = (a.xMax - a.xMin) * 1e-6, ey = (a.yMax - a.yMin) * 1e-6;
      if (at.x < a.xMin - ex || at.x > a.xMax + ex || at.y < a.yMin - ey || at.y > a.yMax + ey) errors.push(`점 ${p.name}이 좌표축 범위 밖에 있습니다.`);
    }
  }
  const labelled = spec.points.filter(p => p.label);
  for (let i = 0; i < labelled.length; i++) for (let j = i + 1; j < labelled.length; j++)
    if (dist(P(labelled[i].name)!, P(labelled[j].name)!) < tol) errors.push(`점 ${labelled[i].name}와 ${labelled[j].name}가 같은 자리에 있습니다.`);
  /* function labels match their curves */
  for (const f of spec.functions) {
    const fn = functions.get(f.name)!, eq = equationClaim(f.label);
    if (!spec.items.some(item => item.type === 'curve' && item.refs[0] === f.name) && f.label) warnings.push(`함수 ${f.name}를 그리지 않았습니다(curve 없음).`);
    if (!(f.min <= f.max)) errors.push(`함수 ${f.name}의 정의역이 거꾸로입니다.`);
    if (eq.kind === 'unreadable' || eq.kind === 'x' || (eq.kind === 'none' && ['number', 'unreadable'].includes(readClaim(f.label).kind))) {
      unreadable(`함수 ${f.name}`, f.label, 'y=x^2−2x, y=f(x) 꼴'); continue;
    }
    if (eq.kind !== 'y') continue;
    const a = spec.axes, lo = f.min === f.max ? a.xMin : Math.max(a.xMin, f.min), hi = f.min === f.max ? a.xMax : Math.min(a.xMax, f.max);
    let compared = 0;
    for (let k = 0; k <= 40; k++) {
      const x = lo + (hi - lo) * k / 40, y1 = fn(x), y2 = eq.f(x);
      if (!Number.isFinite(y1) || !Number.isFinite(y2)) continue;
      compared++;
      if (!near(y1, y2)) { errors.push(`함수 ${f.name}의 이름표 「${f.label}」가 그린 식 ${f.expr}와 다릅니다.`); break; }
    }
    if (!compared) errors.push(`함수 ${f.name}의 이름표를 확인할 x값이 없습니다.`);
  }
  if (graph) for (const f of spec.functions) if (spec.items.some(item => item.type === 'curve' && item.refs[0] === f.name)) {
    const fn = functions.get(f.name)!, a = spec.axes;
    let visible = 0;
    for (let k = 0; k <= 200; k++) { const x = a.xMin + (a.xMax - a.xMin) * k / 200, y = fn(x); if (Number.isFinite(y) && y >= a.yMin && y <= a.yMax) visible++; }
    if (visible < 3) errors.push(`함수 ${f.name}의 그래프가 좌표축 범위 안에 거의 보이지 않습니다.`);
  }

  /* the spec's own claims (read in the forms models write them: [P,f] for [f,P], perp [A,V,B] for VA ⟂ VB, ratio [A,M,M,B]) */
  for (const [i, raw] of spec.checks.entries()) {
    const check = readableCheck(raw, functions);
    const label = `조건 ${i + 1}(${check.type})`, r = check.refs, v = check.values;
    const fnRef = check.type === 'ongraph' || check.type === 'tangent';
    if (fnRef ? !knownFn(r[0] ?? '', label) || !r.slice(1).every(name => known(name, label)) : !r.every(name => known(name, label))) continue;
    const p = (k: number) => P(r[k])!;
    const fail = (why: string) => errors.push(`${label}: ${why}`);
    /** A direction from two points that are not the same point (a zero vector would make every check below pass). */
    const direction = (a: number, b: number) => { const d = sub(p(b), p(a)); if (Math.hypot(d.x, d.y) < tol) { fail(`${r[a]}와 ${r[b]}가 같은 자리라 직선을 정할 수 없습니다.`); return null; } return unit(d); };
    switch (check.type) {
      case 'len': if (r.length !== 2 || v.length !== 1) fail('refs 2개, values 1개'); else if (Math.abs(dist(p(0), p(1)) - v[0]) > tol) fail(`${r.join('')}=${v[0]}이어야 하는데 ${+dist(p(0), p(1)).toFixed(4)}입니다.`); break;
      case 'angle': if (r.length !== 3 || v.length !== 1) fail('refs 3개, values 1개'); else if (direction(1, 0) && direction(1, 2)) { const x = angleAt(p(0), p(1), p(2)); if (Math.abs(x - v[0]) > 0.05) fail(`∠${r.join('')}=${v[0]}°이어야 하는데 ${x.toFixed(2)}°입니다.`); } break;
      case 'parallel': case 'perp': {
        if (r.length !== 4) { fail('refs 4개'); break; }
        const u = direction(0, 1), w = direction(2, 3);
        if (u && w && (check.type === 'parallel' ? Math.abs(cross(u, w)) > 1e-3 : Math.abs(dot(u, w)) > 1e-3)) fail(`${r[0]}${r[1]}와 ${r[2]}${r[3]}가 ${check.type === 'parallel' ? '평행' : '수직'}이 아닙니다.`);
        break;
      }
      case 'collinear': {
        if (r.length < 3) { fail('refs 3개 이상'); break; }
        const u = direction(0, 1);
        if (u) for (let k = 2; k < r.length; k++) if (Math.abs(cross(u, sub(p(k), p(0)))) > tol) fail(`${r[k]}가 직선 ${r[0]}${r[1]} 위에 있지 않습니다.`);
        break;
      }
      case 'ratio':
        if (r.length !== 3 || v.length !== 2 || !(v[0] > 0 && v[1] > 0)) { fail('refs [A,M,B], values [m,n] (양수)'); break; }
        if (!direction(0, 2)) break;
        { const expect = add(p(0), { x: (p(2).x - p(0).x) * v[0] / (v[0] + v[1]), y: (p(2).y - p(0).y) * v[0] / (v[0] + v[1]) });
          if (dist(expect, p(1)) > tol) fail(`${r[0]}${r[1]}:${r[1]}${r[2]}=${v[0]}:${v[1]}이 아닙니다.`); }
        break;
      case 'equal': if (r.length !== 4) fail('refs 4개'); else if (Math.abs(dist(p(0), p(1)) - dist(p(2), p(3))) > tol) fail(`${r[0]}${r[1]}와 ${r[2]}${r[3]}의 길이가 다릅니다.`); break;
      case 'oncircle':
        if (r.length < 2 || v.length !== 1) { fail('refs [O,P,…], values [r]'); break; }
        { const radius = v[0] > 0 ? v[0] : dist(p(0), p(1));
          if (!(radius > tol)) { fail('반지름이 0입니다.'); break; }
          for (let k = 1; k < r.length; k++) if (Math.abs(dist(p(0), p(k)) - radius) > tol) fail(`${r[k]}가 원 ${r[0]} 위에 있지 않습니다.`); }
        break;
      case 'ongraph': {
        const f = functions.get(r[0])!;
        if (r.length < 2) { fail('refs [f,P,…]'); break; }
        for (const name of r.slice(1)) { const q = P(name)!, y = f(q.x); if (!Number.isFinite(y) || !near(y, q.y)) fail(`${name}가 y=${r[0]}(x) 위에 있지 않습니다.`); }
        break;
      }
      case 'tangent': {
        if (r.length !== 3) { fail('refs [f,P,Q]'); break; }
        const f = functions.get(r[0])!, a = P(r[1])!, b = P(r[2])!, h = 1e-5;
        const left = (f(a.x) - f(a.x - h)) / h, right = (f(a.x + h) - f(a.x)) / h, slope = (left + right) / 2;
        if (!Number.isFinite(f(a.x)) || !near(f(a.x), a.y)) fail(`${r[1]}가 그래프 위에 있지 않습니다.`);
        else if (!Number.isFinite(slope) || Math.abs(left - right) > 1e-3 * Math.max(1, Math.abs(slope))) fail(`${r[1]}에서 그래프가 꺾이거나 끊겨 접선을 정할 수 없습니다.`);
        else if (Math.abs(b.x - a.x) < 1e-9 || Math.abs((b.y - a.y) / (b.x - a.x) - slope) > 1e-3 * Math.max(1, Math.abs(slope))) fail(`${r[1]}${r[2]}가 ${r[1]}에서의 접선이 아닙니다.`);
        break;
      }
    }
  }
  if (errors.length) return { ok: false, errors: [...new Set(errors)].slice(0, 8) };

  let scene: FigureScene;
  try { scene = layoutFigure(solved); }
  catch { return { ok: false, errors: ['그림을 배치하지 못했습니다.'] }; }
  if (scene.overlaps.length) {
    const name = (id: string) => scene.labels.find(label => label.id === id)?.runs.map(run => run.text).join('') ?? id;
    return { ok: false, errors: scene.overlaps.slice(0, 3).map(([a, b]) => `글자 「${name(a)}」와 「${name(b)}」가 겹칩니다.`) };
  }
  if (scene.crossings.length) warnings.push(`선이 지나가는 글자가 ${scene.crossings.length}개 있습니다.`);
  return { ok: true, spec, scene, warnings };
}
