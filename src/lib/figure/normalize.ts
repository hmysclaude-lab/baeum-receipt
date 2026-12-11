/**
 * 배움잇다 only (not one of the figure files shared with ATIMATH): the gate for a figure an AI model wrote.
 *
 * ATIMATH gets a complete spec from its provider's structured output. Our AI calls return free JSON, and a model
 * that has the mathematics right still writes the envelope its own way: a key left out, `{name, x, y}` for a point,
 * `"5"` for 5, `$5\text{cm}$` on a label, `right_angle` for `right-angle`, the figure inside `{figure: …}`. The
 * shared parser refuses every one of these, so figures that were correct never reached the student.
 *
 * Two kinds of repair, both deterministic and data-only (the Worker and the browser run the same code):
 *
 * 1. `normalizeFigureInput` — the form, never a claim. What changes is how something is written; what the figure
 *    says (a length, an angle, a label's text, a point's construction) is left exactly as the model wrote it, for
 *    the gate to check. Whatever cannot be read is left in place so the figure is refused by name: an item type
 *    nobody knows is never dropped (the figure would be drawn without it), and neither is a check of an unknown
 *    type (dropping it would leave a property the model meant to have verified unverified).
 * 2. The frame of a graph — what the picture shows stays, how it is framed changes: the axes are fitted so that
 *    every point is inside and every curve can be seen (`fitFigureAxes`), tick numbers are thinned when labels
 *    have no room. Points, functions, items and checks are never touched. (One label is: a point at the origin
 *    labelled "O" loses the second "O" the axes already print.)
 *
 * `gateAiFigure` = normalise → the strict gate (`gateFigure`, unchanged) → only when the gate refused a graph for
 * its frame alone (axis range, a curve out of sight, labels on each other), the same figure in a fitted frame.
 * A contradiction (a length ratio, an angle, a coordinate, an equation label) is refused exactly as before, and a
 * refusal names what to change so the automatic retry can act on it.
 *
 * Labels that overlap in a plane figure are not repaired: the shared layout places labels greedily at fixed
 * candidate spots, and nothing here can move one without moving a point (see `overlapReasons`).
 */
import {
  FIGURE_CHECK_TYPES,
  FIGURE_ITEM_TYPES,
  FIGURE_KINDS,
  FIGURE_LIMITS,
  FIGURE_MARKS,
  FIGURE_POINT_RULES,
  FIGURE_SCHEMA_VERSION,
  FIGURE_STYLES,
  figureLabel,
  parseFigureSpec,
  type FigureAxes,
  type FigureCheckType,
  type FigureItemType,
  type FigureKind,
  type FigureMark,
  type FigurePointRule,
  type FigureSpec,
  type FigureStyle,
} from './spec.ts';
import { gateFigure, type FigureGateResult } from './gate.ts';
import { layoutFigure, type FigureScene } from './layout.ts';
import { dist, solveFigure, type SolvedFigure } from './solve.ts';
import { constantValue, type Fn } from './expr.ts';
import { equationClaim, readClaim } from './text.ts';

type Obj = Record<string, unknown>;
const L = FIGURE_LIMITS;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasOwn = (o: Obj, key: string) => Object.prototype.hasOwnProperty.call(o, key);
/** The first of these keys the object itself has with a value (inherited keys such as `constructor` never count). */
function pick(o: Obj, keys: readonly string[]): unknown {
  for (const key of keys) if (hasOwn(o, key) && o[key] !== undefined && o[key] !== null) return o[key];
  return undefined;
}
/** Like `pick`, but an empty text or list counts as not written (a model that fills every key writes "" and [] for "nothing"). */
function pickFilled(o: Obj, keys: readonly string[]): unknown {
  let empty: unknown;
  for (const key of keys) {
    const v = hasOwn(o, key) ? o[key] : undefined;
    if (v === undefined || v === null) continue;
    if (v !== '' && !(Array.isArray(v) && v.length === 0)) return v;
    if (empty === undefined) empty = v;
  }
  return empty;
}
const r6 = (n: number) => Math.round(n * 1e6) / 1e6 + 0; // + 0: never −0
const isOneOf = <T extends string>(options: readonly T[], v: unknown): v is T => typeof v === 'string' && (options as readonly string[]).includes(v);

/* ───────────────────────── numbers ───────────────────────── */

const PLAIN_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

/**
 * A number, or text that is exactly one ("5", "−3", "2.5", "3/2", "2√3", "\frac{1}{2}", "\frac{\sqrt{3}}{2}",
 * "π/3", "40°", "3²"). Anything with another letter in it (x, 5cm, e) is not read: undefined.
 */
function readNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string' || v.length > 60) return undefined;
  let s = v.replace(/\$/g, '').replace(/[−–—]/g, '-').replace(/\s+/g, '');
  if (!s) return undefined;
  if (PLAIN_NUMBER.test(s)) return Number(s);
  s = s.replace(/\\{2,}(?=[A-Za-z])/g, '\\');
  // Inside out: a root or a fraction whose braces hold no other braces, again until none is left (\frac{\sqrt{3}}{2}).
  for (let round = 0; round < 4; round++) {
    const before = s;
    s = s.replace(/\\sqrt\{([^{}]+)\}/g, 'sqrt($1)').replace(/\\[dt]?frac\{([^{}]+)\}\{([^{}]+)\}/g, '(($1)/($2))');
    if (s === before) break;
  }
  s = s
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/√\(/g, 'sqrt(')
    .replace(/√(\d+(?:\.\d+)?)/g, 'sqrt($1)')
    .replace(/\\pi(?![A-Za-z])|π/g, 'pi')
    .replace(/\\(?:times|cdot)(?![A-Za-z])/g, '*')
    .replace(/(?:\^\{?\\circ\}?|°|도)$/, '');
  if (!/\d|pi/.test(s) || /[A-Za-z]/.test(s.replace(/sqrt|pi/g, ''))) return undefined;
  const value = constantValue(s);
  return value === null ? undefined : value;
}

/** Lists far longer than the spec allows are not read entry by entry: they are refused for their length anyway. */
const TOO_LONG = 64;

/** A list of numbers. What cannot be read stays as it was, so the refusal says which entry is wrong. */
function numberList(v: unknown): unknown {
  if (v === undefined || v === null || v === '') return [];
  if (Array.isArray(v)) return v.length > TOO_LONG ? v : v.map((entry) => readNumber(entry) ?? entry);
  const one = readNumber(v);
  return one === undefined ? v : [one];
}

const readBoolean = (v: unknown, fallback: boolean): unknown => {
  if (v === undefined || v === null || v === '') return fallback;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return v;
};

/* ───────────────────────── names ───────────────────────── */

