/**
 * ATI figure spec (ati-figure/1): a geometry figure or a coordinate graph described as data, never as markup. The AI helper
 * proposes a spec; `solveFigure` (solve.ts) computes every point from its construction, `gateFigure` (gate.ts) checks that the
 * picture says only true things, and `renderFigure` (render.ts) draws the same SVG in every browser. The model never writes SVG.
 *
 * The rules come from the local figure skills (gf2 for Euclidean figures, gratik for graphs): points are constructed from the
 * problem's conditions instead of eyeballed, every number written on the figure must match the drawn geometry, angle marks are
 * never reflex, the same tick count means the same length, labels do not sit on each other, and a figure that fails is not used.
 * Data-only (no DOM): the Edge route imports this through supabase/functions/_shared/figure-contract.ts.
 */
export const FIGURE_SCHEMA_VERSION = 'ati-figure/1';
export const FIGURE_LIMITS = Object.freeze({
  points: 26, items: 40, functions: 4, checks: 30, refs: 12, values: 4, nameChars: 3, labelChars: 24, textChars: 24, captionChars: 300,
  coordinate: 1000, figuresPerScreen: 2,
});
const L = FIGURE_LIMITS;

export const FIGURE_KINDS = ['geometry', 'graph'] as const;
export type FigureKind = typeof FIGURE_KINDS[number];
/**
 * How a point is made (refs = earlier point names or a function name, values = numbers):
 * xy [x,y] · polar refs[A] values[r,deg] (from A at deg from +x) or refs[A,B] (deg turned from ray AB) · along refs[A,B] values[d]
 * · midpoint [A,B] · divide [A,B] values[m,n] (AP:PB=m:n) · foot [P,A,B] · intersect [A,B,C,D] (lines AB, CD)
 * · circumcenter/incenter/centroid/orthocenter [A,B,C] · rotate [P,C] values[deg] · reflect [P,A,B] (over line AB) or [P,C] (through C)
 * · translate [P,A,B] (P + AB) · line-circle [A,B,O] values[r,k] or [A,B,O,R] values[k] (k=0 nearer A, 1 farther)
 * · circle-circle [O1,O2] values[r1,r2,side] (side 1 = left of O1→O2, −1 = right) · on-graph refs[f] values[x].
 */
export const FIGURE_POINT_RULES = ['xy', 'polar', 'along', 'midpoint', 'divide', 'foot', 'intersect', 'circumcenter', 'incenter', 'centroid',
  'orthocenter', 'rotate', 'reflect', 'translate', 'line-circle', 'circle-circle', 'on-graph'] as const;
export type FigurePointRule = typeof FIGURE_POINT_RULES[number];
/** none = label only (polygon vertices), dot = filled dot (centres, chosen points), open = hollow dot (excluded endpoint on a graph). */
export const FIGURE_MARKS = ['none', 'dot', 'open'] as const;
export type FigureMark = typeof FIGURE_MARKS[number];
/**
 * polygon [P1..Pn] · segment [A,B] · line [A,B] (whole line, text = its name) · ray [A,B] · circle [O] values[r] or [O,P] (through P)
 * · arc [O,P,Q] (minor arc P→Q on circle O through P; values[1] = major) · angle [A,V,B] text = label, values[arcs 1–3]
 * · right-angle [A,V,B] · ticks [A,B] values[count 1–3] (equal-length marks) · length [A,B] text · parallel [A,B] values[count 1–3]
 * · text [A] text (a note beside A) · curve [f] (graph) · vguide [P] text (dashed P→x-axis, text on the axis) · hguide [P] text (P→y-axis)
 * · hline values[y] text · vline values[x] text (asymptotes, levels) · area [f] or [f,g] values[a,b] (shade between f and the x-axis or g).
 */
export const FIGURE_ITEM_TYPES = ['polygon', 'segment', 'line', 'ray', 'circle', 'arc', 'angle', 'right-angle', 'ticks', 'length', 'parallel', 'text',
  'curve', 'vguide', 'hguide', 'hline', 'vline', 'area'] as const;
