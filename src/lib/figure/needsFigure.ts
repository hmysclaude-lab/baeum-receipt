/**
 * 배움잇다 only: does this problem speak of something that is drawn, and that the figure pipeline can draw?
 *
 * The server used to ask for a figure only when the stem said 그림, 그래프 or 좌표평면, so "삼각형 ABC에서 …" or
 * "밑면의 가로가 3, 세로가 4인 직육면체" came back without one and nobody asked again. This reads the stem, the
 * (가)(나)/<보기> box and the figure described in words.
 *
 * The two mistakes cost differently, and the rules lean accordingly: a false "yes" makes the teacher wait for an AI
 * retry that draws nothing useful; a false "no" loses the figure. So a shape that is named counts (a figure is
 * wanted for it even when the original had none), while words that only often go with figures (넓이, 길이, y=…)
 * count only beside something that is drawn. What the pipeline cannot draw — statistics charts, number lines,
 * Venn and tree diagrams, stacked cubes, round solids — is "no": those stay as words in figureText. A table is
 * "no" too, unless the problem also names a shape (삼각비의 표 beside a right triangle: the triangle is drawn).
 *
 * No look-behind in the patterns (Safari before 16.4 has none; this runs in the browser too).
 */
import type { ExamBox } from '../../types/domain.ts';

export type FigureNeedInput = { stem: string; box?: ExamBox | null; figureText?: string; hasOriginalFigure?: boolean };

/** LaTeX in the stem as the words and signs the patterns below read; things that only look like a cue removed. */
function readable(source: string): string {
  return source
    .replace(/\\{2,}(?=[A-Za-z])/g, '\\')
    // 1000원, 5만 원, 몇 원, x원, $x$원, $a$ 원, (x+500)원, $(x+500)$ 원: money, not a circle
    .replace(/\d[\d,]*\s*\$?\s*(?:만|천|백|십|억)?\s*원|[A-Za-z)]\$?원|[A-Za-z)]\$\s+원(?!\s*[A-Z](?![a-z])|\s*위|의\s*(?:넓이|둘레|중심|반지름|지름|방정식|내부|외부|접선|현|호))|(?:만|천|백|십|억|몇)\s*원/g, ' ')
    .replace(/\\(?:text|mathrm|textrm|mathbf|mathit|operatorname)\s*\{([^{}]*)\}/g, '$1')
    // \overline{AB}, \overline{A'B'}, \overline{A_1 B_2} are segments; \bar{z} (conjugate), \bar{X} (mean), \overline{A} (complement) are not
    .replace(/\\(?:overline|bar)\s*\{([^{}]*)\}/g, (_, body: string) =>
      /^\s*[A-Z](?:''|'|′{1,2}|_\{?\d+\}?|\d)?\s*[A-Z](?:''|'|′{1,2}|_\{?\d+\}?|\d)?\s*$/.test(body) ? ` 선분 ${body} ` : ` ${body} `,
    )
    .replace(/\\(?:widehat|overset\s*\{\s*\\frown\s*\})\s*\{([^{}]*)\}/g, ' 호 $1 ')
    .replace(/\\angle(?![A-Za-z])/g, '∠')
    .replace(/\\(?:triangle|bigtriangleup)(?![A-Za-z])/g, '△')
    .replace(/\\square(?![A-Za-z])/g, '□')
    .replace(/\\parallel(?![A-Za-z])/g, '∥')
    .replace(/\\perp(?![A-Za-z])/g, '⊥')
    .replace(/\^\s*\{?\s*\\circ\s*\}?/g, '°')
    .replace(/[$]/g, ' ')
    // sin 30°, sin^2 30°, sin(-30°), tan(90° - 30°), csc 30°: a value to compute, not an angle in a figure
    .replace(/\\?(?:sin|cos|tan|csc|sec|cot)(?:\s*\^\s*\{?\s*-?\d+\s*\}?)?\s*(?:\(\s*[^()]{0,30}°[^()]{0,30}\)|[-−+]?\s*\d+(?:\.\d+)?\s*°)/g, ' ')
    // 그림 as a picture someone paints, a shadow (그림자), or picture cards (그림 카드), 직선거리 as a distance on a map: not the problem's figure
    .replace(/그림자|그림책|그림물감|그림엽서|그림일기|밑그림|그림\s*카드|그림\s*그리기|그림을\s*그[리렸린]|그림\s*\d+\s*(?:장|점|개|편)|그림\s*(?:대회|전시)|직선\s*거리/g, ' ')
    // 수직선 holds 직선 and 수직 but is a number line: it gets a name of its own
    .replace(/수직선/g, ' ⟦수의선⟧ ')
    .replace(/\s+/g, ' ');
}