/** The parser's own rules for names (spec.ts keeps them private): a point is A, B1, A', A''; a function is one lower-case letter. */
const POINT_NAME = /^(?:[A-Z][0-9']?|[A-Z]'')$/, FN_NAME = /^[a-hk-z]$/;

/** One name in the spec's spelling: "A′" → "A'", "A_1" / "A_{1}" → "A1", "$P$" / "\mathrm{P}" → "P", "f(x)" → "f". */
function fixName(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const s = v
    .replace(/\$/g, '')
    .replace(/\\(?:mathrm|text|rm)\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\prime(?![A-Za-z])/g, "'")
    .replace(/[′’‘ʹ´`]/g, "'")
    .replace(/[″”"]/g, "''")
    .replace(/\^\{?('+)\}?/g, '$1')
    .replace(/_\{?(\d)\}?/g, '$1')
    .replace(/[{}\s]/g, '');
  return /^[a-hk-z]\(x\)$/.test(s) ? s[0] : s;
}
const POINT_TOKEN = /[A-Z](?:''|[0-9']|′{1,2})?/g;
const stripLatexRefSyntax = (text: string) =>
  text
    .replace(/\\{2,}(?=[A-Za-z])/g, '\\')
    .replace(/\\(?:overline|bar|triangle|angle|square)\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\(?:triangle|angle|square)(?![A-Za-z])/g, ' ');
/** "ABC" → A, B, C when the text is nothing but point names; otherwise the text as one name. */
function splitNames(text: string): unknown[] {
  const cleaned = stripLatexRefSyntax(text);
  const s = cleaned.replace(/[$\s∠△□]/g, '');
  const tokens = s.match(POINT_TOKEN);
  return tokens && tokens.length > 1 && tokens.join('').length === s.length ? tokens.map(fixName) : [fixName(cleaned)];
}
/** A list of names: an array, "AB" or "A, B". */
function nameList(v: unknown): unknown {
  if (v === undefined || v === null || v === '') return [];
  if (typeof v === 'string') return v.length > 4 * TOO_LONG ? [v] : stripLatexRefSyntax(v).split(/[\s,;·]+/).filter(Boolean).flatMap(splitNames);
  return Array.isArray(v) && v.length <= TOO_LONG ? v.flatMap((entry) => (typeof entry === 'string' && entry.length <= 4 * TOO_LONG ? splitNames(entry) : [entry])) : v;
}

/* ───────────────────────── label text: LaTeX → the plain notation of figure labels ───────────────────────── */

const FONT_WRAPPER = /\\(?:text|mathrm|textrm|mathit|mathbf|mathsf|textbf|textit|operatorname|mbox|boldsymbol)\s*\{([^{}]*)\}/g;
/** Backslash words written as the symbol itself. The first row is what the label reader would turn into the same symbols. */
const SYMBOLS: Readonly<Record<string, string>> = {
  circ: '°', degree: '°', angle: '∠', triangle: '△', pi: 'π', theta: 'θ', alpha: 'α', beta: 'β', gamma: 'γ', perp: '⊥', parallel: '∥', cdot: '·', times: '×', prime: '′', square: '□',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', lt: '＜', gt: '＞', pm: '±', div: '÷', approx: '≈', sim: '∼', infty: '∞', ell: 'ℓ', deg: '°',
  delta: 'δ', lambda: 'λ', mu: 'μ', phi: 'φ', omega: 'ω', sigma: 'σ', Delta: 'Δ', to: '→', rightarrow: '→', ldots: '…', cdots: '…',
  // 합동 is △ABC ≡ △DEF in Korean textbooks; LaTeX writes it \equiv or \cong. Each is kept as the sign written.
  equiv: '≡', cong: '≅', therefore: '∴', because: '∵', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', cup: '∪', cap: '∩',
  emptyset: '∅', varnothing: '∅', mp: '∓', Rightarrow: '⇒', Leftrightarrow: '⇔', implies: '⇒', iff: '⇔', bullet: '•',
  epsilon: 'ε', varepsilon: 'ε', varphi: 'φ', rho: 'ρ', tau: 'τ', eta: 'η', Gamma: 'Γ', Theta: 'Θ', Lambda: 'Λ', Sigma: 'Σ', Phi: 'Φ', Omega: 'Ω',
  // Operator names are plain words in a label: \sin x → sin x, \log_2 x → log_2 x.
  sin: 'sin', cos: 'cos', tan: 'tan', log: 'log', ln: 'ln', exp: 'exp', lim: 'lim', max: 'max', min: 'min',
};
const UNIT_AHEAD = /^(?:cm|mm|km|m|kg|g|mL|L|°|도|배|%)(?![A-Za-z])/;
const atomic = (s: string) => /^(?:\d+(?:\.\d+)?|[A-Za-zα-ωπθ]|√\d+(?:\.\d+)?|√[A-Za-z])$/.test(s);
const grouped = (s: string) => (atomic(s.trim()) ? s.trim() : `(${s.trim()})`);
/** A digit right before a fraction (2\frac{1}{3}) makes it a mixed number to one reader and a product to another: not guessed. */
const afterDigit = (all: string, at: number) => /\d\s*$/.test(all.slice(0, at));

/** `\frac{a}{b}` and `\frac12` → `a/b`, with brackets wherever the plain form could be read another way (`1/(2x)`, `(1/2)x`, `(3/2)^2`, `1/(1/2)`, `2^(1/2)`). */
function formatFraction(whole: string, a: string, b: string, at: number, all: string): string {
  if (afterDigit(all, at)) return whole;
  const before = all.slice(0, at).replace(/\s+$/, '');
  const after = all.slice(at + whole.length).replace(/^\s+/, '');
  const body = `${grouped(a)}/${grouped(b)}`;
  const beforeNeedsParens = /[A-Za-zα-ωπθ)/÷^]$/.test(before);
  if (UNIT_AHEAD.test(after)) return beforeNeedsParens ? `(${body}) ` : `${body} `;
  return beforeNeedsParens || /^[A-Za-zα-ωπθ√(∠\\^/÷]/.test(after) ? `(${body})` : body;
}
function rewriteFractions(s: string): string {
  return s
    .replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, formatFraction)
    .replace(/\\[dt]?frac\s*(\d)\s*(\d)/g, formatFraction);
}
const ROOT_SIGNS: Readonly<Record<string, string>> = { '': '√', '2': '√', '3': '∛', '4': '∜' };
const rootOf = (body: string, sign = '√') => (/^(?:\d+(?:\.\d+)?|[A-Za-zα-ωπθ])$/.test(body.trim()) ? `${sign}${body.trim()}` : `${sign}(${body.trim()})`);

/** Braces that only group (`{AB}`) are dropped; the ones a script or an overline needs (`^{n+1}`, `\overline{AB}`) and any without a partner stay. */
function dropGroupingBraces(s: string): string {
  const drop = new Set<number>(), open: { at: number; structural: boolean }[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{') open.push({ at: i, structural: s[i - 1] === '^' || s[i - 1] === '_' || s.endsWith('\\overline', i) });
    else if (s[i] === '}') { const o = open.pop(); if (o && !o.structural) drop.add(o.at).add(i); }
  }
  let out = '';
  for (let i = 0; i < s.length; i++) if (!drop.has(i)) out += s[i];
  return out;
}

/** One pass of `sanitizeFigureLabel`; null when a command with no plain form is left. */
function plainLabel(source: string): string | null {
  let s = source
    .replace(/([A-Za-z0-9′'])"/g, "$1''")
    .replace(/["`]/g, '')
    .replace(/[\u0000-\u001f\u007f\u0085\u00a0\u200b\u2028\u2029]/g, ' ')
    .replace(/\\{2,}(?=[A-Za-z])/g, '\\')
    .replace(/\$/g, '')
    .replace(/\\[()[\]]/g, '')
    .replace(/\\(?:left|right|bigl|bigr|big|Big|displaystyle|textstyle)(?![A-Za-z])/g, '')
    .replace(/\\(?:quad|qquad)(?![A-Za-z])|\\[,;: ]/g, ' ')
    .replace(/\\!/g, '');
  for (let round = 0; round < 8; round++) {
    const before = s;
    s = s
      .replace(FONT_WRAPPER, '$1')
      .replace(/\{\s*\\(?:rm|bf|it)\s+([^{}]*)\}/g, '$1')
      .replace(/\\bar\s*\{([^{}]*)\}/g, '\\overline{$1}')
      .replace(/\\sqrt\s*(?:\[\s*([234])\s*\])?\s*\{([^{}]*)\}/g, (_, index: string | undefined, body: string) => rootOf(body, ROOT_SIGNS[index ?? '']));
    s = rewriteFractions(s)
      .replace(/\\sqrt\s*(\d+(?:\.\d+)?|[A-Za-z])/g, '√$1');
    if (s === before) break;
  }
  s = s
    .replace(/(\d)\s*\^\s*\{?\s*o\s*\}?(?![A-Za-z0-9])/g, '$1°')
    .replace(/\^\s*\{\s*(?:\\circ|\\degree|°)\s*\}|\^\s*(?:\\circ|\\degree)(?![A-Za-z])|[º˚]/g, '°')
    .replace(/(?:\^\s*)+°/g, '°')
    .replace(/\\([A-Za-z]+)/g, (whole, word: string) => (word === 'overline' ? whole : hasOwn(SYMBOLS, word) ? SYMBOLS[word] : whole))
    .replace(/\\([%#_{}])/g, '$1')
    .replace(/\\\\(?![A-Za-z])/g, ' ')
    .replace(/([\^_])\{\s*([-−]?\d+|[^{}\s\\])\s*\}(?!\d)/g, '$1$2');
  if (/\\(?!overline\{)/.test(s)) return null;
  s = dropGroupingBraces(s).replace(/([∠△])\s+(?=[A-Za-z])/g, '$1');
  // 0<x<2 and a>=1 are inequalities, written with signs the parser lets through; <b>…</b> is markup and stays refused.
  if (!/<\/?[A-Za-z!][^<>]*>/.test(s)) s = s.replace(/<=/g, '≤').replace(/>=/g, '≥').replace(/</g, '＜').replace(/>/g, '＞');
  return s.replace(/\s{2,}/g, ' ').trim();
}

/**
 * A label in the plain notation figure labels use (x^2, a_1, 40°, √2, 3/2, ∠ABC, \overline{AB}): `$…$` and LaTeX
 * commands rewritten, the text itself kept. Idempotent (the rewriting is repeated until nothing changes). A label
 * that still holds a command with no plain form (\vec, \sqrt[5], 2\frac{1}{3}) is returned exactly as it was
 * written, and markup is left in, for the parser to refuse: guessing or cutting would change what it says.
 */
export function sanitizeFigureLabel(value: unknown, max: number = L.labelChars): unknown {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : value;
  // Far longer than any label can be once it is plain (LaTeX takes room, but not forty times): not read.
  if (typeof value !== 'string' || value.length > 40 * Math.min(max, 100)) return value;
  let s = value;
  for (let round = 0; round < 6; round++) {
    const next = plainLabel(s);
    if (next === null) return value;
    if (next === s) break;
    s = next;
  }
  if (s.length > max) {
    // Too long: only the spaces around signs are taken out. The words stay.
    const tight = s.replace(/\s*([=+\-−×·÷/:,()≤≥＜＞])\s*/g, '$1');
    if (tight.length <= max) s = tight;
  }
  return s;
}

/** A function's rule in the expression grammar: "y = \frac{1}{2}x^{2}" → "((1)/(2))x^(2)", "x**2" → "x^2", "|x|" → "abs(x)". */
function fixExpr(v: unknown): unknown {
  if (typeof v !== 'string' || v.length > 1000) return v;
  let s = v
    .replace(/\\{2,}(?=[A-Za-z])/g, '\\')
    .replace(/\$/g, '')
    .replace(/[−–—]/g, '-')
    .trim()
    .replace(/^(?:(?:y|[a-hk-z]\s*\(\s*x\s*\))\s*=\s*)+/, '')
    .replace(/\\(?:left|right|displaystyle)(?![A-Za-z])/g, '')
    .replace(/\\[,;:! ]/g, '');
  for (let round = 0; round < 8; round++) {
    const before = s;
    s = s
      .replace(FONT_WRAPPER, '$1')
      .replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '(($1)/($2))')
      .replace(/\\[dt]?frac\s*(\d)\s*(\d)/g, (whole: string, a: string, b: string, at: number, all: string) => (afterDigit(all, at) ? whole : `((${a})/(${b}))`))
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, 'sqrt($1)');
    if (s === before) break;
  }
  return s
    .replace(/\\(sin|cos|tan|ln|log|exp|pi|sqrt)(?![A-Za-z])/g, '$1')
    .replace(/(^|[^A-Za-z])(sin|cos|tan|ln|log)\s+(-?(?:\d+(?:\.\d+)?\*?)?x|-?\d+(?:\.\d+)?(?:\*?(?:pi|π))?|-?(?:pi|π))(?![A-Za-z0-9_(^_])/g, '$1$2($3)')
    .replace(/\\(?:cdot|times)(?![A-Za-z])/g, '*')
    .replace(/\\div(?![A-Za-z])/g, '/')
    .replace(/\*\*/g, '^')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/√\s*(\d+(?:\.\d+)?|x)/g, 'sqrt($1)')
    .replace(/√\s*\(/g, 'sqrt(')
    .replace(/\|([^|]+)\|/g, 'abs($1)')
    .trim();
}

/* ───────────────────────── enum spellings ───────────────────────── */

const kebab = (v: string) => v.trim().replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[_\s]+/g, '-').replace(/-+/g, '-');
/**
 * The schema's spelling of a word: case, `_`, spaces and hyphens do not matter (right_angle, rightAngle, RightAngle),
 * and a few other names for the very same thing are known. Anything else is returned as it is, to be refused.
 */
function spell<T extends string>(v: unknown, options: readonly T[], aliases: Readonly<Record<string, T>>): unknown {
  if (typeof v !== 'string') return v;
  const s = kebab(v), flat = s.replace(/-/g, '');
  return options.find((o) => o === s) ?? options.find((o) => o.replace(/-/g, '') === flat) ?? (hasOwn(aliases, flat) ? aliases[flat] : v);
}

// Only other names of the same thing with the same refs and values. A word that could mean a different
// construction ("ratio", "on-segment", "angle") is not here: the wrong point would be drawn.
const RULE_ALIASES: Readonly<Record<string, FigurePointRule>> = {
  point: 'xy', coord: 'xy', coordinate: 'xy', coordinates: 'xy', mid: 'midpoint', perpendicularfoot: 'foot', projection: 'foot',
  intersection: 'intersect', circumcentre: 'circumcenter', incentre: 'incenter', rotation: 'rotate', reflection: 'reflect', translation: 'translate',
};
const MARK_ALIASES: Readonly<Record<string, FigureMark>> = {
  filled: 'dot', closed: 'dot', point: 'dot', filleddot: 'dot', soliddot: 'dot', closeddot: 'dot', filledcircle: 'dot', solidcircle: 'dot',
  hollow: 'open', empty: 'open', opendot: 'open', opencircle: 'open', hollowdot: 'open', emptydot: 'open', hollowcircle: 'open', emptycircle: 'open',
};
const ITEM_ALIASES: Readonly<Record<string, FigureItemType>> = {
  rightanglemark: 'right-angle', tick: 'ticks', tickmark: 'ticks', tickmarks: 'ticks', equalmark: 'ticks', lengthlabel: 'length', anglemark: 'angle',
  parallelmark: 'parallel', parallelmarks: 'parallel', linesegment: 'segment', edge: 'segment', side: 'segment', chord: 'segment',
  graph: 'curve', function: 'curve', plot: 'curve', halfline: 'ray', horizontalline: 'hline', verticalline: 'vline', note: 'text',
};
/** A polygon written by its name and the right number of corners: the item draws the outline; the name itself is not on the figure. */
const POLYGON_WORDS: Readonly<Record<string, number>> = { triangle: 3, quadrilateral: 4, rectangle: 4, square: 4, parallelogram: 4, rhombus: 4, trapezoid: 4, pentagon: 5, hexagon: 6 };
const STYLE_ALIASES: Readonly<Record<string, FigureStyle>> = {
  normal: 'solid', plain: 'solid', line: 'solid', dash: 'dashed', dashes: 'dashed', dotted: 'dashed', dot: 'dashed', hidden: 'dashed', auxiliary: 'dashed',
  filled: 'fill', shade: 'fill', shaded: 'fill',
};
// A check is only renamed to the type that tests the very same claim with the same refs.
const CHECK_ALIASES: Readonly<Record<string, FigureCheckType>> = {
  length: 'len', distance: 'len', perpendicular: 'perp', rightangle: 'perp', equallength: 'equal', samelength: 'equal', colinear: 'collinear', oncurve: 'ongraph',
};
const KIND_ALIASES: Readonly<Record<string, FigureKind>> = { geo: 'geometry', euclidean: 'geometry', plane: 'geometry', solid: 'geometry', coordinate: 'graph', coordinateplane: 'graph', function: 'graph', plot: 'graph' };

/* ───────────────────────── parts ───────────────────────── */

function normalizePoint(raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  const name = fixName(pick(raw, ['name', 'id']));
  let rule = spell(pick(raw, ['rule', 'type']), FIGURE_POINT_RULES, RULE_ALIASES);
  let refs = nameList(pick(raw, ['refs', 'ref']));
  if (rule === 'on-graph' && Array.isArray(refs) && !refs.length) {
    const fnRef = pickFilled(raw, ['function', 'fn']);
    if (fnRef !== undefined) refs = nameList(fnRef);
  }
  let values = pickFilled(raw, ['values', 'value', 'coords', 'coordinates']);
  if ((values === undefined || (Array.isArray(values) && !values.length)) && hasOwn(raw, 'x') && hasOwn(raw, 'y')) values = [raw.x, raw.y];
  else if (rule === 'on-graph' && (values === undefined || (Array.isArray(values) && !values.length)) && hasOwn(raw, 'x')) values = [raw.x];
  const valueList = numberList(values);
  // Two numbers and no other point to build from can only be coordinates.
  if (rule === undefined && Array.isArray(valueList) && valueList.length === 2 && Array.isArray(refs) && refs.length === 0) rule = 'xy';
  const rawMark = pick(raw, ['mark']);
  const mark = rawMark === true ? 'dot' : rawMark === false || rawMark === undefined || rawMark === '' ? 'none' : spell(rawMark, FIGURE_MARKS, MARK_ALIASES);
  // No label written = the point shows its name (the rule the prompts give); an explicit null or "" hides it.
  const label = sanitizeFigureLabel(hasOwn(raw, 'label') ? raw.label : typeof name === 'string' ? name : '', L.labelChars);
  return { name, rule, refs, values: valueList, mark, label };
}

/** In a function's own equation label (`y=sin x`, `f(x)=cos x`), wrap a bare single-term trig/log argument so `gateFigure` can parse it. */
function fixFunctionLabel(v: unknown): unknown {
  const s = sanitizeFigureLabel(v, L.labelChars);
  if (typeof s !== 'string' || !/^(?:y|[a-hk-z]\s*\(\s*x\s*\))\s*=/.test(s)) return s;
  const out = s.replace(/(^|[^A-Za-z])(sin|cos|tan|ln|log)\s+(-?(?:\d+(?:\.\d+)?\*?)?x|-?\d+(?:\.\d+)?(?:\*?(?:pi|π))?|-?(?:pi|π))(?![A-Za-z0-9_(^_])/g, '$1$2($3)');
  if (out.length > L.labelChars) {
    const tight = out.replace(/\s*([=+\-−×·÷/:,()≤≥＜＞])\s*/g, '$1');
    if (tight.length <= L.labelChars) return tight;
  }
  return out;
}

function normalizeFunction(raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  const domain = pick(raw, ['domain']);
  let min = pick(raw, ['min', 'xMin', 'from']), max = pick(raw, ['max', 'xMax', 'to']);
  if (Array.isArray(domain) && domain.length === 2) { min = min ?? domain[0] ?? undefined; max = max ?? domain[1] ?? undefined; }
  // No range = the whole axis (min = max). One end only = from there to the edge of the plot.
  let lo: unknown = min === undefined ? (max === undefined ? 0 : -L.coordinate) : readNumber(min) ?? min;
  let hi: unknown = max === undefined ? (min === undefined ? 0 : L.coordinate) : readNumber(max) ?? max;
  if (typeof lo === 'number' && typeof hi === 'number' && lo > hi) [lo, hi] = [hi, lo];
  const style = raw.dashed === true ? 'dashed' : pick(raw, ['style']);
  return {
    name: fixName(pick(raw, ['name', 'id'])),
    expr: fixExpr(pick(raw, ['expr', 'expression', 'formula'])),
    min: lo,
    max: hi,
    style: style === undefined || style === '' ? 'solid' : spell(style, ['solid', 'dashed'] as const, STYLE_ALIASES as Record<string, 'solid' | 'dashed'>),
    label: fixFunctionLabel(pick(raw, ['label'])),
  };
}

/** Item types whose `text` is drawn. On the others a text draws nothing, so it is not part of the figure. */
const TEXT_ITEMS: ReadonlySet<string> = new Set(['line', 'ray', 'angle', 'length', 'text', 'vguide', 'hguide', 'hline', 'vline']);
const FILLABLE: ReadonlySet<string> = new Set(['polygon', 'circle', 'arc']);

/**
 * An item's refs as a model may write them: `refs` (or `points`, `vertices`), `from`/`to` for a segment, the
 * `vertex` of an angle between its two other points, `center` (and the point it goes `through`) for a circle,
 * `function` for a curve.
 */
function itemRefs(raw: Obj): unknown {
  const written = pickFilled(raw, ['refs', 'ref', 'points', 'vertices', 'point']), vertex = pick(raw, ['vertex']);
  const between = (list: unknown): unknown => (Array.isArray(list) && list.length === 2 && typeof vertex === 'string' ? [list[0], fixName(vertex), list[1]] : list);
  if (written !== undefined && written !== '' && !(Array.isArray(written) && !written.length)) return between(nameList(written));
  const from = pick(raw, ['from', 'start']), to = pick(raw, ['to', 'end']);
  if (typeof from === 'string' && typeof to === 'string') return between(nameList([from, to]));
  const center = pick(raw, ['center', 'centre']), through = pick(raw, ['through']);
  if (center !== undefined) return nameList(typeof center === 'string' && typeof through === 'string' ? [center, through] : center);
  return nameList(pickFilled(raw, ['function', 'fn']) ?? written);
}

function normalizeItem(raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  const rawType = pick(raw, ['type', 'kind']);
  const refs = itemRefs(raw);
  let type = spell(rawType, FIGURE_ITEM_TYPES, ITEM_ALIASES);
  const word = typeof type === 'string' ? kebab(type).replace(/-/g, '') : '';
  if (hasOwn(POLYGON_WORDS, word) && Array.isArray(refs) && refs.length === POLYGON_WORDS[word]) type = 'polygon';
  const valueKeys = type === 'circle' ? ['values', 'value', 'radius'] : type === 'hline' ? ['values', 'value', 'y'] : type === 'vline' ? ['values', 'value', 'x'] : ['values', 'value'];
  let values = numberList(pickFilled(raw, valueKeys));
  let text = pickFilled(raw, ['text', 'label']);
  // A length item exists to print its text; a number written under `values` is that text.
  if (type === 'length' && (text === undefined || text === '') && Array.isArray(values) && values.length === 1 && typeof values[0] === 'number') { text = values[0]; values = []; }
  const rawStyle = pick(raw, ['style']);
  const style = (raw.fill === true || raw.filled === true) && FILLABLE.has(String(type)) ? 'fill'
    : raw.dashed === true ? 'dashed'
    : rawStyle === undefined || rawStyle === '' ? 'solid'
    : spell(rawStyle, FIGURE_STYLES, STYLE_ALIASES);
  return { type, refs, values, text: isOneOf(FIGURE_ITEM_TYPES, type) && !TEXT_ITEMS.has(type) ? '' : sanitizeFigureLabel(text, L.textChars), style };
}

function normalizeCheck(raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  const type = spell(pick(raw, ['type', 'kind']), FIGURE_CHECK_TYPES, CHECK_ALIASES);
  let values = numberList(pick(raw, ['values', 'value']));
  // "On the circle" with no radius is the spec's r = 0: all at the same distance from the centre.
  if (type === 'oncircle' && Array.isArray(values) && values.length === 0) values = [0];
  return { type, refs: nameList(pick(raw, ['refs', 'ref', 'points'])), values };
}

/* ───────────────────────── axes as written ───────────────────────── */

const GEOMETRY_AXES: FigureAxes = { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false };
/** The window used only so that the parser can read the rest of a graph whose own axes are missing. */
const NEUTRAL_AXES: FigureAxes = { xMin: -5, xMax: 5, yMin: -5, yMax: 5, xStep: 1, yStep: 1, xName: 'x', yName: 'y', equal: false, grid: false };

/** A tidy tick step (1, 2 or 5 × 10^k) giving at most eight intervals; whole numbers when the data are whole numbers. */
function tidyStep(span: number, wholeNumbers = false): number {
  if (!(span > 0) || !Number.isFinite(span)) return 1;
  const raw = span / 8, power = Math.pow(10, Math.floor(Math.log10(raw))), m = raw / power;
  const step = (m <= 1 + 1e-9 ? 1 : m <= 2 + 1e-9 ? 2 : m <= 5 + 1e-9 ? 5 : 10) * power;
  return r6(wholeNumbers ? Math.max(1, step) : step);
}

type ReadAxes = { axes: Obj; ranged: boolean; stepGiven: { x: boolean; y: boolean } };
/** A graph's axes as written: `{xMin…}`, `{x: [min, max]}`, `{xRange: […]}`, any letter case, numbers as text. */
function readGraphAxes(raw: unknown): ReadAxes {
  const a: Obj = {};
  if (isObj(raw)) for (const key of Object.keys(raw)) a[key.toLowerCase().replace(/[^a-z0-9]/g, '')] = raw[key];
  const bound = (v: unknown): unknown => (v === undefined || v === null || v === '' ? undefined : readNumber(v) ?? v);
  const range = (k: 'x' | 'y'): [unknown, unknown] => {
    const pair = pick(a, [k, `${k}range`]);
    const [first, second] = Array.isArray(pair) && pair.length === 2 ? pair : [undefined, undefined];
    let lo = bound(pick(a, [`${k}min`]) ?? first), hi = bound(pick(a, [`${k}max`]) ?? second);
    if (typeof lo === 'number' && typeof hi === 'number' && lo > hi) [lo, hi] = [hi, lo];
    return [lo, hi];
  };
  const [xMin, xMax] = range('x'), [yMin, yMax] = range('y');
  const ranged = [xMin, xMax, yMin, yMax].every((v) => typeof v === 'number') && (xMin as number) < (xMax as number) && (yMin as number) < (yMax as number);
  const step = (k: 'x' | 'y'): { value: unknown; given: boolean } => {
    const v = pick(a, [`${k}step`, 'step']);
    if (v === undefined || v === '') return { value: 1, given: false };
    const n = readNumber(v);
    return { value: n === undefined ? v : Math.abs(n), given: true };
  };
  const name = (k: 'x' | 'y') => {
    const v = pick(a, [`${k}name`, `${k}label`]);
    return v === undefined ? k : sanitizeFigureLabel(v, 4);
  };
  const xStep = step('x'), yStep = step('y');
  return {
    axes: { xMin, xMax, yMin, yMax, xStep: xStep.value, yStep: yStep.value, xName: name('x'), yName: name('y'), equal: readBoolean(a.equal, false), grid: readBoolean(a.grid, false) },
    ranged,
    stepGiven: { x: xStep.given, y: yStep.given },
  };
}

/* ───────────────────────── the whole figure ───────────────────────── */

const WRAPPERS = ['figure', 'spec', 'figureSpec', 'figure_spec', 'data', 'result'];
const looksLikeFigure = (o: Obj) => hasOwn(o, 'points') || hasOwn(o, 'items');

/** The figure object itself: out of a JSON string (with or without a code fence), a one-element list, or `{figure: …}`. */
function unwrap(raw: unknown, depth = 0): unknown {
  if (depth > 4) return raw;
  if (typeof raw === 'string') {
    const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
    if (text.length > 200_000 || !/^[{[]/.test(text)) return raw;
    try { return unwrap(JSON.parse(text), depth + 1); } catch { return raw; }
  }
  if (Array.isArray(raw)) return raw.length === 1 ? unwrap(raw[0], depth + 1) : raw;
  if (!isObj(raw) || looksLikeFigure(raw)) return raw;
  for (const key of WRAPPERS) {
    const inner = hasOwn(raw, key) ? unwrap(raw[key], depth + 1) : undefined;
    if (isObj(inner) && looksLikeFigure(inner)) return inner;
  }
  const figures = hasOwn(raw, 'figures') ? raw.figures : undefined;
  if (Array.isArray(figures) && figures.length === 1) return unwrap(figures[0], depth + 1);
  return raw;
}

/** Entries written twice, word for word, are kept once (a second copy draws nothing new, and a point may be defined once). */
function withoutRepeats(list: unknown[]): unknown[] {
  const seen = new Set<string>();
  return list.filter((entry) => {
    if (!isObj(entry)) return true;
    const key = JSON.stringify(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const GRAPH_ONLY_ITEMS: ReadonlySet<string> = new Set(['curve', 'vguide', 'hguide', 'hline', 'vline', 'area']);

/** Alternative text for a figure that came with none: what kind of figure it is, from its own outline. Never empty. */
function defaultCaption(kind: unknown, items: unknown[]): string {
  if (kind === 'graph') return items.some((i) => isObj(i) && i.type === 'curve') ? '좌표평면 위의 그래프 그림' : '좌표평면 그림';
  const polygon = items.find((i) => isObj(i) && i.type === 'polygon' && Array.isArray(i.refs) && i.refs.length >= 3 && i.refs.every((r) => typeof r === 'string' && POINT_NAME.test(r)));
  if (!isObj(polygon)) return '도형 그림';
  const refs = polygon.refs as string[];
  return `${refs.length === 3 ? '삼각형' : refs.length === 4 ? '사각형' : '다각형'} ${refs.join('')} 그림`;
}

type Normalized = { value: unknown; figure: boolean; fittedAxes: boolean };

function normalizeAll(input: unknown): Normalized {
  const raw = unwrap(input);
  // Not a figure at all: handed back exactly as it came.
  if (!isObj(raw) || !(looksLikeFigure(raw) || hasOwn(raw, 'functions'))) return { value: input, figure: false, fittedAxes: false };
  const list = (keys: readonly string[], each: (entry: unknown) => unknown): unknown => {
    const value = pick(raw, keys);
    return Array.isArray(value) && value.length <= TOO_LONG ? withoutRepeats(value.map(each)) : value ?? [];
  };
  const points = list(['points'], normalizePoint), items = list(['items', 'elements'], normalizeItem), checks = list(['checks'], normalizeCheck);
  let functions = list(['functions'], normalizeFunction);

  // kind: what is written; when it is missing, what the figure holds. Parts that exist only in a graph (a curve,
  // an axis guide, a point on a graph) make it one even under "geometry": the gate would refuse them there.
  const itemList = Array.isArray(items) ? items : [], pointList = Array.isArray(points) ? points : [];
  const graphParts = itemList.some((i) => isObj(i) && GRAPH_ONLY_ITEMS.has(String(i.type))) || pointList.some((p) => isObj(p) && p.rule === 'on-graph');
  const read = readGraphAxes(raw.axes);
  // A `kind` that is no spelling of one is refused by name; a `type` is read as the kind only when it spells one
  // ({type: "figure"} or {type: "ati-figure/1"} says what the object is, not which kind of figure).
  const typed = spell(pick(raw, ['type']), FIGURE_KINDS, KIND_ALIASES);
  let kind = hasOwn(raw, 'kind') && raw.kind !== null ? spell(raw.kind, FIGURE_KINDS, KIND_ALIASES) : isOneOf(FIGURE_KINDS, typed) ? typed : undefined;
  if (kind === undefined || kind === '') kind = graphParts || (Array.isArray(functions) && functions.length > 0) || read.ranged ? 'graph' : 'geometry';
  else if (kind === 'geometry' && graphParts) kind = 'graph';
  // Functions that nothing draws or uses cannot stay in a plane figure: they are left out instead of refusing it.
  if (kind === 'geometry' && Array.isArray(functions)) functions = [];

  let caption = sanitizeFigureLabel(pick(raw, ['caption', 'alt', 'description', 'title']), 100_000);
  if (typeof caption === 'string') {
    if (!caption) caption = defaultCaption(kind, itemList);
    else if (caption.length > L.captionChars) caption = `${caption.slice(0, L.captionChars - 1).trimEnd()}…`;
  }
  const version = raw.schemaVersion;
  const schemaVersion = version === undefined || version === null || version === '' || version === 1 || (typeof version === 'string' && /^(?:ati[-_ ]?figure[/\-_ ]?)?1(?:\.0)?$/i.test(version.trim())) ? FIGURE_SCHEMA_VERSION : version;

  const value: Obj = { schemaVersion, kind, caption, axes: kind === 'graph' ? read.axes : { ...GEOMETRY_AXES }, points, functions, items, checks };
  if (kind !== 'graph') return { value, figure: true, fittedAxes: false };
  if (read.ranged) {
    const a = read.axes as { xMin: number; xMax: number; yMin: number; yMax: number };
    if (!read.stepGiven.x) read.axes.xStep = tidyStep(a.xMax - a.xMin);
    if (!read.stepGiven.y) read.axes.yStep = tidyStep(a.yMax - a.yMin);
    return { value, figure: true, fittedAxes: false };
  }
  // A graph without usable ranges: the frame is fitted to what it draws. When the rest cannot be read yet, a
  // neutral window stands in so that the refusal is about the real problem instead of the axes.
  const placeholder = { ...NEUTRAL_AXES, xName: read.axes.xName, yName: read.axes.yName, equal: read.axes.equal, grid: read.axes.grid };
  let fitted: FigureAxes | null = null;
  try {
    const spec = parseFigureSpec({ ...value, axes: placeholder });
    fitted = freshAxes(spec, solveFigure(spec));
    if (read.stepGiven.x && typeof read.axes.xStep === 'number') fitted.xStep = read.axes.xStep;
    if (read.stepGiven.y && typeof read.axes.yStep === 'number') fitted.yStep = read.axes.yStep;
  } catch { fitted = null; }
  value.axes = fitted ?? placeholder;
  return { value, figure: true, fittedAxes: fitted !== null };
}

/**
 * The form of a figure a model wrote, repaired (see the file comment): the figure object unwrapped, the eight keys
 * and every entry's keys present, unknown keys gone, numbers as numbers, names, enum words and labels in the
 * spec's spelling, the kind inferred when missing, and fitted axes for a graph that had none. Nothing the figure
 * claims is changed. Never throws; what is not a figure at all is returned as it came. Idempotent.
 */
export function normalizeFigureInput(raw: unknown): unknown {
  try { return normalizeAll(raw).value; } catch { return raw; }
}

/* ───────────────────────── the frame of a graph ───────────────────────── */

const EQUAL_ITEMS = ['circle', 'arc', 'angle', 'right-angle', 'ticks'], EQUAL_CHECKS = ['angle', 'perp', 'oncircle', 'equal', 'len'];
/** The gate draws these with the same unit on both axes whatever `equal` says. */
const needsEqualUnits = (spec: FigureSpec) => spec.axes.equal || spec.items.some((i) => EQUAL_ITEMS.includes(i.type)) || spec.checks.some((c) => EQUAL_CHECKS.includes(c.type));
const drawnFunctions = (spec: FigureSpec) => spec.functions.filter((f) => spec.items.some((i) => (i.type === 'curve' || i.type === 'area') && i.refs.includes(f.name)));
type Domain = { min: number; max: number };
/** The ends of a function's own range of x that are real ends (min = max means the whole axis; ±1000 stands for "to the edge"). */
const domainEnds = (f: Domain) => (f.min < f.max ? [f.min, f.max].filter((v) => Math.abs(v) < L.coordinate) : []);
/** Where the function is drawn inside [lo, hi], by the layout's own rule. */
const drawnSpan = (f: Domain, lo: number, hi: number): [number, number] => (f.min === f.max ? [lo, hi] : [Math.max(lo, f.min), Math.min(hi, f.max)]);

/** Everything with a fixed place that must be inside the frame: points, whole circles, arcs, level lines, shaded intervals. */
function drawnExtent(spec: FigureSpec, solved: SolvedFigure): { xs: number[]; ys: number[] } {
  const xs: number[] = [], ys: number[] = [];
  for (const p of solved.points.values()) { xs.push(p.x); ys.push(p.y); }
  for (const item of spec.items) {
    const o = solved.points.get(item.refs[0]), p = solved.points.get(item.refs[1]), q = solved.points.get(item.refs[2]);
    if (item.type === 'circle') {
      const radius = item.refs.length >= 2 ? (o && p ? dist(o, p) : NaN) : item.values[0];
      if (o && radius > 0) { xs.push(o.x - radius, o.x + radius); ys.push(o.y - radius, o.y + radius); }
    } else if (item.type === 'arc' && o && p && q) {
      const radius = dist(o, p), from = Math.atan2(p.y - o.y, p.x - o.x);
      let sweep = Math.atan2(q.y - o.y, q.x - o.x) - from;
      while (sweep <= -Math.PI) sweep += 2 * Math.PI;
      while (sweep > Math.PI) sweep -= 2 * Math.PI;
      if (item.values[0] === 1) sweep = sweep > 0 ? sweep - 2 * Math.PI : sweep + 2 * Math.PI;
      for (let k = 0; k <= 24; k++) { const t = from + (sweep * k) / 24; xs.push(o.x + radius * Math.cos(t)); ys.push(o.y + radius * Math.sin(t)); }
    } else if (item.type === 'hline' && item.values.length === 1) ys.push(item.values[0]);
    else if (item.type === 'vline' && item.values.length === 1) xs.push(item.values[0]);
    else if (item.type === 'area' && item.values.length === 2) xs.push(item.values[0], item.values[1]);
  }
  return { xs, ys };
}

const wholeNumbers = (values: number[]) => values.every((v) => Math.abs(v - Math.round(v)) < 1e-9);
/**
 * The range that holds the `fixed` values (points, circles, turning points: they need room around them) with a
 * margin and the `running` values (where a curve goes on: it may run to the edge) without one.
 */
function roomyRange(fixed: number[], running: number[] = []): [number, number] {
  const all = [...fixed, ...running], span = Math.max(...all) - Math.min(...all);
  let lo = Math.min(Math.min(...fixed) - span * 0.08, ...running), hi = Math.max(Math.max(...fixed) + span * 0.08, ...running);
  if (hi - lo < 1e-9) { lo -= 2; hi += 2; }
  return [lo, hi];
}
const clampBound = (v: number) => Math.max(-L.coordinate, Math.min(L.coordinate, v));
/** Bounds moved outward to multiples of the tick step, kept within ±L.coordinate so the parser accepts the frame. */
const onGrid = (lo: number, hi: number, step: number): [number, number] => [
  r6(clampBound(Math.floor(lo / step + 1e-9) * step)),
  r6(clampBound(Math.ceil(hi / step - 1e-9) * step)),
];

/** The x where a curve does something a reader looks for: where it crosses the x-axis and where it turns. */
function curveFeatures(fn: Fn, lo: number, hi: number): number[] {
  const out: number[] = [], n = 800, dx = (hi - lo) / n;
  let prevY = NaN, prevSlope = NaN;
  for (let k = 0; k <= n; k++) {
    const x = lo + dx * k, y = fn(x);
    if (Number.isFinite(y) && Number.isFinite(prevY)) {
      const slope = y - prevY;
      // A jump across a pole changes sign too, but by a leap: it is not a crossing.
      if ((y === 0 || y * prevY < 0) && Math.abs(slope) < 1e3) out.push(x);
      if (Number.isFinite(prevSlope) && slope * prevSlope < 0 && Math.abs(slope) < 1e3) out.push(x - dx);
      prevSlope = slope;
    } else prevSlope = NaN;
    prevY = y;
  }
  return out;
}

function sampleCurve(fn: Fn, lo: number, hi: number, n = 200): number[] {
  const ys: number[] = [];
  for (let k = 0; k <= n; k++) { const y = fn(lo + ((hi - lo) * k) / n); if (Number.isFinite(y)) ys.push(y); }
  return ys;
}
/** How many of the gate's 201 samples of a curve fall inside the frame (it refuses a drawn curve with fewer than three). */
function samplesInFrame(fn: Fn, a: FigureAxes): number {
  let seen = 0;
  for (let k = 0; k <= 200; k++) { const y = fn(a.xMin + ((a.xMax - a.xMin) * k) / 200); if (Number.isFinite(y) && y >= a.yMin && y <= a.yMax) seen++; }
  return seen;
}

/** [lo, hi] opened until `data` is inside with a little room; an edge that is an axis (0) or at ±L.coordinate may be touched. */
function openedRange(lo: number, hi: number, data: number[], step: number): [number, number] {
  if (!data.length) return [lo, hi];
  const dataLo = Math.min(...data), dataHi = Math.max(...data), room = (hi - lo) * 0.02;
  const lowFine = dataLo >= lo + (lo === 0 || lo <= -L.coordinate ? 0 : room), highFine = dataHi <= hi - (hi === 0 || hi >= L.coordinate ? 0 : room);
  if (lowFine && highFine) return [lo, hi];
  const span = Math.max(hi, dataHi) - Math.min(lo, dataLo), unit = step > 0 ? step : tidyStep(span);
  const margin = Math.max(span * 0.06, unit * 0.25);
  return [
    lowFine ? lo : r6(clampBound(Math.floor((dataLo - margin) / unit + 1e-9) * unit)),
    highFine ? hi : r6(clampBound(Math.ceil((dataHi + margin) / unit - 1e-9) * unit)),
  ];
}

/**
 * The y-range opened for every drawn curve that shows at fewer than `least` of the gate's samples: to the middle
 * of where the curve runs (a tenth cut off each end, so a pole or a steep tail does not set the frame).
 */
function showCurves(a: FigureAxes, spec: FigureSpec, solved: SolvedFigure, least: number): void {
  for (const f of drawnFunctions(spec)) {
    const fn = solved.functions.get(f.name)!;
    if (samplesInFrame(fn, a) >= least) continue;
    const [lo, hi] = drawnSpan(f, a.xMin, a.xMax);
    const values = (lo < hi ? sampleCurve(fn, lo, hi) : sampleCurve(fn, a.xMin, a.xMax)).sort((p, q) => p - q);
    if (values.length < 3) continue;
    const quantile = (t: number) => values[Math.round(t * (values.length - 1))];
    [a.yMin, a.yMax] = openedRange(a.yMin, a.yMax, [quantile(0.1), quantile(0.9)], a.yStep);
  }
}

/** Tick numbers of an axis thinned to a tidy step when there would be more than `most` of them. */
function roomyTicks(a: FigureAxes, most: number, x = true, y = true): void {
  if (x && a.xStep > 0 && (a.xMax - a.xMin) / a.xStep > most) a.xStep = tidyStep(a.xMax - a.xMin, Number.isInteger(a.xStep));
  if (y && a.yStep > 0 && (a.yMax - a.yMin) / a.yStep > most) a.yStep = tidyStep(a.yMax - a.yMin, Number.isInteger(a.yStep));
}

/** With equal units the gate accepts a frame up to three times as tall as wide (or four times as wide as tall): the short side is opened. */
function withinEqualRatio(a: FigureAxes): void {
  const w = a.xMax - a.xMin, h = a.yMax - a.yMin;
  if (h / w > 2.8) { const extra = (h / 2.5 - w) / 2; [a.xMin, a.xMax] = onGrid(a.xMin - extra, a.xMax + extra, a.xStep || 1); }
  else if (h / w < 0.27) { const extra = (w * 0.3 - h) / 2; [a.yMin, a.yMax] = onGrid(a.yMin - extra, a.yMax + extra, a.yStep || 1); }
}

/**
 * A frame made from what the graph draws, as a careful author sets it (gratik: everything drawn lies inside the
 * axes): the origin, every point, circle and level line and the ends of a function's own range inside with room
 * around them; each curve with where it crosses the y-axis and where it turns (with equal units, only as far as
 * the frame stays about as tall as it is wide), and beyond that only so far that the frame stays about as tall as
 * it is wide; bounds on tidy tick multiples.
 */
function freshAxes(spec: FigureSpec, solved: SolvedFigure): FigureAxes {
  const extent = drawnExtent(spec, solved), curves = drawnFunctions(spec), equal = needsEqualUnits(spec);
  const fnOf = (f: { name: string }) => solved.functions.get(f.name)!;
  const xs = [0, ...extent.xs, ...curves.flatMap(domainEnds)], wholeX = wholeNumbers(xs);
  // Curves over the whole axis and nothing else: framed around where they cross the x-axis and turn.
  if (xs.length === 1) for (const f of curves) xs.push(...curveFeatures(fnOf(f), -10, 10));
  const [xLo, xHi] = roomyRange(xs);
  let xStep = tidyStep(xHi - xLo, wholeX);
  let [xMin, xMax] = onGrid(xLo, xHi, xStep);

  const ys = [0, ...extent.ys], wholeY = wholeNumbers(ys), features: number[] = [];
  let curveLo = Infinity, curveHi = -Infinity;
  for (const f of curves) {
    const fn = fnOf(f), [lo, hi] = drawnSpan(f, xMin, xMax);
    if (!(lo < hi)) continue;
    for (const y of sampleCurve(fn, lo, hi)) { curveLo = Math.min(curveLo, y); curveHi = Math.max(curveHi, y); }
    for (const x of [0, ...curveFeatures(fn, lo, hi)]) { const y = fn(x); if (x >= lo && x <= hi && Number.isFinite(y)) features.push(y); }
  }
  // How tall the frame may get for the curves' sake. A turning point or the y-intercept is what a reader looks for
  // (the vertex of y=-x^2+10x at 25 while its roots sit at 0): with units of their own on each axis the layout draws
  // any y-range in the same 200–400 px, so every such point is taken in. With equal units the height costs width,
  // so nearer features come first and one that would make the frame far taller than wide is left to the edge.
  const cap = Math.max(xMax - xMin, 1.5 * (Math.max(...ys) - Math.min(...ys)));
  const featureCap = equal ? cap : Infinity;
  const boxLo = Math.min(...ys), boxHi = Math.max(...ys), beyond = (y: number) => Math.max(0, boxLo - y, y - boxHi);
  for (const y of features.sort((p, q) => beyond(p) - beyond(q))) if (Math.max(...ys, y) - Math.min(...ys, y) <= featureCap) ys.push(y);
  const running: number[] = [];
  if (curveLo <= curveHi) {
    const lo = Math.min(...ys), hi = Math.max(...ys), below = Math.max(0, lo - curveLo), above = Math.max(0, curveHi - hi);
    const room = Math.max(0, cap - (hi - lo)), share = below + above > room ? room / (below + above) : 1;
    running.push(lo - below * share, hi + above * share);
  }
  const [yLo, yHi] = roomyRange(ys, running);
  let yStep = tidyStep(yHi - yLo, wholeY);
  if (equal && xStep !== yStep) { xStep = yStep = Math.max(xStep, yStep); [xMin, xMax] = onGrid(xLo, xHi, xStep); }
  const [yMin, yMax] = onGrid(yLo, yHi, yStep);
  const axes: FigureAxes = { xMin, xMax, yMin, yMax, xStep, yStep, xName: spec.axes.xName || 'x', yName: spec.axes.yName || 'y', equal: spec.axes.equal, grid: spec.axes.grid };
  // A curve on another scale than its x (y=100x) would cross such a frame as a sliver: the frame follows the curve instead.
  showCurves(axes, spec, solved, 40);
  roomyTicks(axes, 10);
  if (axes.yStep !== yStep) [axes.yMin, axes.yMax] = onGrid(axes.yMin, axes.yMax, axes.yStep);
  if (equal) withinEqualRatio(axes);
  return axes;
}

/** The model's own frame, opened only where something is outside it (or on its very edge) or a curve cannot be seen. */
function widenedAxes(spec: FigureSpec, solved: SolvedFigure): FigureAxes {
  const a: FigureAxes = { ...spec.axes }, extent = drawnExtent(spec, solved);
  // A curve whose own range of x lies outside the frame would not be drawn at all: the frame opens to reach it.
  const outside = drawnFunctions(spec).filter((f) => { const [lo, hi] = drawnSpan(f, a.xMin, a.xMax); return !(lo < hi); }).flatMap(domainEnds);
  // The origin is always drawn: a frame that leaves it out is opened to it here, on a tick (the gate would bring
  // it in by a sliver, after the rest of the frame had been settled).
  [a.xMin, a.xMax] = openedRange(a.xMin, a.xMax, [0, ...extent.xs, ...outside], a.xStep);
  [a.yMin, a.yMax] = openedRange(a.yMin, a.yMax, [0, ...extent.ys], a.yStep);
  showCurves(a, spec, solved, 3);
  if (needsEqualUnits(spec)) withinEqualRatio(a);
  // Tick numbers stay as the model set them; only an axis that was opened is thinned, when it would be crowded.
  roomyTicks(a, 12, a.xMin !== spec.axes.xMin || a.xMax !== spec.axes.xMax, a.yMin !== spec.axes.yMin || a.yMax !== spec.axes.yMax);
  return a;
}

const AXIS_KEYS: (keyof FigureAxes)[] = ['xMin', 'xMax', 'yMin', 'yMax', 'xStep', 'yStep', 'xName', 'yName', 'equal', 'grid'];
const sameAxes = (a: FigureAxes, b: FigureAxes) => AXIS_KEYS.every((key) => a[key] === b[key]);

/**
 * A graph in a frame that shows it. `widen` (the default) keeps the frame the figure has and opens it only where a
 * point, circle or level line is outside or a curve cannot be seen; `refit` sets the frame anew from what is drawn
 * (also used when there are no usable axes). Only `axes` changes: points, functions, items, labels and checks are
 * the same objects. Returns the same spec when nothing needs to change, when it is not a graph, or when it cannot
 * be solved.
 */
export function fitFigureAxes(spec: FigureSpec, mode: 'widen' | 'refit' = 'widen'): FigureSpec {
  if (spec.kind !== 'graph') return spec;
  try {
    const usable = spec.axes.xMin < spec.axes.xMax && spec.axes.yMin < spec.axes.yMax;
    const solved = solveFigure(usable ? spec : { ...spec, axes: { ...NEUTRAL_AXES } });
    const axes = usable && mode === 'widen' ? widenedAxes(spec, solved) : freshAxes(spec, solved);
    return sameAxes(axes, spec.axes) ? spec : { ...spec, axes };
  } catch { return spec; }
}

/* ───────────────────────── refusals that say what to change ───────────────────────── */

const quote = (v: unknown) => `「${typeof v === 'string' ? v.slice(0, 40) : JSON.stringify(v)?.slice(0, 40) ?? String(v)}」`;
/**
 * The particle that fits how a word ends when it is read aloud: a Hangul syllable with a final consonant, the
 * letters L, M, N, R, the digits 0, 1, 3, 6, 7, 8. Quotes and brackets at the end are looked through.
 * `pair` is [after a final consonant, after a vowel]: ['이', '가'], ['은', '는'], ['과', '와'].
 */
function josa(word: string, pair: readonly [string, string]): string {
  const last = word.replace(/[」』"'′)\]\s°]+$/, '').slice(-1);
  const code = last.charCodeAt(0);
  const closed = code >= 0xac00 && code <= 0xd7a3 ? (code - 0xac00) % 28 !== 0 : /[LMNRlmnr013678]/.test(last);
  return `${word}${closed ? pair[0] : pair[1]}`;
}
const IGA = ['이', '가'] as const, EUNNEUN = ['은', '는'] as const, GWAWA = ['과', '와'] as const;

/** Why this part is refused, asked of the parser itself with the rest of the figure blank; null when it is fine. */
function refusal(part: Obj): string | null {
  const blank = { schemaVersion: FIGURE_SCHEMA_VERSION, kind: 'geometry', caption: '그림', axes: GEOMETRY_AXES, points: [], functions: [], items: [{ type: 'segment', refs: [], values: [], text: '', style: 'solid' }], checks: [] };
  try { parseFigureSpec({ ...blank, ...part }); return null; }
  catch (cause) { return cause instanceof Error ? cause.message : '형식을 확인하세요.'; }
}

/** What to write instead, added to the parser's sentence (which says what is wrong but not what is allowed). */
function remedy(why: string, entry: Obj): string {
  const allowed = (written: unknown, options: readonly string[]) =>
    written === undefined
      ? ` 값이 비어 있습니다. 쓸 수 있는 것: ${options.join(', ')}.`
      : ` ${josa(quote(written), EUNNEUN)} 쓸 수 없습니다. 쓸 수 있는 것: ${options.join(', ')}.`;
  if (/만드는 법의 종류/.test(why)) return allowed(entry.rule, FIGURE_POINT_RULES);
  if (/표시의 종류/.test(why)) return allowed(entry.mark, FIGURE_MARKS);
  if (/^선 모양의 종류/.test(why)) return allowed(entry.style, FIGURE_STYLES);
  if (/^함수 선의 종류/.test(why)) return allowed(entry.style, ['solid', 'dashed']);
  if (/^그림의 종류/.test(why)) return allowed(entry.kind, FIGURE_KINDS);
  if (/^그림 형식 버전/.test(why)) return ` schemaVersion은 "${FIGURE_SCHEMA_VERSION}"입니다.`;
  if (/^(?:점|함수) 이름은/.test(why)) return entry.name === undefined ? ' name이 없습니다.' : ` ${josa(quote(entry.name), EUNNEUN)} 쓸 수 없습니다.${/^점/.test(why) ? ' 그림에 보일 글자는 label에 적습니다.' : ''}`;
  if (/식을 확인하세요/.test(why)) return ' expr은 x의 식(120자 이내)입니다. 예: x^2-4*x+3';
  if (/형식이나 길이를 확인하세요|넣을 수 없습니다/.test(why)) {
    // Which text it is: the one the parser's own label reader refuses.
    const texts: [unknown, number][] = [[entry.label, L.labelChars], [entry.text, L.textChars], [entry.caption, L.captionChars], [(entry.axes as Obj | undefined)?.xName, 4], [(entry.axes as Obj | undefined)?.yName, 4]];
    for (const [text, max] of texts) {
      if (text === undefined) continue;
      try { figureLabel(text, max, ''); continue; } catch { /* this one */ }
      if (typeof text !== 'string') return ` ${josa(quote(text), EUNNEUN)} 글자가 아닙니다.`;
      if (text.length > max) return ` ${josa(quote(text), EUNNEUN)} ${text.length}자입니다. ${max}자까지 쓸 수 있으니 짧게 줄여 주세요.`;
      const command = /\\[A-Za-z]+/.exec(text);
      if (command) return ` ${quote(text)}의 ${josa(command[0], EUNNEUN)} 평문으로 바꿀 수 없습니다. x^2, 40°, √2, 3/2처럼 평문으로 써 주세요.`;
      return ` ${quote(text)}에 쓸 수 없는 글자가 있습니다. 평문으로 써 주세요.`;
    }
  }
  if (/이름을 확인하세요/.test(why) && Array.isArray(entry.refs)) {
    const bad = entry.refs.find((ref) => typeof ref !== 'string' || !(POINT_NAME.test(ref) || FN_NAME.test(ref)));
    if (bad !== undefined) return ` refs의 ${josa(quote(bad), EUNNEUN)} 쓸 수 없는 이름입니다. 점은 A, B1, A'처럼, 함수는 f, g처럼 씁니다.`;
  }
  if (/개수를 확인하세요/.test(why)) return ` refs는 ${L.refs}개, values는 ${L.values}개까지 씁니다.`;
  if (/수를 확인하세요/.test(why)) {
    const numbers = [...(Array.isArray(entry.values) ? entry.values : [entry.values]), ...('expr' in entry ? [entry.min, entry.max] : []), ...(isObj(entry.axes) ? ['xMin', 'xMax', 'yMin', 'yMax', 'xStep', 'yStep'].map((key) => (entry.axes as Obj)[key]) : [])];
    const bad = numbers.find((n) => n !== undefined && (typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > L.coordinate));
    if (bad !== undefined) return ` ${josa(quote(bad), EUNNEUN)} 쓸 수 없습니다. 절댓값 ${L.coordinate} 이하의 수만 씁니다.`;
  }
  return '';
}

/**
 * Every problem of form the parser would stop at, each with where it is and what is allowed, so one retry can fix
 * them all (the parser itself reports only the first, without saying which entry). The parser decides what is a
 * problem: each part is put to it alone. Used only when the parser refused the whole figure.
 */
function shapeProblems(v: Obj): string[] {
  const out: string[] = [];
  for (const part of [{ schemaVersion: v.schemaVersion }, { kind: v.kind }, { caption: v.caption }]) {
    const why = refusal(part);
    if (why) out.push(`${why}${remedy(why, part)}`);
  }
  if (v.kind === 'graph') for (const key of AXIS_KEYS) {
    const part = { kind: 'graph', axes: { ...NEUTRAL_AXES, [key]: isObj(v.axes) ? v.axes[key] : undefined } };
    const why = refusal(part);
    if (why) out.push(`axes.${key}: ${why}${typeof NEUTRAL_AXES[key] === 'boolean' ? ' true 또는 false로 씁니다.' : remedy(why, part)}`);
  }
  // Types nobody knows are named together, once, with what can be written instead.
  const unknownTypes = (list: unknown, options: readonly string[]) => [...new Set((Array.isArray(list) && list.length <= TOO_LONG ? list : []).filter((e) => isObj(e) && !isOneOf(options, e.type)).map((e) => quote((e as Obj).type ?? '없음')))];
  const badItems = unknownTypes(v.items, FIGURE_ITEM_TYPES), badChecks = unknownTypes(v.checks, FIGURE_CHECK_TYPES);
  if (badItems.length) out.push(`그림 요소 종류 ${josa(badItems.join(', '), EUNNEUN)} 쓸 수 없습니다. 쓸 수 있는 종류: ${FIGURE_ITEM_TYPES.join(', ')}. 다른 모양은 segment·polygon·circle·arc로 나누어 그리고, 그릴 수 없는 그림이면 figure를 null로 둡니다.`);
  if (badChecks.length) out.push(`검사 종류 ${josa(badChecks.join(', '), EUNNEUN)} 확인할 수 없습니다. 쓸 수 있는 종류: ${FIGURE_CHECK_TYPES.join(', ')}. 같은 조건을 이 종류로 적거나(중점은 ratio refs[A,M,B] values[1,1]), 적을 수 없으면 뺍니다.`);
  const lists: [string, number, (entry: Obj, index: number) => string][] = [
    ['points', L.points, (p) => `점 ${typeof p.name === 'string' ? p.name : '?'}`],
    ['functions', L.functions, (f) => `함수 ${typeof f.name === 'string' ? f.name : '?'}`],
    ['items', L.items, (item, i) => `그림 요소 ${i + 1}(${typeof item.type === 'string' ? item.type : '?'})`],
    ['checks', L.checks, (check, i) => `조건 ${i + 1}(${typeof check.type === 'string' ? check.type : '?'})`],
  ];
  for (const [key, max, title] of lists) {
    const list = v[key];
    if (!Array.isArray(list)) { out.push(`${josa(key, EUNNEUN)} 배열이어야 합니다.`); continue; }
    if (list.length > max) out.push(`${josa(key, IGA)} ${list.length}개입니다. ${max}개까지 쓸 수 있습니다.`);
    if (list.length > TOO_LONG) continue;
    if (key === 'items' && !list.length) out.push('items가 비어 있습니다. 그릴 요소(polygon, segment, circle, curve …)를 넣어 주세요.');
    for (const [i, entry] of list.entries()) {
      const why = refusal({ [key]: [entry] });
      if (!why || /^그림 (?:요소|검사)의 종류/.test(why)) continue;
      if (!isObj(entry)) { out.push(`${key}의 ${i + 1}번째가 객체가 아닙니다.`); continue; }
      const where = title(entry, i);
      out.push(`${why.startsWith(where) ? '' : `${where}: `}${why}${remedy(why, entry)}`);
    }
  }
  return [...new Set(out)];
}

/* ───────────────────────── labels that overlap ───────────────────────── */

/**
 * The axes as the gate will use them (its `normalise`, which is not exported): the origin on screen, at most 20
 * ticks, default names, equal units where a circle or an angle needs them. Only used to look at the scene of a
 * figure the gate refused and to thin its ticks; whether a figure is accepted is always the gate's own decision.
 */
function gateAxes(spec: FigureSpec): FigureAxes {
  const a = { ...spec.axes };
  const xm = (a.xMax - a.xMin) * 0.06, ym = (a.yMax - a.yMin) * 0.06;
  if (a.xMin > 0) a.xMin = -Math.max(xm, a.xStep || xm);
  if (a.xMax < 0) a.xMax = Math.max(xm, a.xStep || xm);
  if (a.yMin > 0) a.yMin = -Math.max(ym, a.yStep || ym);
  if (a.yMax < 0) a.yMax = Math.max(ym, a.yStep || ym);
  for (const key of ['xStep', 'yStep'] as const) {
    const span = key === 'xStep' ? a.xMax - a.xMin : a.yMax - a.yMin;
    if (a[key] > 0) while (span / a[key] > 20) a[key] *= 2;
  }
  if (!a.xName) a.xName = 'x';
  if (!a.yName) a.yName = 'y';
  if (needsEqualUnits(spec)) a.equal = true;
  return a;
}

type LabelOwner = { name: string; kind: 'point' | 'length' | 'angle' | 'guide' | 'other'; refs: string[]; onAxis?: boolean };
/** What a label of the scene belongs to, in words ("점 A의 이름표", "선분 AB의 길이 글자 「5」"). */
function labelOwner(id: string, spec: FigureSpec, solved: SolvedFigure): LabelOwner {
  const head = id.slice(0, Math.max(0, id.indexOf(':'))), tail = id.slice(id.indexOf(':') + 1);
  if (id === 'origin') return { name: '원점 O', kind: 'other', refs: [] };
  if (id === 'x-name' || id === 'y-name') return { name: `${id === 'x-name' ? 'x' : 'y'}축 이름`, kind: 'other', refs: [] };
  if (head === 'tick-x' || head === 'tick-y') return { name: `${head === 'tick-x' ? 'x' : 'y'}축 눈금 수 ${tail}`, kind: 'other', refs: [] };
  if (head === 'point') return { name: `점 ${tail}의 이름표 ${quote(spec.points.find((p) => p.name === tail)?.label ?? tail)}`, kind: 'point', refs: [tail] };
  if (head === 'curve') return { name: `함수 ${tail}의 이름표 ${quote(spec.functions.find((f) => f.name === tail)?.label ?? '')}`, kind: 'other', refs: [] };
  const item = spec.items[Number(tail)];
  if (!item) return { name: `글자 ${id}`, kind: 'other', refs: [] };
  const refs = item.refs.join('');
  if (item.type === 'length') return { name: `선분 ${refs}의 길이 글자 ${quote(item.text)}`, kind: 'length', refs: item.refs };
  if (item.type === 'angle') return { name: `∠${refs}의 글자 ${quote(item.text)}`, kind: 'angle', refs: item.refs };
  if (item.type === 'vguide' || item.type === 'hguide') {
    const at = solved.points.get(item.refs[0]);
    const onAxis = !!at && Math.abs(item.type === 'vguide' ? at.x : at.y) < 1e-9;
    return { name: `점 ${refs}의 ${item.type === 'vguide' ? 'x' : 'y'}축 위 글자 ${quote(item.text)}`, kind: 'guide', refs: item.refs, onAxis };
  }
  if (item.type === 'text') return { name: `점 ${refs} 옆 글자 ${quote(item.text)}`, kind: 'other', refs: item.refs };
  return { name: `${item.type === 'line' || item.type === 'ray' ? `직선 ${refs}` : item.type}의 이름 ${quote(item.text)}`, kind: 'other', refs: item.refs };
}

/**
 * Labels that sit on each other, said so that a model can redraw: which labels, what they belong to, how little
 * room there is, and what may be changed (never a length, an angle or a coordinate the problem gives).
 *
 * This is a refusal with directions, not a repair. The layout (shared, not ours to change) tries a fixed list of
 * spots for each label in a fixed order and has found none free; the spots depend only on where the points are.
 * In a graph the frame can still be changed (see `gateAi`); in a plane figure the picture is scaled to its points,
 * so nothing in this module can make room without moving a point — which would change the figure. Reordering the
 * items changes nothing either (measured on 3,000 generated figures: the 3 that overlapped stayed overlapped).
 */
function overlapReasons(spec: FigureSpec, fallback: string[]): string[] {
  let solved: SolvedFigure, scene: FigureScene;
  try {
    solved = solveFigure(spec.kind === 'graph' ? { ...spec, axes: gateAxes(spec) } : spec);
    scene = layoutFigure(solved);
  } catch { return fallback; }
  if (!scene.overlaps.length) return fallback;
  const pixels = (a: string, b: string) => { const p = scene.points[a], q = scene.points[b]; return p && q ? Math.round(Math.hypot(p.x - q.x, p.y - q.y)) : null; };
  return scene.overlaps.slice(0, 3).map(([a, b]) => {
    const one = labelOwner(a, spec, solved), two = labelOwner(b, spec, solved), both = [one, two];
    const guideOnAxis = both.find((o) => o.kind === 'guide' && o.onAxis);
    const short = both.map((o) => (o.kind === 'length' ? { o, px: pixels(o.refs[0], o.refs[1]) } : null)).find((entry) => entry && entry.px !== null && entry.px < 40);
    const advice = guideOnAxis
      ? `점 ${josa(guideOnAxis.refs.join(''), IGA)} 좌표축 위에 있어 안내선 글자가 원점이나 축 이름 자리에 놓입니다. 그 안내선의 text를 ""로 두거나 안내선을 빼세요.`
      : one.kind === 'guide' && two.kind === 'guide'
        ? '두 점이 가까워 안내선의 축 위 글자가 붙어 있습니다. 한쪽 text를 ""로 두거나, 문제의 조건을 지키면서 두 점의 좌표가 더 떨어지게 하세요.'
        : one.kind === 'angle' && two.kind === 'angle' && one.refs[1] === two.refs[1]
          ? `꼭짓점 ${one.refs[1]}에서 두 각이 좁아 글자를 나란히 둘 자리가 없습니다. 크기가 같은 각이면 글자 대신 호 개수로 표시하고(두 angle 모두 text "", values [2]), 아니면 한쪽 글자를 빼거나 문제에 주어지지 않은 치수를 다르게 골라 이 각이 더 벌어지게 하세요.`
          : short
            ? `선분 ${josa(short.o.refs.join(''), IGA)} 그림에서 ${short.px}픽셀로 아주 짧아(그림 너비 약 400픽셀) 글자를 둘 자리가 없습니다. 길이·각도 값은 그대로 두고, 문제에 주어지지 않은 치수를 다르게 골라 이 부분이 넓어지게 하거나 주어지지 않은 글자를 빼세요.`
            : '같은 자리에 글자가 몰렸습니다. 문제에 주어진 것만 남기고 글자를 줄이세요(같은 길이는 ticks, 반복되는 각은 한 번만). 길이·각도·좌표 값은 바꾸지 않습니다.';
    return `${josa(one.name, GWAWA)} ${josa(two.name, IGA)} 겹칩니다. ${advice}`;
  });
}

/**
 * The gate says that the length labels disagree with the drawing, or that equal-length marks sit on unequal
 * segments, but not by how much. The drawn lengths are added, so a model can see which point to move.
 */
function withDrawnLengths(spec: FigureSpec, errors: string[]): string[] {
  const ratio = errors.some((e) => /길이 글자.*(?:실제 길이 비와 다릅니다|실제 좌표 길이와 다릅니다)/.test(e));
  const marks = errors.some((e) => /같은 길이 표시.*길이가 서로 다릅니다/.test(e));
  if (!ratio && !marks) return errors;
  let solved: SolvedFigure;
  try { solved = solveFigure(spec); } catch { return errors; }
  const drawn = (refs: string[]) => { const a = solved.points.get(refs[0]), b = solved.points.get(refs[1]); return a && b ? String(+dist(a, b).toFixed(3)) : null; };
  const out = [...errors];
  if (ratio) {
    const parts = spec.items.filter((i) => i.type === 'length' && i.refs.length === 2 && /\d/.test(i.text)).map((i) => { const d = drawn(i.refs); return d ? `${i.refs.join('')} 글자 ${quote(i.text)}·그린 길이 ${d}` : null; }).filter(Boolean);
    if (parts.length) out.push(`길이 글자와 그린 길이: ${parts.slice(0, 6).join(', ')}. 수를 적은 선분은 모두 그 수와 같은 비율로 그려지게 점을 다시 만드세요(polar·circle-circle·along).`);
  }
  if (marks) {
    const parts = spec.items.filter((i) => i.type === 'ticks' && i.refs.length === 2).map((i) => { const d = drawn(i.refs); return d ? `${i.refs.join('')}(${i.values[0] ?? 1}개) ${d}` : null; }).filter(Boolean);
    if (parts.length) out.push(`같은 길이 표시를 한 선분의 그린 길이: ${parts.slice(0, 6).join(', ')}. 길이가 같아지게 점을 다시 만들거나, 조건이 아니면 표시를 빼세요.`);
  }
  return out;
}

/* ───────────────────────── the gate for AI figures ───────────────────────── */

const AXIS_REASON = /좌표축 범위 밖에 있습니다|그래프가 좌표축 범위 안에 거의 보이지 않습니다|이름표를 확인할 x값이 없습니다|같은 단위로 그리기에는|좌표축 범위는 최솟값/;
const OVERLAP_REASON = /^글자 「.*」와 「.*」가 겹칩니다\.$/;
/** Refused for how the graph is framed, not for anything it says. */
const framedBadly = (errors: string[]) => errors.every((e) => AXIS_REASON.test(e) || OVERLAP_REASON.test(e));
const NOT_A_FIGURE = '그림 자료가 아닙니다. points와 items가 있는 ati-figure/1 객체 하나를 주세요(그릴 수 없는 그림이면 null).';
const AXES_NOTE = '좌표축 범위를 점과 그래프가 모두 보이게 넓혔습니다.', REFIT_NOTE = '좌표축 범위를 그림에 맞게 다시 정했습니다.', TICKS_NOTE = '글자가 겹치지 않게 눈금 수를 줄였습니다.';

/** Fewer tick numbers: the step the gate would use, times `factor` (0 = none), so that labels find room. Nothing else changes. */
function fewerTicks(spec: FigureSpec, factor: number): FigureSpec {
  const a = gateAxes(spec);
  return { ...spec, axes: { ...spec.axes, xStep: Math.min(L.coordinate, r6(a.xStep * factor)), yStep: Math.min(L.coordinate, r6(a.yStep * factor)) } };
}

/**
 * A graph's own "O" is printed by the axes; a point at the origin labelled "O" printed it a second time beside it.
 * The point keeps its name and its dot; only the second copy of the letter is not drawn.
 * Never wipes a label when another labelled point sits at or within `gate.ts`'s coincidence tolerance of the origin,
 * so the strict gate still refuses coincident labelled points.
 */
function withoutSecondOrigin(spec: FigureSpec): FigureSpec {
  if (spec.kind !== 'graph' || !spec.points.some((p) => p.label === 'O')) return spec;
  let solved: SolvedFigure;
  try { solved = solveFigure(spec); } catch { return spec; }
  const all = [...solved.points.values()];
  const size = all.length ? Math.max(1, ...all.map((p) => Math.hypot(p.x - all[0].x, p.y - all[0].y))) : 1;
  const tol = 1e-3 * size;
  const atOrigin = (name: string) => { const p = solved.points.get(name); return !!p && Math.abs(p.x) < 1e-9 && Math.abs(p.y) < 1e-9; };
  const originOs = spec.points.filter((p) => p.label === 'O' && atOrigin(p.name));
  if (originOs.length !== 1) return spec;
  const only = originOs[0];
  const originPos = solved.points.get(only.name)!;
  const hasCoincidentLabelled = spec.points.some((p) => {
    if (p === only || !p.label) return false;
    const pos = solved.points.get(p.name);
    return !!pos && dist(pos, originPos) < tol;
  });
  if (hasCoincidentLabelled) return spec;
  return { ...spec, points: spec.points.map((p) => (p === only ? { ...p, label: '' } : p)) };
}

/* ───────────────────────── 배움잇다 supplementary strict checks (shared gate.ts/text.ts stay untouched) ───────────────────────── */

const EXTRA_METRIC_PATTERNS: readonly RegExp[] = [
  /^([\s\S]*?\S)\s+\(?m(?:\^(?:\{?2\}?)|²)?\)?$/,
  /^([\s\S]*?\S)\(m(?:\^(?:\{?2\}?)|²)?\)$/,
  /^([\s\S]*?\S)\s*\(?(?:km|mm)(?:\^(?:\{?2\}?)|²)\)?$/,
  /^([\s\S]*?\S)\s*㎡$/,
];
const FN_EQ_LABEL = /^(?:y\s*=\s*)?[a-hk-z]\s*\(\s*x\s*\)\s*=\s*(.+)$/;
const nearVal = (a: number, b: number, rel = 1e-6) => Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b));

/** Reads a length claim including metric units (`m`, `m^2`, `km^2`, `mm^2`, `㎡`) while keeping algebraic `5m` untouched. */
function readLengthWithMetric(source: string): { value: number; extraUnit: boolean } | null {
  const base = readClaim(source, 'length');
  if (base.kind === 'number') return { value: base.value, extraUnit: false };
  let text = source.trim().replace(/−/g, '-');
  const eq = text.lastIndexOf('=');
  if (eq >= 0) text = text.slice(eq + 1).trim();
  for (const pattern of EXTRA_METRIC_PATTERNS) {
    const m = pattern.exec(text);
    if (!m) continue;
    const body = readClaim(m[1], 'plain');
    if (body.kind === 'number') return { value: body.value, extraUnit: true };
  }
  return null;
}

/**
 * Baeum-only checks run right after `gateFigure` passes, closing three loopholes in shared `gate.ts`/`text.ts`
 * without editing ATIMATH-shared files:
 *   1. Length labels with `m`, `m^2`, `km^2`, `mm^2` units (separated from algebraic `5m`).
 *   2. `f(x)=…` / `g(x)=…` function and line equation labels checked against the drawn function/line.
 *   3. Function labels whose domain disagrees with the drawn expression (e.g. `sqrt(x)` vs `y=sqrt(-x)`).
 */
function baeumExtraChecks(spec: FigureSpec): string[] {
  let solved: SolvedFigure;
  try { solved = solveFigure(spec); } catch { return []; }
  const errors: string[] = [];
  const graph = spec.kind === 'graph';
  const scales: { text: string; k: number; extraUnit: boolean }[] = [];

  for (const [i, item] of spec.items.entries()) {
    const label = `그림 요소 ${i + 1}(${item.type})`;
    if (item.type === 'length' && item.refs.length === 2) {
      const a = solved.points.get(item.refs[0]), b = solved.points.get(item.refs[1]);
      const parsed = readLengthWithMetric(item.text);
      if (a && b && parsed) {
        if (!(parsed.value > 0)) {
          if (parsed.extraUnit) errors.push(`${label}: 길이 글자 「${item.text}」는 양수여야 합니다.`);
        } else {
          scales.push({ text: item.text, k: parsed.value / dist(a, b), extraUnit: parsed.extraUnit });
        }
      }
    } else if ((item.type === 'line' || item.type === 'ray') && item.text && item.refs.length === 2) {
      const m = FN_EQ_LABEL.exec(item.text.trim().replace(/−/g, '-'));
      if (m) {
        if (!graph) {
          errors.push(`${label}: 기하 그림의 직선 이름에는 식이나 수를 쓰지 않습니다(l, m 꼴).`);
        } else {
          const rhsEq = equationClaim(`y=${m[1]}`);
          const a = solved.points.get(item.refs[0]), b = solved.points.get(item.refs[1]);
          if (rhsEq.kind === 'unreadable') errors.push(`${label}: 글자 「${item.text}」의 수를 읽을 수 없습니다(y=2x+1, f(x)=2x+1 꼴).`);
          else if (rhsEq.kind === 'y' && a && b && (!nearVal(rhsEq.f(a.x), a.y, 1e-4) || !nearVal(rhsEq.f(b.x), b.y, 1e-4))) {
            errors.push(`${label}: 이름표 「${item.text}」가 그린 직선과 다릅니다.`);
          }
        }
      }
    }
  }

  if (scales.some((s) => s.extraUnit)) {
    for (const s of scales.slice(1)) {
      if (Math.abs(s.k / scales[0].k - 1) > 0.01) {
        errors.push(`길이 글자 「${scales[0].text}」와 「${s.text}」의 비가 그림의 실제 길이 비와 다릅니다.`);
      }
    }
    if (graph && scales.some((s) => s.extraUnit && Math.abs(s.k - 1) > 0.01)) {
      errors.push('좌표평면의 길이 글자가 실제 좌표 길이와 다릅니다.');
    }
  }

  for (const f of spec.functions) {
    if (!f.label) continue;
    const fn = solved.functions.get(f.name);
    if (!fn) continue;
    let eq = equationClaim(f.label);
    if (eq.kind === 'none' || eq.kind === 'symbolic') {
      const m = FN_EQ_LABEL.exec(f.label.trim().replace(/−/g, '-'));
      if (m) {
        const rhsEq = equationClaim(`y=${m[1]}`);
        if (rhsEq.kind === 'unreadable') {
          errors.push(`함수 ${f.name}: 글자 「${f.label}」의 식을 읽을 수 없습니다(y=x^2-2x, f(x)=x^2 꼴).`);
          continue;
        }
        if (rhsEq.kind === 'y') eq = rhsEq;
      }
    }
    if (eq.kind !== 'y') continue;
    const a = spec.axes;
    const lo = f.min === f.max ? a.xMin : Math.max(a.xMin, f.min);
    const hi = f.min === f.max ? a.xMax : Math.min(a.xMax, f.max);
    let bothFinite = 0, domainMismatch = 0, valueMismatch = false;
    for (let k = 0; k <= 200; k++) {
      const x = lo + ((hi - lo) * k) / 200;
      const y1 = fn(x), y2 = eq.f(x);
      const f1 = Number.isFinite(y1), f2 = Number.isFinite(y2);
      if (f1 && f2) {
        bothFinite++;
        if (!nearVal(y1, y2)) { valueMismatch = true; break; }
      } else if (f1 !== f2) {
        domainMismatch++;
      }
    }
    if (valueMismatch) {
      errors.push(`함수 ${f.name}의 이름표 「${f.label}」가 그린 식 ${f.expr}와 다릅니다. 이름표 식과 expr을 맞춰 주세요.`);
    } else if (bothFinite < 3 || domainMismatch > 4) {
      errors.push(`함수 ${f.name}의 이름표 「${f.label}」와 그린 식 ${f.expr}의 정의역이 서로 다릅니다. 이름표 식과 expr(또는 정의역 min·max)을 맞춰 주세요.`);
    }
  }

  return [...new Set(errors)].slice(0, 8);
}

function gateAi(raw: unknown): FigureGateResult {
  const normalized = normalizeAll(raw);
  if (!normalized.figure || !isObj(normalized.value)) return { ok: false, errors: [NOT_A_FIGURE] };
  let spec: FigureSpec;
  try { spec = parseFigureSpec(normalized.value); }
  catch (cause) {
    const precise = shapeProblems(normalized.value);
    return { ok: false, errors: precise.length ? precise.slice(0, 8) : [cause instanceof Error ? cause.message : '그림을 읽지 못했습니다.'] };
  }
  const notes: string[] = [];
  if (normalized.fittedAxes) notes.push('좌표축 범위가 없어 점과 그래프가 모두 보이게 정했습니다.');
  const single = withoutSecondOrigin(spec);
  if (single !== spec) { spec = single; notes.push('원점 O는 좌표축이 적으므로 점 O의 이름표는 한 번만 보이게 했습니다.'); }
  const strictGate = (candidate: FigureSpec): FigureGateResult => {
    const res = gateFigure(candidate);
    if (!res.ok) return res;
    const extra = baeumExtraChecks(res.spec);
    return extra.length ? { ok: false, errors: extra } : res;
  };
  const accept = (result: FigureGateResult, ...more: string[]): FigureGateResult => (result.ok ? { ...result, warnings: [...result.warnings, ...notes, ...more] } : result);
  const refuse = (of: FigureSpec, errors: string[]): FigureGateResult => ({ ok: false, errors: errors.every((e) => OVERLAP_REASON.test(e)) ? overlapReasons(of, errors) : withDrawnLengths(of, errors) });

  const first = strictGate(spec);
  if (spec.kind !== 'graph') return first.ok ? accept(first) : refuse(spec, first.errors);
  const widened = fitFigureAxes(spec);
  if (first.ok) {
    // Accepted, but a circle is cut off by the frame, a level line lies outside it or a point sits on its very
    // edge: the opened frame is used when the gate accepts that too.
    const second = widened === spec ? first : strictGate(widened);
    return second.ok ? accept(second, ...(widened === spec ? [] : [AXES_NOTE])) : accept(first);
  }
  if (!framedBadly(first.errors)) {
    // A contradiction: refused. When the frame was also too small, the reasons are given in the fitted frame, so
    // that the retry is told only what is wrong (the frame is set here anyway). Never accepted for that frame.
    if (widened !== spec && first.errors.some((e) => AXIS_REASON.test(e))) {
      const again = strictGate(widened);
      if (!again.ok && !again.errors.some((e) => AXIS_REASON.test(e))) return refuse(widened, again.errors);
    }
    return refuse(spec, first.errors);
  }

  // The frame of a graph is not mathematics: the same figure is tried in other frames, the model's own first.
  // At most five more gate runs. A frame that brings a contradiction to light ends the search with that refusal.
  const refit = fitFigureAxes(spec, 'refit'), opened = widened === spec ? [] : [AXES_NOTE];
  const frames: [FigureSpec, string[]][] = [[widened, opened], [fewerTicks(widened, 2), [...opened, TICKS_NOTE]], [refit, [REFIT_NOTE]], [fewerTicks(refit, 2), [REFIT_NOTE, TICKS_NOTE]], [fewerTicks(widened, 0), [...opened, TICKS_NOTE]]];
  const tried = new Set<string>([JSON.stringify(spec.axes)]);
  let last = { spec, errors: first.errors };
  for (const [frame, frameNotes] of frames) {
    const key = JSON.stringify(frame.axes);
    if (tried.has(key)) continue;
    tried.add(key);
    const next = strictGate(frame);
    if (next.ok) return accept(next, ...frameNotes);
    if (!framedBadly(next.errors)) return refuse(frame, next.errors);
    last = { spec: frame, errors: next.errors };
  }
  return refuse(last.spec, last.errors);
}

/**
 * The gate for a figure an AI model proposed (see the file comment): the form repaired, the strict gate, and for a
 * graph refused only for its frame, the same figure in a fitted frame. Same result as `gateFigure`: the spec to
 * keep and its scene, or reasons in Korean that name what to change. Never throws.
 */
export function gateAiFigure(raw: unknown): FigureGateResult {
  try { return gateAi(raw); } catch { return { ok: false, errors: ['그림을 검사하지 못했습니다.'] }; }
}