export type FigureItemType = typeof FIGURE_ITEM_TYPES[number];
/** solid | dashed (auxiliary lines, asymptotes) | fill (one light tint under a black outline: the region the question is about). */
export const FIGURE_STYLES = ['solid', 'dashed', 'fill'] as const;
export type FigureStyle = typeof FIGURE_STYLES[number];
/**
 * Claims the picture must satisfy (checked against the solved coordinates, like the skills' spec.json asserts):
 * len [A,B] values[v] · angle [A,V,B] values[deg] · parallel [A,B,C,D] · perp [A,B,C,D] · collinear [A,B,C,…] · ratio [A,M,B] values[m,n]
 * · equal [A,B,C,D] (|AB| = |CD|) · oncircle [O,P,…] values[r] (r = 0: all at the same distance) · ongraph [f,P,…] · tangent [f,P,Q].
 */
export const FIGURE_CHECK_TYPES = ['len', 'angle', 'parallel', 'perp', 'collinear', 'ratio', 'equal', 'oncircle', 'ongraph', 'tangent'] as const;
export type FigureCheckType = typeof FIGURE_CHECK_TYPES[number];

export type FigurePoint = { name: string; rule: FigurePointRule; refs: string[]; values: number[]; mark: FigureMark; label: string };
export type FigureItem = { type: FigureItemType; refs: string[]; values: number[]; text: string; style: FigureStyle };
export type FigureFunction = { name: string; expr: string; min: number; max: number; style: 'solid' | 'dashed'; label: string };
export type FigureCheck = { type: FigureCheckType; refs: string[]; values: number[] };
/** Graph axes. Ignored for geometry. step 0 = no tick numbers on that axis; equal = same unit on both axes (forced by circles and angle marks). */
export type FigureAxes = { xMin: number; xMax: number; yMin: number; yMax: number; xStep: number; yStep: number; xName: string; yName: string;
  equal: boolean; grid: boolean };
export type FigureSpec = { schemaVersion: typeof FIGURE_SCHEMA_VERSION; kind: FigureKind; caption: string; axes: FigureAxes; points: FigurePoint[];
  functions: FigureFunction[]; items: FigureItem[]; checks: FigureCheck[] };

const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** Labels and notes are short plain text: no markup, links, quotes or backslash commands beyond the few the renderer turns into symbols. */
const FORBIDDEN_LABEL = /[<>"`]|&[a-z#]|https?:|www\.|javascript:|\\(?!(?:circ|degree|angle|triangle|pi|theta|alpha|beta|gamma|perp|parallel|sqrt|cdot|times|prime|overline|square)\b)/i;
const POINT_NAME = /^(?:[A-Z][0-9']?|[A-Z]'')$/;
const FN_NAME = /^[a-hk-z]$/;
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function object(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!plain(value) || Object.keys(value).some(key => BAD_KEYS.has(key) || !keys.includes(key))) throw new Error(`${label}에 허용되지 않은 항목이 있습니다.`);
  return value;
}
function list<T>(value: unknown, max: number, label: string, read: (entry: unknown, index: number) => T): T[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(`${label}의 개수를 확인하세요.`);
  return value.map(read);
}
function oneOf<T extends string>(value: unknown, options: readonly T[], label: string): T {
  if (!options.includes(value as T)) throw new Error(`${label}의 종류를 확인하세요.`);
  return value as T;
}
function num(value: unknown, label: string, max: number = L.coordinate): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > max) throw new Error(`${label}의 수를 확인하세요.`);
  return Math.round(value * 1e6) / 1e6;
}
export function figureLabel(value: unknown, max: number, label: string): string {
  // One line: no control characters and no line or paragraph separators (\r, \u2028 … would also break the label readers).
  if (typeof value !== 'string' || value.length > max || CONTROL.test(value) || /[\n\r\t\u0085\u2028\u2029]/.test(value)) throw new Error(`${label}의 형식이나 길이를 확인하세요.`);
  if (FORBIDDEN_LABEL.test(value)) throw new Error(`${label}에는 HTML·링크·특수 명령을 넣을 수 없습니다.`);
  return value.trim();
}
const numbers = (value: unknown, label: string) => list(value, L.values, label, entry => num(entry, label));
const names = (value: unknown, label: string) => list(value, L.refs, label, entry => {
  if (typeof entry !== 'string' || !(POINT_NAME.test(entry) || FN_NAME.test(entry))) throw new Error(`${label}의 이름을 확인하세요.`);
  return entry;
});

/**
 * Shape and text only (the gate checks the mathematics): known keys, enums, bounded counts and lengths, finite numbers,
 * point names unique and upper-case (A, B1, A'), function names one lower-case letter. Throws a Korean sentence.
 */
