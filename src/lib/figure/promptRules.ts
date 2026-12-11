/**
 * 배움잇다 only: what the prompts tell a model about drawing a figure (ati-figure/1), in one compact block.
 *
 * The rules are the working rules of the user's own figure skills, carried over to this pipeline (TeX cannot run
 * on a Worker, so the model writes a data spec and the app solves, checks and draws it):
 *   gf2 (Euclidean figures, solids) — construct from the conditions instead of guessing coordinates; Korean exam
 *     placement (A on top, B lower left, C lower right; a quadrilateral A upper left, B lower left, C lower right,
 *     D upper right: the coordinates in its style notes, whatever direction word is used for them; a rhombus may
 *     stand as a diamond, A top, B left, C bottom, D right, as most exam rhombi do); a number on the figure is the
 *     real length; the unknown is drawn at its true size and labelled x; angle marks never reflex; the same tick
 *     count means the same length; marks only for what the problem states (no parallel arrows on a similarity or
 *     proportional-segments figure: the text carries that condition); dashed only for
 *     hidden edges and auxiliary lines, never for a side, a diagonal or a given height; one tint for the region
 *     asked about; solids as a 2D oblique projection with the hidden edges dashed and no closed back face.
 *   gratik (coordinate graphs) — everything drawn lies inside the axes, equal units when a circle, an angle or a
 *     distance is claimed, coordinates on the axes through guides instead of long labels beside a crossing.
 *   mathfig-core quality contract — a figure that fails the check is not used; it is fixed by moving labels and
 *     frames, never by changing coordinates or values to pass.
 *
 * It also says how each point rule, item and check takes its refs and values: the prompts used to list only the
 * names, and a model that guesses the order (foot, intersect, divide, circle-circle …) is refused by the solver.
 *
 * Length is latency (thousands of calls): the block is written to be dropped in whole, replaces the enum list
 * and `FIGURE_RULES.slice(2)` in worker/ai/prompts.ts, and the examples are printed without the keys that hold
 * their default (`gateAiFigure` fills them in), which also shortens what the model writes back.
 */
import type { ExamBox } from '../../types/domain.ts';
import { FIGURE_LIMITS, FIGURE_SCHEMA_VERSION, type FigureItem, type FigurePoint, type FigureSpec } from './spec.ts';

const L = FIGURE_LIMITS;

/**
 * The rules, one topic a line. Every statement here is checked against the solver and the gate in
 * tests/figureNormalize.test.ts (the constructions do what the line says; the examples pass the gate).
 */