/** Figures the pipeline has no way to draw. One of these and the answer is "no" (the figure stays as words). */
const CANNOT_DRAW: readonly RegExp[] = [
  /히스토그램|도수분포|줄기와\s*잎|상자\s*그림|산점도|상관도|상대도수|누적도수/,
  /막대\s*그래프|꺾은선\s*그래프|원\s*그래프|띠\s*그래프|그림\s*그래프/,
  /⟦수의선⟧\s*(?:위|에서|상의|에\s*나타|으로\s*나타|을\s*이용)/,
  /벤\s*다이어그램|수형도|순서도|쌓기나무/,
  /타원/,
];
/** 표 as a word of its own (다음 표는, 표를 완성, 표에서): not 좌표, 표시, 대표, 발표. */
const TABLE = /(?:^|[^가-힣])표(?:[는를에와의로가]|\s|[,.)]|$)/;
/** Round solids need curves the spec does not have; their nets are plane figures and can be drawn. */
const ROUND_SOLID = /원기둥|원뿔|회전체|반구|(?:^|[^가-힣])구(?:의|를|는|가|와|에)\s*(?:겉넓이|부피|반지름|중심|지름|단면)|인\s*구(?:의|를|가|는|와|에|$|[^가-힣])|(?:^|[^가-힣])구\s*(?:모양|\(\s*x|x\s*\^)|좌표공간.*(?:^|[^가-힣])구(?:[의를는가와에]|\s)/;
const NET = /전개도/;
/** How many corners, edges or faces a kind of shape has, or what its angles add up to: a fact about every such shape, not a drawing. */
const COUNTING = /(?:대각선|꼭짓점|모서리|면|변)의\s*개수|[내외]각의\s*크기의\s*합/;
/** …unless it is about one particular figure: its points are named, it has a size, or the problem points at a picture. */
const PARTICULAR = /[A-Z]{2}|점\s*[A-Z]|∠|△|그림|넓이|부피|둘레|길이|높이|반지름/;

/** A shape is named. Any one is enough. */
const SHAPE: readonly RegExp[] = [
  // polygons
  /삼각형|사각형|평행사변형|마름모|사다리꼴|[오육칠팔구십n]각형|십이각형|다각형|△|□\s*[A-Z]/,
  // circles: 원 as a word of its own, and its family
  /(?:^|[^가-힣0-9A-Za-z])원(?:\s*[A-Z](?![a-z])|의|에|과|을|이|은|\s*위|\s*모양)/,
  /반원|사분원|외접원|내접원|동심원|원주각|원주(?!율)|중심각|부채꼴|활꼴|반지름|지름(?!길)|접선|접점|할선|(?:호|현)\s*[A-Z]{2}/,
  // lines and angles
  /직선|선분|반직선|수선|이등분선|대각선|교점|꼭짓점|중점(?!적)|평행|수직|∥|⊥/,
  /∠|(?:^|[^가-힣])각\s*[A-Z](?![a-z])(?!(?:\s*,\s*[A-Z](?![a-z]))*\s*(?:반|모둠|팀|조|학교|학급|상자|주머니|공장|기계|학생|사람|후보|제품|과목|지점|마을|도시|가게|창고))|각의\s*(?:크기|이등분선)|각\s*[a-zα-ω]\s*의\s*크기|내각|외각|맞꼭지각|동위각|엇각|직각|예각|둔각|끼인각|\d\s*°(?!\s*[CF])/,
  // 두 변 is two sides; 두 변수·변량(variates)·변화·변환·변형·변경·변동 are not
  /밑변|빗변|대변|[한두세네]\s*변(?![수화환량형경동])|변의\s*길이|변\s*[A-Z]{2}/,
  // centres and relations between figures
  /(?:^|[^가-힣])(?:외심|내심)|무게중심|닮음|닮은|합동|피타고라스/,
  // the coordinate plane
  /좌표평면|좌표축|[xy]\s*축|포물선|쌍곡선|곡선|둘러싸인/,
  // solids with flat faces, drawn as an oblique projection (정육면체 모양의 주사위 is a die to throw, not a solid to look at)
  /전개도|겨냥도|단면/,
];
const FLAT_SOLID = /직육면체|정육면체|각기둥|각뿔|삼각기둥|사각기둥|오각기둥|육각기둥|삼각뿔|사각뿔|오각뿔|육각뿔|정사면체|정팔면체|다면체/;
/** The problem points at a picture without saying what is in it. */
const PICTURE = /그림|그래프|도형/;
/** A function is written. Alone it is algebra; with one of the words after it, it is about its graph. */
const FUNCTION = /(?:^|[^A-Za-z0-9+\-*/^)])y\s*=|(?:^|[^A-Za-z])[fgh]\s*\(\s*x\s*\)/;
const ABOUT_ITS_GRAPH = /만나|지나|위의\s*점|위에\s*있|접하|접할|좌표|넓이|거리/;

/**
 * True when the problem had a figure, or its words (stem, box, figure text) name something drawn that the
 * pipeline can draw. False for pure algebra and counting, and for figures that can only be kept as words.
 */
export function needsFigure(q: FigureNeedInput): boolean {
  if (q?.hasOriginalFigure) return true;
  const boxItems: unknown[] = Array.isArray(q?.box?.items) ? (q.box?.items ?? []) : [];
  const parts = [q?.stem, ...boxItems, q?.figureText].filter((part): part is string => typeof part === 'string');
  const text = readable(parts.join(' ').slice(0, 20_000));
  if (!text.trim()) return false;
  if (CANNOT_DRAW.some((pattern) => pattern.test(text))) return false;
  if (ROUND_SOLID.test(text) && !NET.test(text)) return false;
  if (COUNTING.test(text) && !PARTICULAR.test(text)) return false;
  if (SHAPE.some((pattern) => pattern.test(text)) || (FLAT_SOLID.test(text) && !/주사위/.test(text))) return true;
  if (TABLE.test(text)) return false;
  return PICTURE.test(text) || (FUNCTION.test(text) && ABOUT_ITS_GRAPH.test(text));
}