export function parseFigureSpec(raw: unknown): FigureSpec {
  const value = object(raw, ['schemaVersion', 'kind', 'caption', 'axes', 'points', 'functions', 'items', 'checks'], '그림');
  if (value.schemaVersion !== undefined && value.schemaVersion !== FIGURE_SCHEMA_VERSION) throw new Error('그림 형식 버전을 확인하세요.');
  const kind = oneOf(value.kind, FIGURE_KINDS, '그림');
  const caption = figureLabel(value.caption, L.captionChars, '그림 설명');
  if (!caption) throw new Error('그림 설명(대체 글)이 비어 있습니다.');
  const a = object(value.axes, ['xMin', 'xMax', 'yMin', 'yMax', 'xStep', 'yStep', 'xName', 'yName', 'equal', 'grid'], '좌표축');
  if (typeof a.equal !== 'boolean' || typeof a.grid !== 'boolean') throw new Error('좌표축 설정을 확인하세요.');
  const axes: FigureAxes = { xMin: num(a.xMin, '좌표축'), xMax: num(a.xMax, '좌표축'), yMin: num(a.yMin, '좌표축'), yMax: num(a.yMax, '좌표축'),
    xStep: num(a.xStep, '눈금 간격'), yStep: num(a.yStep, '눈금 간격'), xName: figureLabel(a.xName, 4, '축 이름'), yName: figureLabel(a.yName, 4, '축 이름'),
    equal: a.equal, grid: a.grid };
  const seen = new Set<string>();
  const points = list(value.points, L.points, '점', entry => {
    const p = object(entry, ['name', 'rule', 'refs', 'values', 'mark', 'label'], '점');
    if (typeof p.name !== 'string' || !POINT_NAME.test(p.name)) throw new Error('점 이름은 대문자 한 글자(A, B1, A′ 꼴)여야 합니다.');
    if (seen.has(p.name)) throw new Error(`점 이름이 중복됩니다: ${p.name}`);
    seen.add(p.name);
    return { name: p.name, rule: oneOf(p.rule, FIGURE_POINT_RULES, `점 ${p.name}의 만드는 법`), refs: names(p.refs, `점 ${p.name}`),
      values: numbers(p.values, `점 ${p.name}`), mark: oneOf(p.mark, FIGURE_MARKS, `점 ${p.name}의 표시`), label: figureLabel(p.label, L.labelChars, `점 ${p.name}의 이름표`) };
  });
  const fnSeen = new Set<string>();
  const functions = list(value.functions, L.functions, '함수', entry => {
    const f = object(entry, ['name', 'expr', 'min', 'max', 'style', 'label'], '함수');
    if (typeof f.name !== 'string' || !FN_NAME.test(f.name) || fnSeen.has(f.name)) throw new Error('함수 이름은 겹치지 않는 소문자 한 글자(f, g, h)여야 합니다.');
    fnSeen.add(f.name);
    if (typeof f.expr !== 'string' || !f.expr.trim() || f.expr.length > 120 || CONTROL.test(f.expr)) throw new Error(`함수 ${f.name}의 식을 확인하세요.`);
    return { name: f.name, expr: f.expr.trim(), min: num(f.min, '정의역'), max: num(f.max, '정의역'), style: oneOf(f.style, ['solid', 'dashed'] as const, '함수 선'),
      label: figureLabel(f.label, L.labelChars, `함수 ${f.name}의 이름표`) };
  });
  const items = list(value.items, L.items, '그림 요소', entry => {
    const i = object(entry, ['type', 'refs', 'values', 'text', 'style'], '그림 요소');
    return { type: oneOf(i.type, FIGURE_ITEM_TYPES, '그림 요소'), refs: names(i.refs, '그림 요소'), values: numbers(i.values, '그림 요소'),
      text: figureLabel(i.text, L.textChars, '그림 글자'), style: oneOf(i.style, FIGURE_STYLES, '선 모양') };
  });
  const checks = list(value.checks, L.checks, '그림 검사', entry => {
    const c = object(entry, ['type', 'refs', 'values'], '그림 검사');
    return { type: oneOf(c.type, FIGURE_CHECK_TYPES, '그림 검사'), refs: names(c.refs, '그림 검사'), values: numbers(c.values, '그림 검사') };
  });
  if (!items.length) throw new Error('그림에 그릴 요소가 없습니다.');
  return { schemaVersion: FIGURE_SCHEMA_VERSION, kind, caption, axes, points, functions, items, checks };
}