export const FIGURE_PROMPT_RULES: readonly string[] = [
  `figure는 ${FIGURE_SCHEMA_VERSION} 객체 하나다: {kind, caption, points, items}와, 있을 때만 axes(graph만)·functions·checks. kind는 geometry(좌표축 없는 평면도형·입체 겨냥도) 또는 graph(좌표평면·함수 그래프). 점을 문제의 조건으로 "만드는 법(rule)"으로 적으면 앱이 좌표를 계산해 그리고, 그림에 적힌 수가 그린 그림과 다르면 그림을 버린다.`,
  `points[] = {name, rule, refs, values, mark, label}. name은 대문자 한 글자(A, B1, A'), refs에는 앞에서 만든 점만 쓴다. mark는 dot(중심·교점 강조)·open(빈 점)일 때만, label은 이름과 다를 때만 쓴다(숨기면 ""). rule별 refs → values: xy → [x,y] · polar [A] → [거리, +x축에서 잰 각°] 또는 [A,B] → [거리, 반직선 AB에서 반시계로 돈 각°] · along [A,B] → [A에서 B 쪽으로 간 거리] · midpoint [A,B] · divide [A,B] → [m,n](AP:PB=m:n) · foot [P,A,B](P에서 직선 AB에) · intersect [A,B,C,D](직선 AB와 CD) · circumcenter|incenter|centroid|orthocenter [A,B,C] · rotate [P,C] → [반시계 각°] · reflect [P,A,B](직선 AB에 대칭) 또는 [P,C](점 대칭) · translate [P,A,B](P를 벡터 AB만큼) · circle-circle [O1,O2] → [r1,r2,side](두 원의 교점. side 1은 O1→O2의 왼쪽, -1은 오른쪽) · line-circle [A,B,O] → [r,k](직선 AB와 원 O의 교점. k 0은 A에 가까운 쪽, 1은 먼 쪽) · on-graph [f] → [x].`,
  `items[] = {type, refs, values, text, style}. polygon [P1…Pn](변을 segment로 다시 긋지 않는다) · segment [A,B] · line [A,B] text 이름(l, m) · ray [A,B] · circle [O] values[r] 또는 [O,P] · arc [O,P,Q](원 O의 짧은 호 PQ. values[1]이면 긴 호, style fill이면 부채꼴 색칠) · angle [A,V,B] text "40°"·"x"·"" values[호 개수 1~3] · right-angle [A,V,B] · ticks [A,B] values[개수 1~3](같은 길이 표시) · parallel [A,B] values[개수](평행 화살표) · length [A,B] text "6"·"6 cm"·"x" · text [A] text(점 옆 낱말. 수·식은 안 된다) · curve [f] · vguide|hguide [P] text(점에서 축까지 점선, 축 위 글자) · hline values[y]|vline values[x] text(점근선·기준선) · area [f] 또는 [f,g] values[a,b]. style은 dashed·fill일 때만 쓴다.`,
  `checks[] = {type, refs, values}: len [A,B] → [길이] · angle [A,V,B] → [도] · parallel|perp [A,B,C,D] · collinear [A,B,C] · ratio [A,M,B] → [m,n] · equal [A,B,C,D](AB=CD) · oncircle [O,P,…] → [r] · ongraph [f,P,…] · tangent [f,P,Q]. 문제의 조건과, 교점·수선의 발·중심처럼 만든 점의 성질을 적는다. 수는 정확하게(무리수는 소수 넷째 자리까지).`,
  `작도: 좌표를 어림하지 말고 조건을 rule로 옮긴다. ∠B=40°, AB=5, BC=7 → B xy[0,0], C xy[7,0], A polar [B] [5,40]. 세 변 5·6·7 → A circle-circle [B,C] [5,6,1]. 높이는 foot, 중점은 midpoint, 내분점은 divide, 대각선의 교점은 intersect, 원 위의 점은 polar [O] [r,각]으로 만든다.`,
  `배치: 삼각형은 A 위·B 왼쪽 아래·C 오른쪽 아래, 사각형 ABCD는 A 왼쪽 위·B 왼쪽 아래·C 오른쪽 아래·D 오른쪽 위(마름모는 A 위·B 왼쪽·C 아래·D 오른쪽도 된다. 문제가 다르게 이름 붙였으면 그 순서)에 두고 밑변은 수평으로 놓는다.`,
  `수: length에 수를 적은 선분은 모두 그 길이로 그린다(글자의 비 = 그린 길이의 비). 구할 길이·각도 정답의 크기로 그리고 글자만 x로 쓴다. 각도 글자, right-angle, 같은 개수의 ticks(같은 길이)·parallel, 좌표 이름표 P(1, 2), 함수 이름표 y=식도 그린 것과 같아야 한다. 각은 180° 이하만 표시한다.`,
  `절제: 문제에 주어진 조건만 표시한다. "정사각형 ABCD"처럼 이름이 말해 주는 직각·같은 길이는 표시하지 않고, ticks는 두 종류까지만 쓴다. 닮음·평행선과 비례 그림에는 parallel 화살표를 달지 않는다. 크기가 같은 각은 글자 없이 같은 호 개수로 표시한다. dashed는 보이지 않는 모서리와 풀이용 보조선·연장선에만 쓰고, 변·대각선·중선·주어진 높이는 실선이다. fill은 묻는 영역 하나에만 쓴다. 정답 값은 caption·label·text 어디에도 쓰지 않는다(x로 둔다).`,
  `graph: axes = {xMin, xMax, yMin, yMax, xStep, yStep, xName, yName, equal, grid}. 모든 점과 곡선이 여유 있게 들어가는 범위를 쓰고, 원·각·길이를 다루면 equal=true. functions[] = {name(f, g, h), expr, min, max, style, label}: expr은 x의 식(x^2-4*x+3, 2*x+1, sqrt(x), 1/(x-1), abs(x), sin(x)), min·max는 그릴 x 범위(전체면 생략), label은 "y=x^2-4x+3"·"y=sin(x)"처럼 괄호를 쓴 식(밑이 있는 로그는 ""). 곡선은 curve로 그리고 그래프 위의 점은 on-graph로 만든다. 좌표는 이름표에 길게 쓰지 말고 vguide·hguide로 축에 적는다. 원점 O는 축이 적으므로 원점에 만든 점의 label은 ""로 둔다.`,
  `입체(직육면체·각기둥·각뿔·단면)는 kind=geometry 겨냥도로 그린다. 앞면은 실제 모양·길이대로, 뒤쪽 점은 앞쪽 점을 같은 깊이 벡터(오른쪽 위 30~45°)만큼 translate해서 만든다. 깊이 모서리는 길이 글자를 적으면 실제 길이로, 아니면 절반쯤으로 그린다. 모서리는 segment로 하나씩 긋고 보이지 않는 모서리만 dashed(뒷면을 polygon으로 닫지 않는다). 깊이 방향의 각에는 직각 표시·각도 글자를 달지 않고, checks에는 parallel·ratio·collinear만 쓴다.`,
  `그릴 수 없는 그림(통계 그래프·표·수직선·벤 다이어그램·쌓기나무·원기둥·원뿔·구)은 figure를 null로 두고 figureText에 글로 적는다.`,
  `글자(label·text)는 평문 ${L.textChars}자 이내로 쓴다: x^2, 40°, √2, 3/2, 6 cm. LaTeX($, \\frac, \\text)를 쓰지 않는다. caption은 그림을 말로 풀어 쓴 대체 글(${L.captionChars}자 이내, 정답 제외)이다.`,
];