/** Gemini responseSchema for one figure (flat: Vertex structured output has no recursion or unions). */
export const FIGURE_PROVIDER_SCHEMA = {
  type: 'OBJECT', required: ['kind', 'caption', 'axes', 'points', 'functions', 'items', 'checks'],
  properties: {
    kind: { type: 'STRING', enum: [...FIGURE_KINDS] }, caption: { type: 'STRING' },
    axes: { type: 'OBJECT', required: ['xMin', 'xMax', 'yMin', 'yMax', 'xStep', 'yStep', 'xName', 'yName', 'equal', 'grid'], properties: {
      xMin: { type: 'NUMBER' }, xMax: { type: 'NUMBER' }, yMin: { type: 'NUMBER' }, yMax: { type: 'NUMBER' }, xStep: { type: 'NUMBER' }, yStep: { type: 'NUMBER' },
      xName: { type: 'STRING' }, yName: { type: 'STRING' }, equal: { type: 'BOOLEAN' }, grid: { type: 'BOOLEAN' } } },
    points: { type: 'ARRAY', items: { type: 'OBJECT', required: ['name', 'rule', 'refs', 'values', 'mark', 'label'], properties: {
      name: { type: 'STRING' }, rule: { type: 'STRING', enum: [...FIGURE_POINT_RULES] }, refs: { type: 'ARRAY', items: { type: 'STRING' } },
      values: { type: 'ARRAY', items: { type: 'NUMBER' } }, mark: { type: 'STRING', enum: [...FIGURE_MARKS] }, label: { type: 'STRING' } } } },
    functions: { type: 'ARRAY', items: { type: 'OBJECT', required: ['name', 'expr', 'min', 'max', 'style', 'label'], properties: {
      name: { type: 'STRING' }, expr: { type: 'STRING' }, min: { type: 'NUMBER' }, max: { type: 'NUMBER' }, style: { type: 'STRING', enum: ['solid', 'dashed'] },
      label: { type: 'STRING' } } } },
    items: { type: 'ARRAY', items: { type: 'OBJECT', required: ['type', 'refs', 'values', 'text', 'style'], properties: {
      type: { type: 'STRING', enum: [...FIGURE_ITEM_TYPES] }, refs: { type: 'ARRAY', items: { type: 'STRING' } }, values: { type: 'ARRAY', items: { type: 'NUMBER' } },
      text: { type: 'STRING' }, style: { type: 'STRING', enum: [...FIGURE_STYLES] } } } },
    checks: { type: 'ARRAY', items: { type: 'OBJECT', required: ['type', 'refs', 'values'], properties: {
      type: { type: 'STRING', enum: [...FIGURE_CHECK_TYPES] }, refs: { type: 'ARRAY', items: { type: 'STRING' } }, values: { type: 'ARRAY', items: { type: 'NUMBER' } } } } },
  },
};

/**
 * The model's instructions for figures (appended to the helper-create rules). Written from the skills' working rules:
 * construct from the conditions, Korean exam layout, what to mark, what never to write on a figure.
 */
export const FIGURE_RULES: readonly string[] = [
  `그림이 문제 이해에 꼭 필요할 때만 탐구의 figures에 그림을 0~${L.figuresPerScreen}개 넣는다. 그림은 intro(문제 글) 바로 아래, 응답보다 위에 보인다. 그림이 필요 없으면 figures=[]이다.`,
  'kind=geometry는 좌표축 없는 평면도형(삼각형·사각형·원·각·작도·합동·닮음·피타고라스·삼각비)이고, kind=graph는 좌표평면·함수 그래프·좌표 위의 점·도형이다. 입체도형·통계 그래프·벤 다이어그램은 아직 그리지 못하니 figures=[]로 두고 summary에 알린다.',
  'SVG·HTML·그림 명령을 쓰지 않는다. 점(points)을 문제의 조건으로 "만드는 법(rule)"으로 정의하면 앱이 좌표를 계산하고 그린다. 좌표를 눈대중으로 맞추지 말고 조건을 rule로 옮긴다. 예: ∠B=40°, AB=5, BC=7이면 B=xy[0,0], C=xy[7,0], A=polar refs[B] values[5,40]. 세 변 5,6,7 삼각형이면 B=xy[0,0], C=xy[7,0], A=circle-circle refs[B,C] values[5,6,1]. 수선의 발은 foot, 중점은 midpoint, 내분점은 divide, 외심·내심·무게중심은 그 rule을 쓴다.',
  'points는 앞에서 정의한 점만 refs로 쓸 수 있다(순서대로 계산). 점 이름은 대문자 한 글자(A, B, C, H, O, P, A′는 A\')이다. 삼각형은 A를 위, B를 왼쪽 아래, C를 오른쪽 아래에 두고, 사각형은 A(왼쪽 위)부터 시계 방향 A→B→C→D로 둔다. 기하 길이 단위는 문제의 수치를 그대로 쓴다(6 cm이면 6).',
  'label은 그림에 보일 점 이름표(보통 점 이름과 같음, 숨기려면 "")이다. mark는 꼭짓점이면 none, 원의 중심·교점처럼 강조할 점이면 dot, 그래프의 빈 점(포함하지 않는 끝점)이면 open이다.',
  'items의 각 요소: polygon(다각형, 변을 다시 segment로 긋지 않는다), segment, line(직선, text에 이름 l·m), ray, circle(refs[O] values[r] 또는 refs[O,P]), arc, angle(refs[A,V,B]로 꼭짓점 V의 180° 이하 각, text에 "40°"·"x"·"θ"·"" , values[호 개수 1~3]), right-angle(직각 표시), ticks(같은 길이 표시, values[개수]), length(변 길이 글자, text "6 cm"·"x"), parallel(평행 화살표), text(점 옆 글자), curve(refs[f]로 함수 그래프), vguide·hguide(점에서 축까지 점선, text는 축 위 글자), hline·vline(점근선·기준선), area(넓이 영역 색칠). style은 solid·dashed(보조선·점근선)·fill(색칠할 영역 하나)이다.',
  '그림에 적은 수는 실제 그림과 맞아야 한다: angle의 각도 글자, right-angle, 같은 개수의 ticks, length의 수, 좌표 이름표 P(1, 2), 함수 이름표 y=식은 앱이 계산해 맞지 않으면 그림을 버린다. 학생이 구해야 하는 값(정답)은 그림에 쓰지 말고 x·?로 둔다. 조건이 아닌 것(직각이 아닌데 직각 표시, 같지 않은데 같은 표시)을 넣지 않는다. 도형 이름이 문제에 있으면(정사각형 ABCD) 당연한 표시는 생략한다.',
  'length 글자에 수를 쓴 선분은 모두 그 수의 길이가 되도록 점을 만든다(길이 글자끼리의 비 = 실제 길이의 비). 정답으로 구할 길이도 정답 값의 길이로 그리고 글자만 x로 둔다. 예: DE∥BC, AD=4, DB=2, AE=6이면 EC=3이므로 AB=6, AC=9가 되게 B=xy[0,0], C=xy[10,0], A=circle-circle refs[B,C] values[6,9,1], D=along refs[A,B] values[4], E=along refs[A,C] values[6]. 각도 글자를 쓴 각도 그 크기로 만든다(polar로 각을 만들고 circle-circle로 길이를 맞춘다).',
  'checks에는 그림이 지켜야 할 조건을 적는다: len refs[A,B] values[길이], angle refs[A,V,B] values[도], parallel·perp refs[A,B,C,D](직선 AB와 CD), collinear refs[A,B,C], ratio refs[A,M,B] values[m,n], equal refs[A,B,C,D](AB=CD), oncircle refs[O,P,Q] values[r], ongraph refs[f,P], tangent refs[f,P,Q]. 교점·중심·수선의 발처럼 만든 점에는 그 성질을 확인하는 check를 넣는다.',
  'kind=graph이면 axes에 xMin<xMax, yMin<yMax(원점이 보이게), 눈금 간격 xStep·yStep(보통 1, 눈금 숫자가 필요 없으면 0), 축 이름 xName="x", yName="y", 원·각 표시가 있으면 equal=true, 모눈이 필요하면 grid=true를 쓴다. functions에는 name(f·g·h), expr(x의 식: 2*x+1, x^2-2*x, sqrt(x), 1/(x-1), sin(x), abs(x), exp(x), ln(x); 곱셈은 *), min·max(그릴 x 범위, 같으면 축 전체), label(y=x^2-2x+1 처럼 평문, 없으면 "")을 쓰고 items에 curve로 그린다. 그래프 위의 점은 on-graph refs[f] values[x]로 만든다.',
  'kind=geometry이면 axes는 모두 0, 이름 "", equal=false, grid=false이고 functions=[]이다. caption에는 그림을 말로 설명한 대체 글(시각장애 학생용, 정답 제외)을 300자 이내로 쓴다. 이름표·글자는 평문 24자 이내이며 제곱은 x^2, 각도는 40°, 근호는 √2로 쓴다.',
];