const GEOMETRY_AXES = { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false };
const point = (name: string, rule: FigurePoint['rule'], refs: string[], values: number[], mark: FigurePoint['mark'] = 'none', label = name): FigurePoint => ({ name, rule, refs, values, mark, label });
const item = (type: FigureItem['type'], refs: string[], text = '', style: FigureItem['style'] = 'solid', values: number[] = []): FigureItem => ({ type, refs, values, text, style });
const geometry = (caption: string, points: FigurePoint[], items: FigureItem[], checks: FigureSpec['checks']): FigureSpec =>
  ({ schemaVersion: FIGURE_SCHEMA_VERSION, kind: 'geometry', caption, axes: { ...GEOMETRY_AXES }, points, functions: [], items, checks });

/**
 * Examples that pass `gateFigure` as they stand (tests/figureNormalize.test.ts). Each shows the rules at work:
 * built from the conditions, drawn at the true sizes, the unknown labelled x, nothing marked that is not given.
 */
export const FIGURE_EXEMPLARS = {
  /** SAS: ∠B and the two sides give the triangle; the height is a foot; the side asked for is drawn at its real length (7) and labelled x. */
  triangle: geometry(
    '삼각형 ABC. 변 AB는 5, 변 BC는 8, 각 B는 60°이고 변 AC는 x. 점 A에서 변 BC에 내린 수선의 발 H',
    [point('B', 'xy', [], [0, 0]), point('C', 'xy', [], [8, 0]), point('A', 'polar', ['B'], [5, 60]), point('H', 'foot', ['A', 'B', 'C'], [])],
    [item('polygon', ['A', 'B', 'C']), item('segment', ['A', 'H']), item('right-angle', ['A', 'H', 'C']), item('angle', ['C', 'B', 'A'], '60°'), item('length', ['A', 'B'], '5'), item('length', ['B', 'C'], '8'), item('length', ['A', 'C'], 'x')],
    [{ type: 'angle', refs: ['C', 'B', 'A'], values: [60] }, { type: 'len', refs: ['A', 'B'], values: [5] }, { type: 'len', refs: ['B', 'C'], values: [8] }, { type: 'perp', refs: ['A', 'H', 'B', 'C'], values: [] }],
  ),
  /** A sector: points on the circle by polar, the arc filled, the centre a dot. */
  sector: geometry(
    '반지름이 6이고 중심각이 60°인 부채꼴 AOB',
    [point('O', 'xy', [], [0, 0], 'dot'), point('B', 'xy', [], [6, 0]), point('A', 'polar', ['O'], [6, 60])],
    [item('arc', ['O', 'A', 'B'], '', 'fill'), item('segment', ['O', 'A']), item('segment', ['O', 'B']), item('angle', ['B', 'O', 'A'], '60°'), item('length', ['O', 'B'], '6')],
    [{ type: 'oncircle', refs: ['O', 'A', 'B'], values: [6] }, { type: 'angle', refs: ['A', 'O', 'B'], values: [60] }],
  ),
  /** A cuboid 4 × 3 × 2 as an oblique projection: the front face true, the back points translated, the three hidden edges dashed, depth at its real length because it carries a number. */
  solid: geometry(
    '직육면체 ABCD-EFGH의 겨냥도. 가로 4, 세로 3, 높이 2',
    [point('E', 'xy', [], [0, 0]), point('F', 'xy', [], [4, 0]), point('B', 'xy', [], [4, 2]), point('A', 'xy', [], [0, 2]),
      point('H', 'polar', ['E'], [3, 35]), point('G', 'translate', ['F', 'E', 'H'], []), point('C', 'translate', ['B', 'E', 'H'], []), point('D', 'translate', ['A', 'E', 'H'], [])],
    [item('polygon', ['E', 'F', 'B', 'A']), item('segment', ['F', 'G']), item('segment', ['B', 'C']), item('segment', ['A', 'D']), item('segment', ['G', 'C']), item('segment', ['C', 'D']),
      item('segment', ['E', 'H'], '', 'dashed'), item('segment', ['H', 'G'], '', 'dashed'), item('segment', ['H', 'D'], '', 'dashed'),
      item('length', ['E', 'F'], '4'), item('length', ['F', 'G'], '3'), item('length', ['F', 'B'], '2')],
    [{ type: 'parallel', refs: ['E', 'H', 'F', 'G'], values: [] }, { type: 'parallel', refs: ['E', 'H', 'A', 'D'], values: [] }],
  ),
  /** A square pyramid: the base a parallelogram (depth halved, no number on it), the apex straight above the centre, the height an auxiliary dashed line. */
  pyramid: geometry(
    '밑면이 정사각형인 사각뿔 O-ABCD의 겨냥도. 밑면의 한 변은 6, 높이 OH는 4',
    [point('A', 'xy', [], [0, 0]), point('B', 'xy', [], [6, 0]), point('C', 'polar', ['B'], [3, 40]), point('D', 'translate', ['A', 'B', 'C'], []),
      point('H', 'intersect', ['A', 'C', 'B', 'D'], [], 'dot'), point('O', 'polar', ['H'], [4, 90])],
    [item('segment', ['A', 'B']), item('segment', ['B', 'C']), item('segment', ['O', 'A']), item('segment', ['O', 'B']), item('segment', ['O', 'C']),
      item('segment', ['A', 'D'], '', 'dashed'), item('segment', ['D', 'C'], '', 'dashed'), item('segment', ['O', 'D'], '', 'dashed'), item('segment', ['O', 'H'], '', 'dashed'),
      item('length', ['A', 'B'], '6'), item('length', ['O', 'H'], '4')],
    [{ type: 'parallel', refs: ['A', 'B', 'D', 'C'], values: [] }, { type: 'ratio', refs: ['A', 'H', 'C'], values: [1, 1] }],
  ),
  /** A parabola: the points made on the graph, a given point read on the axes through guides, the frame holding all of it. */
  parabola: {
    schemaVersion: FIGURE_SCHEMA_VERSION,
    kind: 'graph',
    caption: '이차함수 y=x^2-4x+3의 그래프. x축과 만나는 두 점 A, B와 그래프 위의 점 C. 점 C의 좌표는 축에 적혀 있다',
    axes: { xMin: -1, xMax: 5, yMin: -2, yMax: 5, xStep: 1, yStep: 1, xName: 'x', yName: 'y', equal: false, grid: false },
    points: [point('A', 'on-graph', ['f'], [1], 'dot'), point('B', 'on-graph', ['f'], [3], 'dot'), point('C', 'on-graph', ['f'], [4], 'dot')],
    functions: [{ name: 'f', expr: 'x^2-4*x+3', min: 0, max: 0, style: 'solid', label: 'y=x^2-4x+3' }],
    items: [item('curve', ['f']), item('vguide', ['C'], '4', 'dashed'), item('hguide', ['C'], '3', 'dashed')],
    checks: [{ type: 'ongraph', refs: ['f', 'A', 'B', 'C'], values: [] }],
  },
} satisfies Record<string, FigureSpec>;

/**
 * The same figure without the keys that hold their default (no schemaVersion, no axes for a plane figure, no
 * empty lists, mark none, label = name, text "", style solid, a function's whole-axis range). `gateAiFigure`
 * reads it back to the very same spec; the prompts print examples this way so the model writes less too.
 */
export function terseFigure(spec: FigureSpec): Record<string, unknown> {
  const drop = <T extends Record<string, unknown>>(entry: T, defaults: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(entry).filter(([key, value]) => !(key in defaults && JSON.stringify(defaults[key]) === JSON.stringify(value))));
  return {
    kind: spec.kind,
    caption: spec.caption,
    ...(spec.kind === 'graph' ? { axes: spec.axes } : {}),
    points: spec.points.map((p) => drop(p, { refs: [], values: [], mark: 'none', label: p.name })),
    ...(spec.functions.length ? { functions: spec.functions.map((f) => drop(f, { style: 'solid', label: '', ...(f.min === 0 && f.max === 0 ? { min: 0, max: 0 } : {}) })) } : {}),
    items: spec.items.map((i) => drop(i, { refs: [], values: [], text: '', style: 'solid' })),
    ...(spec.checks.length ? { checks: spec.checks.map((c) => drop(c, { values: [] })) } : {}),
  };
}

const SOLID_WORDS = /직육면체|정육면체|각기둥|삼각기둥|사각기둥|오각기둥|육각기둥|겨냥도|단면|다면체|모서리/;
const PYRAMID_WORDS = /각뿔|삼각뿔|사각뿔|오각뿔|육각뿔|정사면체/;
const GRAPH_WORDS = /그래프|좌표평면|좌표축|[xy]\s*\$?\s*축|포물선|y\s*=|f\s*\(\s*x\s*\)/;
const CIRCLE_WORDS = /부채꼴|반지름|지름|원주각|중심각|접선|(?:^|[^가-힣0-9])원(?:\s*\$?[A-Z]|의|에|과|을|이|은)/;

/**
 * The example or two that fit this problem, so a prompt carries the one it needs instead of all five: a solid for
 * a solid, a graph for a graph, a sector for a circle, the constructed triangle otherwise. With no words to go by
 * (a problem that is only a photo) it is the triangle and the parabola, one of each kind.
 */
export function figureExemplarsFor(q: { stem?: string; box?: ExamBox | null; figureText?: string }): FigureSpec[] {
  const boxItems: unknown[] = Array.isArray(q?.box?.items) ? (q.box?.items ?? []) : [];
  const text = [q?.stem, ...boxItems, q?.figureText].filter((part): part is string => typeof part === 'string').join(' ');
  if (!text.trim()) return [FIGURE_EXEMPLARS.triangle, FIGURE_EXEMPLARS.parabola];
  if (PYRAMID_WORDS.test(text)) return [FIGURE_EXEMPLARS.pyramid];
  if (SOLID_WORDS.test(text)) return [FIGURE_EXEMPLARS.solid];
  if (GRAPH_WORDS.test(text)) return [FIGURE_EXEMPLARS.parabola];
  if (CIRCLE_WORDS.test(text)) return [FIGURE_EXEMPLARS.sector];
  return [FIGURE_EXEMPLARS.triangle];
}

/**
 * The whole block for a prompt: the rules, then the examples as one-line JSON. `bullet` is put before every line
 * (the prompts indent their sub-rules with three spaces and a dash). Examples default to the triangle and the
 * parabola; pass `figureExemplarsFor(problem)` to send only the one that fits.
 */
export function figurePromptBlock(options: { exemplars?: readonly FigureSpec[]; bullet?: string } = {}): string {
  const bullet = options.bullet ?? '   - ';
  const exemplars = options.exemplars ?? [FIGURE_EXEMPLARS.triangle, FIGURE_EXEMPLARS.parabola];
  return [
    ...FIGURE_PROMPT_RULES.map((rule) => `${bullet}${rule}`),
    ...exemplars.map((spec) => `${bullet}예시(${spec.kind}): ${JSON.stringify(terseFigure(spec))}`),
  ].join('\n');
}
