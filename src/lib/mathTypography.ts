/**
 * Display typography for LaTeX, applied by `renderLatexToHtml` just before KaTeX draws a formula.
 *
 * Korean textbooks and 수능 papers set capital letters in a formula upright (△ABC, P(A), nCr) and units upright
 * (5 cm, 12 km/h), and keep lowercase variables italic. KaTeX sets every Latin letter italic, so this module rewrites
 * the LaTeX for display: the letters to change are wrapped in \mathrm{…} and nothing else is added, removed or moved.
 * The stored text is never changed; answer checking and editing keep reading what the author wrote.
 *
 * What becomes upright
 * 1. Every capital A–Z typed in math mode, also with an accent on it (Á).
 * 2. Units, where the letters are clearly a unit. In doubt they stay italic, as they were before this rule.
 *    a. A listed unit of two or more letters (cm, kg, mL, kWh …: UNIT_KINDS) is a unit
 *       - glued to a number, to a closing bracket, or to a fraction, a root or another command or group that
 *         stands for a value: 5cm, 0.5kg, (x+3)cm, |x|cm, [x+1]cm, \frac{x}{2}cm, 5\sqrt{2}cm;
 *       - glued to a whole-number power of one of these or of a letter: 10^5km, x^2cm^2;
 *       - after a space, typed or a command (\, ~ …), that follows any of the above or a letter: 5 cm, 5\,cm, x cm,
 *         16\pi cm^2;
 *       - alone in round brackets, sized or not, in any of these places: 12 (cm^2), 12\left(cm^2\right).
 *       A relation, an arrow, an operator or a punctuation mark stands for no value, however it is written, so in
 *       x \not= cm, a \overset{def}{=} km, A \xrightarrow{f} cm, x \mathbin{+} km and x {=} cm the letters stay
 *       a product. A closing bar is the second of two (|x|cm) or one written \right| or \rvert.
 *    b. A one-letter unit (m, g, s, h, t, l, L) is ambiguous: in school mathematics 3m+2, 2g, 5t, 4s, 2h and 2l are
 *       far more often "3 times m", and they stay italic. The letter is a unit in three places only:
 *       - after a number and a spacing command: 5\,m, 5~g, 5\ s. A typed space is not enough, because TeX ignores
 *         it and "3 m + 2" is still algebra. (A number is digits, \pi, or a fraction or root of numbers: \frac{3}{4},
 *         \frac{-1}{2}, \sqrt{2.5}.)
 *       - inside a compound unit, units joined by / or by a product dot (\cdot, ·), that has a unit of two or more
 *         letters or a capital one (L, N, J, W, V) in it, and in m/s: 12 km/h, 5 g/cm^3, 3 m/min, 5 g/L, 3m/s^2,
 *         5\,N/m^2, 5\,J/g, 5\,kg\cdot m/s^2, 5\,N\cdot m. Other quotients of single letters are fractions of
 *         variables (2s/t, 3m/h, 3m/n), and t is never part of a compound: 6km/t divides a distance by a time t.
 *         A product dot takes only m, s and h as one-letter factors (N·m, kW·h): in 5kg\cdot g the g is a quantity
 *         (and so, by rule d, kg is k·g).
 *       - after a number, when the formula has a unit of the same kind of quantity (rule a) that is not a product
 *         (rule d), or one the author set upright (\mathrm{cm^2}, \mathrm{km/h}, \text{cm}): 1m = 100cm,
 *         x = 1m + 50cm, 2 kg 300 g, 2h 30min, \frac{100m}{5s} = 20m/s, 1m = 100\,\text{cm}. "3m + 2" has no unit
 *         and "2h = 10cm" has none of a time. A variable on the letter's own side of the equation makes that side
 *         algebra (x + 2m = 5cm), also from inside a fraction or another command on it (\frac{x}{2m} + 5cm), and a
 *         letter inside brackets is a variable, because a unit after the bracket measures all of it: (3m + 5)cm,
 *         |3m + 5|cm, (\frac{2m}{3} + 5)cm.
 *       In all three no letter or bracket may follow (rule c): in "5t cm" and "3m (cm)" the letter is a variable that
 *       carries the unit.
 *    c. A unit may carry a whole-number power (cm^2, m/s^2). It ends a quantity, so nothing it could multiply or be
 *       applied to may follow it, however far a space puts it: no letter, opening bracket (round, square, brace,
 *       angle, an opening bar, also sized: \left(, \bigl(, \big(), value (\frac, \sqrt, \pi, a group), index or
 *       prime. So 2km(k+1), 2km\bigl(x+1\bigr), 2km x + 1, 5cm_1, 2 min (a, b) and 5 cm A are left alone, while
 *       "2 kg 300 g" and "5 cm, x = 2" have units.
 *    d. A unit spelled with a letter that the same formula uses as a variable is a product, wherever that variable
 *       stands: 4km + 2k + 2m + 1, k^2 = 4km, \frac{|2km - 1|}{\sqrt{m^2 + 1}}. So "x = 5cm" and "a = 3cm" are
 *       units and "c = 5cm" stays italic, as it was. A one-letter candidate of rule b that is turned down for the
 *       variable beside it or for its bracket is such a variable.
 *    A typed space never changes how letters group, because TeX ignores it: cm ^2 is cm^2, km / h is km/h, and
 *    2km x is 2kmx. It only tells, in front of a unit, that the author wrote it as a word of its own (x cm, where xcm
 *    is x·c·m). A % comment is not even a space: TeX drops it, so x%⏎cm is xcm. Units are not looked for inside
 *    subscripts and superscripts. Each formula is read on its own: what the sentence around it says is not known
 *    here, so "4km" alone in its $…$ is a unit even where k and m are numbers, and a one-letter unit alone (100m)
 *    stays italic.
 *
 * What is never touched
 * - Lowercase letters outside units: variables stay italic.
 * - Anything the author styled: \text{…}, \mathrm{…}, \mathit{…}, \mathbf{…}, \mathbb{…}, \operatorname{…}, {\rm …},
 *   as far as KaTeX carries the style. An old font switch (\rm \bf \it \sf \tt \cal) styles the rest of its group
 *   up to an infix (\over, \choose, \atop, \brace, \brack, \above), a cell boundary &, \right, \end, the ] of an
 *   optional argument, and in the cell of an environment the end of its row (\\, \cr, \newline): in
 *   {\rm A \over B} and \begin{cases} \rm A & B \end{cases} the B is not styled. KaTeX carries no font into an
 *   environment or a box (\boxed{…}, $…$ inside \text{…}): letters there are read again.
 *   (So a capital that must stay italic can be written \mathnormal{A}, and a unit this module does not see can be
 *   written 5\,\mathrm{m} or 5\text{m}.)
 * - Command names, environment names, and arguments that are not mathematics: colours, lengths (\hspace{2pt}, \\[2pt],
 *   \kern 3pt, \rule{1cm}{1pt}), \tag, \label. A % comment between a command and its *, [option] or length is
 *   passed over, as KaTeX passes over it.
 *
 * Cases decided on purpose (independent audit of 2026-12-11, its P2 list)
 * - "a = 3cm, b = 4cm, c = 5cm" keeps all three cm italic (rule d): the side c is a variable, and the same shape is
 *   algebra in k = 4km. \sum_{k=1}^{n} 5km and \lim_{m \to \infty} 5cm are products too: an index or a limit
 *   variable is there to be used in the body. Written 5\,\mathrm{cm}, every unit is upright.
 * - The kind of quantity that lets a one-letter unit through (rule 2b, third case) is gathered from the whole formula
 *   and from units the author set upright, not from one list only: \frac{100km}{2h} = 50km/h. The letter must still
 *   pass every test of its own list, and the side a fraction stands on is its side: in \frac{x}{2m} + 5cm, as in
 *   x/2m + 5cm, the m is a variable.
 * - A number may be a fraction or root of decimals, signed or spaced numbers: \frac{1.5}{2}\,m, \sqrt{2.5}\,m.
 * - Closing brackets other than ) carry a unit: ], \}, a closing bar (|x|cm, \left|x\right|cm, [x+1]cm).
 * - Lowercase units beyond the list: mol, atm, rad and cc only. nm, ms, dm and hr are products in school
 *   mathematics (2nm, x\,dm, 2\pi hr), ha is the area \frac{1}{2}ha, and sec is the secant typed without \.
 * - Mixed-case units (dL, GHz, MPa, mA, kV, eV, MeV …) are listed whole, so that none is drawn half upright.
 *   Units in capitals only (MW, GB) are upright already as capitals and are not listed, so that a power after them
 *   stays on the last capital (MB^2 is M·B²). One capital is listed where it anchors a compound unit: N, J, W, V.
 * - A capital with an accent is a capital; a lowercase letter with an accent stays italic and spells no unit.
 *
 * The rewrite never throws and is idempotent. A formula it cannot read safely (unbalanced braces, an environment
 * without its \end, macro definitions, \verb, a commutative diagram) is returned exactly as given.
 */

/**
 * The units of school mathematics and science, one line per kind of quantity (length, mass, volume, time); the last
 * line has units that share no kind with a one-letter unit. A whole run of letters must match, so "kmn" is not km.
 * One-letter units follow rule 2b.
 */
const UNIT_KINDS = [
  'mm cm km m',
  'mg kg g t',
  'mL kL dL cL ml l L cc',
  'min s h',
  'N kN J kJ cal kcal W mW kW Wh kWh MWh GWh V mV kV mA mAh eV keV MeV GeV Hz kHz MHz GHz Pa hPa kPa MPa GPa mmHg dB'
    + ' ppm mol atm rad',
];
const KIND = new Map<string, number>();
UNIT_KINDS.forEach((line, kind) => { for (const unit of line.split(' ')) KIND.set(unit, kind); });
/** One-letter lowercase units, the ambiguous ones of rule 2b; and those a product dot may take (N·m, W·s, kW·h). */
const AMBIGUOUS = /^[a-z]$/;
const FACTORS = new Set(['m', 's', 'h']);

type Tok = { k: 'word' | 'sym' | 'open' | 'close' | 'space' | 'comment' | 'char'; s: string };

/** KaTeX's own token classes: \word, \symbol, whitespace, a % comment, any other character with its combining marks. */
const LEX = /\\[a-zA-Z@]+|\\[\uD800-\uDBFF][\uDC00-\uDFFF]|\\[^]|[ \t\r\n]+|%[^\n]*\n?|(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^])[\u0300-\u036f]*/g;

function tokenize(tex: string): Tok[] {
  const toks: Tok[] = [];
  for (const [s] of tex.matchAll(LEX)) {
    const k: Tok['k'] = s.length > 1 && s[0] === '\\' ? (/^\\[a-zA-Z@]/.test(s) ? 'word' : 'sym')
      : s === '{' ? 'open' : s === '}' ? 'close' : /^[ \t\r\n]/.test(s) ? 'space' : s[0] === '%' ? 'comment' : 'char';
    toks.push({ k, s });
  }
  return toks;
}

/**
 * How a command takes its arguments, one letter each: m = mathematics (restyled), f = mathematics in a font the
 * author chose (copied as written: \mathrm, \mathbf …), n = mathematics in a new box, where KaTeX carries no font
 * (\boxed), e = the rows of an environment (\substack), o = opaque (a colour, a length, a name: copied as written),
 * t = text (copied, except mathematics between $…$). A leading [m] or [o] is an optional [argument]. A command
 * that is not listed takes none (\angle, \times, \alpha), and so does one KaTeX 0.16 does not know (\mbox): KaTeX
 * draws its name in red and reads the braces after it as mathematics.
 * The list follows KaTeX 0.16. It matters when an argument is a bare letter (\vec A, \frac AB): the letter must then
 * stay one argument, so it is wrapped as a group of its own.
 *
 * What the command makes of its mathematics (its role) decides whether a unit may follow it (rule 2a) and whether
 * it separates the sides of an equation: ord draws a value (\frac, \sqrt, \vec, accents), wrap draws its last
 * argument with something added and is what that argument is (\textcolor{red}{5} is a value, \overset{?}{=} a
 * relation), rel is a relation, an arrow or a punctuation mark, bin an operator or a single bracket.
 */
type ArgKind = 'm' | 'f' | 'n' | 'e' | 'o' | 't';
type Role = 'ord' | 'wrap' | 'rel' | 'bin';
const SIGNATURE = new Map<string, { pattern: string; role: Role }>();
const sign = (pattern: string, names: string, role: Role = 'ord') => { for (const name of names.split(' ')) SIGNATURE.set('\\' + name, { pattern, role }); };
sign('m', 'overline underline vec hat bar tilde dot ddot dddot ddddot acute grave breve check mathring widehat widetilde widecheck'
  + ' overrightarrow overleftarrow Overrightarrow overleftrightarrow overgroup overlinesegment overleftharpoon overrightharpoon'
  + ' underrightarrow underleftarrow underleftrightarrow undergroup underlinesegment utilde overbrace underbrace overbracket'
  + ' underbracket cancel bcancel xcancel phase sout bra ket braket Bra Ket Braket set Set textcircled'
  + " ' ` ^ ~ = . \" u c r H v");
// \pmb only thickens what is inside it with a shadow; it keeps KaTeX's math font, so a capital there is still italic.
sign('m', 'phantom hphantom vphantom mathllap mathrlap mathclap vcenter mathord mathinner pmb blue orange pink red green gray'
  + ' purple kaBlue kaGreen', 'wrap');
// KaTeX's lettered colour macros, \blueA{…} to \grayI{…}
for (const hue of 'blue teal green gold red maroon purple mint gray'.split(' ')) for (const tone of 'ABCDEFGHI') sign('m', hue + tone, 'wrap');
sign('m', 'not mathrel mathpunct', 'rel');
sign('m', 'mathbin mathopen mathclose mathop pmod pod mod', 'bin');
sign('n', 'boxed');                                            // \fbox{$\displaystyle …$} in KaTeX
sign('e', 'substack', 'bin');                                  // \begin{subarray}{c} … \end{subarray} in KaTeX
sign('mm', 'frac dfrac tfrac cfrac binom dbinom tbinom');
sign('mm', 'overset underset', 'wrap');                        // what is set over or under: = or a value
sign('mm', 'stackrel', 'rel');
sign('mmmm', 'mathchoice', 'wrap');
sign('[m]m', 'sqrt');
sign('[m]m', 'xrightarrow xleftarrow xRightarrow xLeftarrow xleftrightarrow xLeftrightarrow xhookrightarrow xhookleftarrow xmapsto'
  + ' xrightharpoonup xrightharpoondown xleftharpoonup xleftharpoondown xrightleftharpoons xleftrightharpoons xlongequal'
  + ' xtwoheadrightarrow xtwoheadleftarrow xtofrom xrightleftarrows xrightequilibrium xleftequilibrium', 'rel');
sign('[o]m', 'smash', 'wrap');
sign('f', 'mathrm mathit mathbf mathnormal mathsf mathtt mathbb mathcal mathfrak mathscr mathsfit Bbb bold frak boldsymbol bm'
  + ' operatorname operatornamewithlimits');
sign('o', 'color hspace begin end label ref eqref url');
sign('t', 'text textrm textbf textit textsf texttt textnormal textup textmd emph hbox fbox tag llap rlap clap underbar angl');
sign('om', 'textcolor href htmlClass htmlId htmlStyle htmlData', 'wrap');
sign('ot', 'colorbox raisebox');
sign('oot', 'fcolorbox');
sign('[o]oo', 'rule');
sign('[o]o', 'includegraphics');
sign('oooomm', 'genfrac');

const words = (list: string) => new Set(list.split(' '));
/** Commands that redefine or re-read TeX itself: a formula that uses one is returned as written. */
const UNSAFE = words('\\def \\gdef \\edef \\xdef \\let \\futurelet \\global \\long \\newcommand \\renewcommand \\providecommand \\verb \\char'
  + ' \\expandafter \\noexpand \\TextOrMath \\tmspace \\message \\errmessage \\show');
/** Old font switches style the rest of their scope ({\rm cm}, {\bf A}): that rest is the author's styling. */
const FONT_SWITCH = words('\\rm \\bf \\it \\sf \\tt \\cal');
/** Where KaTeX ends the scope of a font switch, besides } and the end of the list it is in. */
const ENDS_SWITCH = words('& \\end \\over \\choose \\atop \\brace \\brack \\above');
/** … and, in the cell of an environment, the end of the row. */
const ENDS_ROW = words('\\\\ \\cr \\newline');
/** Commands followed by a bare TeX length (\kern 3pt, \hskip-1em), whose "pt" or "cm" is not a unit of the formula. */
const TAKES_LENGTH = words('\\kern \\mkern \\hskip \\mskip \\above');
/** May be written with a star: \operatorname*{…}, \hspace*{…}, \tag*{…}. */
const STARRED = words('\\operatorname \\hspace \\tag');
/** Spacing an author puts between a number and its unit. \quad and \qquad separate formulas and are not in the list. */
const SPACING = words('\\, \\: \\; \\> \\thinspace \\medspace \\thickspace \\enspace \\nobreakspace \\space');
/** Upright text an author may write a unit in: what it holds tells a kind of quantity (rule 2b). */
const UNIT_TEXT = words('\\mathrm \\text \\textrm \\textup \\textnormal');
/**
 * What keeps the two sides of it together in one sum or product (the "side of an equation" of rule 2b), besides
 * numbers, letters, groups and commands with arguments. Anything else separates: =, <, a comma, \to, \quad, Hangul …
 */
const TIES = words('+ - \u2212 \u00b1 ( ) . / * ! [ ] \u00b0 \u00d7 \u00f7 \u00b7 \\pm \\mp \\times \\div \\cdot \\pi \\% \\left \\right'
  + ' \\bigl \\Bigl \\biggl \\Biggl \\bigr \\Bigr \\biggr \\Biggr \\big \\Big \\bigg \\Bigg \\lparen \\rparen \\lbrack \\rbrack');
/** A product dot between units: N\cdot m, N·m. */
const DOTS = words('\\cdot \u00b7');
/** Brackets, and which way they face; a bar faces as the sizer before it says, or else by turns (|x|). */
type Delim = 'open' | 'close' | 'bar' | 'dbar';
const DELIM = new Map<string, Delim>();
for (const d of '( [ \\{ \\lbrace \\lbrack \\lparen \\langle \\lfloor \\lceil \\lgroup \\lvert \\lVert'.split(' ')) DELIM.set(d, 'open');
for (const d of ') ] \\} \\rbrace \\rbrack \\rparen \\rangle \\rfloor \\rceil \\rgroup \\rvert \\rVert'.split(' ')) DELIM.set(d, 'close');
for (const d of ['|', '\\vert']) DELIM.set(d, 'bar');
for (const d of ['\\|', '\\Vert']) DELIM.set(d, 'dbar');
DELIM.set('\\mathopen', 'open');
DELIM.set('\\mathclose', 'close');
/** The commands that size the bracket after them, by the side they set it on. */
type Sizer = 'left' | 'right' | 'plain' | 'middle';
const SIZER = new Map<string, Sizer>();
for (const [side, names] of [['left', 'left bigl Bigl biggl Biggl'], ['right', 'right bigr Bigr biggr Biggr'], ['plain', 'big Big bigg Bigg'],
  ['middle', 'middle bigm Bigm biggm Biggm']] as const) for (const name of names.split(' ')) SIZER.set('\\' + name, side);

/**
 * Whitespace as TeX reads it between the parts of a number or a power: spaces, and % comments, which it drops. A
 * comment runs to the end of its line, so it can be matched one way only; and no two of these stand side by side in
 * a pattern, so that a long run of spaces cannot be split between them (patterns stay linear on any input).
 */
const W = String.raw`(?:\s|%[^\n]*(?:\n|$))*`;
/** A whole-number power, ^2, ^{2}, ^{-1}: the only script a unit carries, and the only one it may be glued to. */
const POWER = new RegExp(String.raw`^${W}(?:\d|\{${W}(?:-${W})?\d+${W}\})$`);
/**
 * Numbers that are not written with digits alone: \pi, and a fraction or a root of numbers (\frac{3}{4}, \sqrt{2},
 * \frac{-1}{2}, \frac{1.5}{2}, \sqrt{2.5}, \frac{\pi}{2}). Only these commands are tested (NUMERIC_COMMANDS).
 */
const IN_BRACES = String.raw`(?:-${W})?(?:(?:\d+(?:\.\d+)?|\.\d+)(?:${W}\\pi)?|\\pi)`;
const NUMBER_ARG = String.raw`(?:\d|\{${W}${IN_BRACES}${W}\})`;
const NUMERIC = new RegExp(String.raw`^\\(?:pi|[dtc]?frac${W}${NUMBER_ARG}${W}${NUMBER_ARG}|sqrt${W}(?:\[${W}${IN_BRACES}${W}\]${W})?${NUMBER_ARG})$`);
const NUMERIC_COMMANDS = words('\\pi \\frac \\dfrac \\tfrac \\cfrac \\sqrt');
/** The braces of a command's argument, behind the spaces and comments TeX skips: what the author wrote inside. */
const BRACED = new RegExp(String.raw`^${W}\{([^]*)\}$`);
/** The name in \begin{…}. */
const ENVIRONMENT = new RegExp(String.raw`^\\begin${W}\{\s*([a-zA-Z]*\*?)\s*\}$`);
const LOWERCASE = /^[a-z]$/;

/** A Latin letter's case: A–Z, a–z, or one of them with accents, precomposed (Á) or not (A + U+0301). */
function caseOf(c: string): 'upper' | 'lower' | undefined {
  if (c.length === 1 && c < '\u0080') return /[A-Z]/.test(c) ? 'upper' : /[a-z]/.test(c) ? 'lower' : undefined;
  const plain = c.normalize('NFD');
  return /^[A-Z][\u0300-\u036f]+$/.test(plain) ? 'upper' : /^[a-z][\u0300-\u036f]+$/.test(plain) ? 'lower' : undefined;
}

/**
 * One element of a math list, in reading order.
 * L a Latin letter (the only thing ever restyled; `cap` a capital), or with `upright` the letters of a \mathrm{…} that
 * is already there · D a digit · G a gap: typed whitespace (`comment`: a % comment, which TeX does not even see), or
 * with `cmd` a spacing command · S a script with its argument (`power`: a whole-number power) · P a prime · R the
 * rest, final as written.
 * On R: `tie` it does not separate the sides of an equation (see TIES) · `value` it stands for a quantity a unit may
 * follow (\frac{x}{2} cm, {2x}cm) · `numeric` it is a number (\pi, \frac{3}{4}: NUMERIC) · `delim` a bracket ·
 * `sizer` \left, \bigl … On R and S: `vars` a variable stands inside it, `lists` the lists read inside it.
 *
 * Upright letters are left as written but read like any other letter. A list therefore reads the same before and
 * after this module has been through it, and the same decisions are taken again: that is what makes it idempotent.
 */
type Item = {
  k: 'L' | 'D' | 'G' | 'S' | 'P' | 'R'; s: string; upright?: string; cap?: boolean; comment?: boolean; cmd?: boolean;
  power?: boolean; tie?: boolean; value?: boolean; numeric?: boolean; delim?: Delim; sizer?: Sizer; vars?: boolean;
  /** The lists read inside it (a fraction's numerator and denominator …), by number: [first, after the last). */
  lists?: [number, number];
};
/** The letters an L item stands for. */
const lettersOf = (it: Item) => it.upright ?? it.s;
const isQuantity = (it: Item) => it.k === 'L' || it.k === 'D' || (it.k === 'R' && (!!it.value || !!it.numeric));

/** What a list or an argument holds: something that stands for a quantity; something that separates sides. */
type Held = { quantity: boolean; separates: boolean };
const hold = (items: Item[]): Held => ({ quantity: items.some(isQuantity), separates: items.some((it) => it.k === 'R' && !it.tie) });

/**
 * What the formula says as a whole. Rule 2d needs every variable of the formula before one unit in it can be decided,
 * and rule 2b every kind of quantity its units have, so a formula that may have a unit is read twice: first to gather
 * its variables and units, then to decide (`decide`).
 */
type Formula = {
  /** The lowercase letters that stand as variables anywhere in the formula. */
  variables: Set<string>;
  /** How many of them have been read so far; an item that raises the count has a variable inside it. */
  seen: number;
  /** Letters that may be a unit were found (one-letter candidates of the third case of 2b alone do not count). */
  mayHaveUnits: boolean;
  /** The units of the first reading that are no one-letter candidates, with their letters (`styled`: by the author). */
  cues: Array<{ letters: string; kinds: number[]; styled: boolean }>;
  /** For the second reading: the kinds of quantity of the cues that are no products (rule 2d). */
  kinds: Set<number>;
  /**
   * Lists inside an item that stands on an algebra side or in brackets of the list around it (the x of \frac{x}{2m}
   * makes the fraction algebra): +1 where such a run of list numbers starts, -1 after it ends. For the second reading,
   * `algebraic` holds the lists that fall in a run; a one-letter candidate there is a variable (rule 2b).
   */
  marks: number[];
  algebraic: boolean[];
  /** The one-letter candidates of the first reading that are not turned down in their own list: [list, letter]. */
  candidates: Array<[number, string]>;
  decide: boolean;
};

const variable = (formula: Formula, letter: string) => { formula.variables.add(letter); formula.seen += 1; };

const isClose = (t: Tok) => t.k === 'close';
const isBracketStart = (t: Tok) => t.k === 'char' && t.s === '[';
const isBracketEnd = (t: Tok) => t.k === 'char' && t.s === ']';
const isDollar = (t: Tok) => t.k === 'char' && t.s === '$';
const isMathEnd = (t: Tok) => t.k === 'sym' && t.s === '\\)';
const isEnd = (t: Tok) => t.k === 'word' && t.s === '\\end';

/** Thrown to give up on a formula; `normalizeMathTypography` then returns it as written. */
const UNREADABLE = new Error('unreadable LaTeX');

/** The kinds of quantity of a unit the author wrote upright, km/h in \mathrm{km/h}; none if it is not one. */
function unitKinds(inside: string): number[] | undefined {
  if (!/[a-z]/.test(inside)) return undefined;                 // \mathrm{L} may well be a point
  const kinds = inside.replace(/\^\s*(?:\d|\{\s*-?\d+\s*\})/g, '').split(/\/|\\cdot|\u00b7/).map((word) => KIND.get(word.trim()));
  return kinds.every((kind) => kind !== undefined) ? kinds as number[] : undefined;
}

function rewrite(toks: Tok[], formula: Formula): string {
  let p = 0;
  /**
   * The list being read: what ends it, whether it is the cell of an environment (whose rows end a font switch), and
   * how many \left … \right it has open there (inside one, KaTeX knows no rows).
   */
  let frame = { end: (_t: Tok) => false, rows: false, lefts: 0 };
  /** Inside what the author styled: letters are copied as written, and they are no variables. */
  let styled = false;
  /** What the list or argument read last holds. */
  let held: Held = { quantity: false, separates: false };
  /** Lists are numbered in reading order, the same in both readings. */
  let lists = 0;
  const fail = (): never => { throw UNREADABLE; };
  /** The token that must end what was just read: a closing brace, a ], a $, an \end. */
  const expect = (end: (t: Tok) => boolean): string => (p < toks.length && end(toks[p]) ? toks[p++].s : fail());
  /** Reads with the author's styling on or off. */
  const inStyle = <T,>(on: boolean, read: () => T): T => {
    const outer = styled;
    styled = on;
    const result = read();
    styled = outer;
    return result;
  };

  /** Tokens copied as written, up to `end` or to the brace that closes the surrounding group. */
  const copy = (end: (t: Tok) => boolean): string => {
    let depth = 0, s = '';
    for (; p < toks.length; p++) {
      const t = toks[p];
      if (depth === 0 && (end(t) || t.k === 'close')) break;
      depth += t.k === 'open' ? 1 : t.k === 'close' ? -1 : 0;
      s += t.s;
    }
    return s;
  };

  /** The inside of a text argument: copied as written, except where it is mathematics again: $…$, \(…\), \boxed{…}. */
  const text = (units: boolean): string => {
    let depth = 0, s = '';
    for (;;) {
      const t = toks[p];
      if (!t || (t.k === 'close' && depth === 0)) return s;
      p++;
      s += t.s;
      if (t.k === 'open') depth++;
      else if (t.k === 'close') depth--;
      else if (isDollar(t)) s += inStyle(false, () => list(isDollar, units)) + expect(isDollar);
      else if (t.k === 'sym' && t.s === '\\(') s += inStyle(false, () => list(isMathEnd, units)) + expect(isMathEnd);
      else if (t.k === 'word' && t.s === '\\boxed') s += argument('n', units);
    }
  };

  /** One argument as TeX takes it: the next {group}, or else the next single token. */
  const argument = (kind: ArgKind, units: boolean): string => {
    let s = '';
    while (toks[p]?.k === 'space' || toks[p]?.k === 'comment') s += toks[p++].s;
    held = { quantity: false, separates: false };
    const t = toks[p];
    if (!t || t.k === 'close') return s;                       // nothing to take: KaTeX reports it, as it did before
    const style = kind === 'f' || (kind === 'm' && styled);    // n and e start afresh: KaTeX carries no font there
    p++;
    if (t.k === 'open') {
      const inside = kind === 'o' ? copy(isClose) : kind === 't' ? text(units) : inStyle(style, () => list(isClose, units, kind === 'e'));
      return s + '{' + inside + expect(isClose);
    }
    if (kind === 'o' || kind === 't' || kind === 'f') return s + t.s;
    if (t.k === 'char') {                                       // one character, as TeX takes it: \frac ab, x_n, \not=
      const letter = caseOf(t.s), digit = /^\d$/.test(t.s);
      held = { quantity: !!letter || digit, separates: !letter && !digit && !TIES.has(t.s) };
      if (letter === 'lower' && !style) variable(formula, t.s);
      return s + (letter === 'upper' && !style ? `{\\mathrm{${t.s}}}` : t.s);   // \vec A, x_A: a bare \mathrm would take over the slot
    }
    p--;                                                        // a command: \vec\alpha, \frac\pi2
    const it = inStyle(style, () => item(units));
    held = hold([it]);
    return s + it.s;
  };

  /** An optional [argument], if one follows. It ends at the first ] outside braces, as in TeX. */
  const optional = (kind: 'm' | 'o', units: boolean): string => {
    let q = p;
    while (toks[q]?.k === 'space' || toks[q]?.k === 'comment') q++;
    if (!toks[q] || !isBracketStart(toks[q])) return '';
    let s = '';
    while (p <= q) s += toks[p++].s;
    return s + (kind === 'm' ? list(isBracketEnd, units) : copy(isBracketEnd)) + expect(isBracketEnd);
  };

  /** A TeX length written without braces: \kern 3pt, \hskip -1.5em. KaTeX reads past % comments anywhere in it. */
  const length = (): string => {
    let s = '';
    const skip = (spaces: boolean) => { while (toks[p]?.k === 'comment' || (spaces && toks[p]?.k === 'space')) s += toks[p++].s; };
    const take = (re: RegExp) => {
      skip(false);
      if (toks[p]?.k !== 'char' || !re.test(toks[p].s)) return false;
      s += toks[p++].s;
      return true;
    };
    skip(true);
    if (toks[p]?.k === 'open') { p++; return s + '{' + copy(isClose) + expect(isClose); }
    while (take(/^[-+.\d]$/));
    skip(true);
    for (let n = 0; n < 2 && take(LOWERCASE); n++);
    return s;
  };

  /**
   * The scope of an old font switch, as KaTeX takes it (see the header): the author's styling, copied as written.
   * \left … \right and \begingroup … \endgroup inside it are read whole.
   */
  const switched = (units: boolean): string => {
    const { end } = frame, rows = frame.rows && frame.lefts === 0;
    return inStyle(true, () => {
      let s = '', open = 0;
      for (;;) {
        const t = toks[p];
        if (!t || t.k === 'close' || end(t)) return s;
        if (t.s === '\\left' || t.s === '\\begingroup') open++;
        else if (t.s === '\\right' || t.s === '\\endgroup') { if (open-- === 0) return s; }
        else if (open === 0 && t.k !== 'space' && (ENDS_SWITCH.has(t.s) || (rows && ENDS_ROW.has(t.s)))) return s;
        s += item(units).s;
      }
    });
  };

  /** The body of \begin{…} up to its \end{…}: a list of its own, in which KaTeX carries no font. */
  const environment = (head: string, units: boolean): Item => {
    let s = head;
    const name = ENVIRONMENT.exec(s)?.[1] ?? '';
    if (name === 'CD') return fail();                          // a commutative diagram writes its arrows with letters (@VVV)
    // The column letters of an array are not mathematics: \begin{array}{lcr}, \begin{pmatrix*}[r].
    if (/^(?:d?array|subarray|alignat\*?|alignedat)$/.test(name)) s += argument('o', units);
    else if (name.endsWith('matrix*')) s += optional('o', units);
    s += inStyle(false, () => list(isEnd, units, true));
    s += expect(isEnd) + argument('o', units);
    return { k: 'R', s, tie: false };
  };

  const command = (name: string, units: boolean): Item => {
    if (UNSAFE.has(name) || name.includes('@')) return fail();
    let s = name;
    if (STARRED.has(name)) {
      let q = p;
      while (toks[q]?.k === 'space' || toks[q]?.k === 'comment') q++;
      if (toks[q]?.k === 'char' && toks[q].s === '*') while (p <= q) s += toks[p++].s;
    }
    if (FONT_SWITCH.has(name)) return { k: 'R', s: s + switched(units), tie: true };
    if (name === '\\mathrm') {                                  // \mathrm{cm}, \mathrm A: letters that are upright already
      let q = p, letters = '';
      while (toks[q]?.k === 'space' || toks[q]?.k === 'comment') q++;
      const braced = toks[q]?.k === 'open';
      if (braced) q++;
      while (toks[q]?.k === 'char' && caseOf(toks[q].s) && (braced || !letters)) letters += toks[q++].s;
      if (letters && (!braced || toks[q++]?.k === 'close')) {
        while (p < q) s += toks[p++].s;
        return { k: 'L', s, upright: letters };
      }
    }
    if (TAKES_LENGTH.has(name)) return { k: 'R', s: s + length(), tie: true };
    if (SPACING.has(name)) return { k: 'G', s, cmd: true };
    const signature = SIGNATURE.get(name);
    if (signature === undefined) {
      return { k: 'R', s, tie: TIES.has(name), numeric: name === '\\pi', delim: DELIM.get(name), sizer: SIZER.get(name) };
    }
    const { pattern, role } = signature;
    let i = 0, last = '';
    if (pattern[0] === '[') { s += optional(pattern[1] as 'm' | 'o', units); i = 3; }
    for (; i < pattern.length; i++) s += (last = argument(pattern[i] as ArgKind, units));
    if (name === '\\begin') return environment(s, units);
    if (UNIT_TEXT.has(name) && !formula.decide) {
      const kinds = unitKinds(BRACED.exec(last)?.[1] ?? '');
      if (kinds) { formula.cues.push({ letters: '', kinds, styled: true }); formula.mayHaveUnits = true; }
    }
    if (pattern.includes('t')) return { k: 'R', s, tie: false };                     // text separates, like Hangul
    if (!/[mne]/.test(pattern)) return { k: 'R', s, tie: name !== '\\end' };         // styled letters, a colour, a length
    if (role === 'rel') return { k: 'R', s, tie: false };
    if (role === 'bin') return { k: 'R', s, tie: true, delim: DELIM.get(name) };
    if (role === 'wrap') return { k: 'R', s, tie: !held.separates, value: held.quantity };
    return { k: 'R', s, tie: true, value: true, numeric: NUMERIC_COMMANDS.has(name) && NUMERIC.test(s) };
  };

  const symbol = (s: string): Item => {
    if (SPACING.has(s) || /^\\\s$/.test(s)) return { k: 'G', s, cmd: true };
    if (s === '\\\\') {        // \\[2pt]: a length, also behind a % comment, which KaTeX does not see; not behind a space
      let q = p;
      while (toks[q]?.k === 'comment') q++;
      return { k: 'R', s: s + (toks[q] && isBracketStart(toks[q]) ? optional('o', false) : '') };
    }
    if (SIGNATURE.has(s)) return { k: 'R', s: s + argument('m', false), tie: true };                         // text accents: \'A
    return { k: 'R', s, tie: TIES.has(s), delim: DELIM.get(s) };
  };

  const item = (units: boolean): Item => {
    const t = toks[p++];
    if (t.k === 'space') return { k: 'G', s: t.s };
    if (t.k === 'comment') return { k: 'G', s: t.s, comment: true };
    if (t.k === 'open') {
      const inside = list(isClose, units);
      return { k: 'R', s: '{' + inside + expect(isClose), tie: true, value: held.quantity };
    }
    if (t.k === 'close') return fail();                        // a brace that closes nothing
    if (t.k === 'word') return command(t.s, units);
    if (t.k === 'sym') return symbol(t.s);
    const c = t.s;
    const letter = caseOf(c);
    if (letter) return { k: 'L', s: c, cap: letter === 'upper' };
    if (/^[0-9]$/.test(c)) return { k: 'D', s: c };
    if (c === '^' || c === '_') { const arg = argument('m', false); return { k: 'S', s: c + arg, power: c === '^' && POWER.test(arg) }; }
    if (c === "'") return { k: 'P', s: c };
    if (c === '~') return { k: 'G', s: c, cmd: true };
    if (c === '$') return fail();                              // mathematics inside mathematics: KaTeX refuses it too
    return { k: 'R', s: c, tie: TIES.has(c), delim: DELIM.get(c) };
  };

  /** One math list, up to (not including) the token that ends it, restyled. `rows`: the body of an environment. */
  const list = (end: (t: Tok) => boolean, units: boolean, rows = false): string => {
    const id = lists++;
    const outer = frame;
    frame = { end, rows, lefts: 0 };
    const items: Item[] = [];
    while (p < toks.length && !end(toks[p])) {
      const before = formula.seen, first = lists;
      const it = item(units);
      if (formula.seen > before) it.vars = true;
      if (lists > first) it.lists = [first, lists];
      if (it.s === '\\left' || it.s === '\\begingroup') frame.lefts++;
      else if ((it.s === '\\right' || it.s === '\\endgroup') && frame.lefts > 0) frame.lefts--;
      items.push(it);
    }
    frame = outer;
    const out = styled ? items.map((it) => it.s).join('') : restyle(items, units, formula, id);
    held = hold(items);
    return out;
  };

  return list(() => false, true);
}

/**
 * A unit a list may have: its words as [first letter, after the last letter] and their kinds. `weak`: one letter
 * after a number, which is a unit only by the third case of rule 2b; `turnedDown`: and that case does not apply.
 */
type Unit = { parts: Array<[number, number]>; kinds: number[]; weak: boolean; turnedDown: boolean };

/** Marks the letters of `items` that are units by rule 2 of the header, and reports the list's variables. */
function unitLetters(items: Item[], formula: Formula, id: number): boolean[] {
  const owner: number[] = items.map(() => -1);                 // the unit a letter belongs to
  const units: Unit[] = [];
  const is = (it: Item | undefined, s: string) => it?.k === 'R' && it.s === s;
  const isNumber = (it: Item | undefined) => it?.k === 'D' || (it?.k === 'R' && !!it.numeric);
  const isLetter = (it: Item | undefined) => it?.k === 'L';
  /** The first item from `n` on (`step` 1) or back (`step` -1) that is not a typed space: TeX reads past those. */
  const pastTyped = (n: number, step: 1 | -1) => { while (items[n]?.k === 'G' && !items[n].cmd) n += step; return n; };
  /** The first item from `n` on (or back) that is not a space of any kind. */
  const pastGaps = (n: number, step: 1 | -1 = 1) => { while (items[n]?.k === 'G') n += step; return n; };
  const sizer = (n: number) => (items[n]?.k === 'R' ? items[n].sizer : undefined);

  // Which way each bracket faces. A bar | faces as the sizer before it says (\left|, \right|), or else by turns.
  const facing: Array<'open' | 'close' | undefined> = [];
  const bars = { bar: 0, dbar: 0 };
  items.forEach((it, n) => {
    const delim = it.k === 'R' ? it.delim : undefined;
    if (delim === 'open' || delim === 'close') facing[n] = delim;
    else if (delim) {
      const side = sizer(pastGaps(n - 1, -1));
      if (side === 'left' || side === 'right') facing[n] = side === 'left' ? 'open' : 'close';
      else if (side !== 'middle') facing[n] = bars[delim]++ % 2 === 0 ? 'open' : 'close';
    }
  });
  /** An opening bracket starts at `n`: one that faces so, \left or \bigl before any, \big before an opening one. */
  const opens = (n: number) => facing[n] === 'open' || sizer(n) === 'left' || (sizer(n) === 'plain' && facing[pastGaps(n + 1)] === 'open');

  for (let i = 0; i < items.length; i++) {
    if (items[i].k !== 'L' || items[i - 1]?.k === 'L' || owner[i] >= 0) continue;   // only where a run of letters starts
    // unit, or units joined by / or a product dot; each word a whole run of letters, each with at most one power. A
    // typed space before the power or around the joint changes nothing, as in TeX: cm ^2 is cm^2, km / h is km/h.
    const parts: Array<[number, number]> = [], kinds: number[] = [], ends: number[] = [], names: string[] = [], joints: string[] = [];
    for (let at = i, joint = ''; ;) {
      let to = at, word = '';
      for (; items[to]?.k === 'L'; to++) word += lettersOf(items[to]);
      const kind = KIND.get(word);
      if (kind === undefined || (joint === 'dot' && AMBIGUOUS.test(word) && !FACTORS.has(word))) break;
      if (joint) joints.push(joint);
      parts.push([at, to]);
      kinds.push(kind);
      names.push(word);
      const power = pastTyped(to, 1);
      ends.push(items[power]?.power ? power + 1 : to);
      const next = pastTyped(ends[ends.length - 1], 1);
      joint = is(items[next], '/') ? '/' : items[next]?.k === 'R' && DOTS.has(items[next].s) ? 'dot' : '';
      at = pastTyped(next + 1, 1);
      if (!joint || items[at]?.k !== 'L') break;
    }
    if (!parts.length) continue;
    // Rule 2b, compounds: one with t in it, or of one-letter lowercase units only other than m/s, is a fraction or a
    // product of variables. Its first word is then read on its own (6km/t is 6 km over t).
    const ambiguous = names.every((word) => AMBIGUOUS.test(word));
    const speed = names.join(joints[0] ?? '') === 'm/s';
    if (parts.length > 1 && (names.includes('t') || (ambiguous && !speed))) parts.length = kinds.length = names.length = 1;
    const end = ends[parts.length - 1];
    const lone = parts.length === 1 && names[0].length === 1;

    // Alone in round brackets, sized or not: 20 (cm^2), 20 \left( cm^2 \right), 20 \bigl(cm^2\bigr). What stands
    // before and after it is then read before and after the brackets.
    let start = i, tail = end, bracketed = false;
    const opening = pastTyped(i - 1, -1);
    if (!lone && is(items[opening], '(')) {
      const outer = pastTyped(opening - 1, -1), sizedOpen = sizer(outer) === 'left' || sizer(outer) === 'plain';
      let closing = pastTyped(end, 1);
      const sizedClose = sizer(closing) === 'right' || sizer(closing) === 'plain';
      if (sizedClose) closing = pastTyped(closing + 1, 1);
      if (is(items[closing], ')') && sizedOpen === sizedClose) {
        bracketed = true;
        start = sizedOpen ? outer : opening;
        tail = closing + 1;
      }
    }
    // What stands before it: past the gaps (a comment is none, TeX does not see it), then past scripts and primes to
    // what they are attached to (10^5 km, x_1 cm).
    let b = start - 1, cmd = false, spaced = false;
    for (; items[b]?.k === 'G'; b--) { cmd ||= !!items[b].cmd; spaced ||= !items[b].comment; }
    let base = b, powers = true;
    for (; items[base]?.k === 'S' || items[base]?.k === 'P'; base--) powers &&= !!items[base].power;
    const h = items[base];
    const number = isNumber(h);
    const glue = number || facing[base] === 'close' || !!h?.value;   // what a unit may be glued to: 5cm, (x+3)cm, \frac{x}{2}cm
    const quantity = glue || isLetter(h);                      // what it may follow after a space, or as a power: x cm, x^2cm^2
    if (!(spaced ? quantity : base === b ? glue : quantity && powers && !bracketed)) continue;

    // What stands after it (after the bracket for "20 (cm^2)"). A unit ends a quantity: it is not glued to a digit, and
    // past any space (TeX ignores a typed one, and a spacing command does not end a product) nothing follows that it
    // could multiply or be applied to: no letter, opening bracket (also \left…, \bigl…), value, index or prime. So
    // 2km(k+1), 2km x + 1, 2 min (a, b) and 5cm_1 are products, and so are "5t cm" and "3m (cm)" for the letter in
    // front, which carries the unit.
    let glued = tail;
    while (items[glued]?.comment) glued++;
    const after = pastGaps(tail), behind = items[after];
    if (items[glued]?.k === 'D' || isLetter(behind) || behind?.k === 'P' || behind?.k === 'S' || opens(after)) continue;
    if (behind?.k === 'R' && (behind.value || behind.numeric)) continue;

    // Rule 2b. One letter needs a number in front, and no letter behind a slash either: "5\,m/n" is a fraction. With a
    // spacing command it is then a unit; without one it waits for the third case.
    if (lone && (!number || (is(behind, '/') && isLetter(items[pastGaps(after + 1)])))) continue;
    for (const [from, to] of parts) for (let n = from; n < to; n++) owner[n] = units.length;
    units.push({ parts, kinds, weak: lone && !cmd, turnedDown: false });
  }

  // The variables of this list: the lowercase letters that belong to no unit. `side` numbers the sides of its
  // equations (a separator is on none), `depth` counts the brackets around an item.
  const side: number[] = [], depth: number[] = [];
  let sides = 0, open = 0;
  items.forEach((it, n) => {
    const separator = it.k === 'R' && !it.tie;
    if (separator) sides++;
    if (facing[n] === 'close' && open > 0) open--;
    side.push(separator ? -1 : sides);
    depth.push(open);
    if (facing[n] === 'open') open++;
  });
  const lowercase = (n: number) => items[n].k === 'L' && items[n].upright === undefined && !items[n].cap;   // upright letters are no variables
  const free = (n: number) => owner[n] < 0 && lowercase(n);
  const algebra = new Set<number>();                           // the sides a variable stands on
  items.forEach((it, n) => { if (free(n) || it.vars) algebra.add(side[n]); });
  // Rule 2b, third case, the part that turns a letter down for good: it is then a variable of the formula. The side
  // of a list inside a fraction or another item is that of the item: in \frac{x}{2m} + 5cm the m is a variable.
  for (const unit of units) {
    const at = unit.parts[0][0];
    unit.turnedDown = unit.weak && (depth[at] > 0 || algebra.has(side[at]) || !!formula.algebraic[id]);
  }
  items.forEach((it, n) => { if (free(n) || (lowercase(n) && units[owner[n]].turnedDown)) variable(formula, it.s); });
  const spelled = (unit: Unit) => unit.parts.map(([from, to]) => items.slice(from, to).map(lettersOf).join('')).join('');
  if (!formula.decide) {
    formula.mayHaveUnits ||= units.some((unit) => !unit.weak);
    for (const unit of units) {
      if (!unit.weak) formula.cues.push({ letters: spelled(unit), kinds: unit.kinds, styled: false });
      else if (!unit.turnedDown) formula.candidates.push([id, spelled(unit)]);
    }
    items.forEach((it, n) => {
      if (!it.lists || side[n] < 0 || !(algebra.has(side[n]) || depth[n] > 0)) return;
      const [first, after] = it.lists;
      formula.marks[first] = (formula.marks[first] ?? 0) + 1;
      formula.marks[after] = (formula.marks[after] ?? 0) - 1;
    });
    return [];
  }

  // Rule 2d, then the rest of the third case of 2b: a unit of the same kind of quantity in the formula.
  const product = (unit: Unit) => [...spelled(unit)].some((letter) => formula.variables.has(letter));
  const sound = units.map((unit) => !unit.turnedDown && !product(unit) && (!unit.weak || formula.kinds.has(unit.kinds[0])));
  return owner.map((id) => id >= 0 && sound[id]);
}

/** Joins a math list back into LaTeX, wrapping capitals and unit letters in \mathrm{…}. */
function restyle(items: Item[], units: boolean, formula: Formula, id: number): string {
  // In a subscript or superscript there are no units: every lowercase letter is a variable.
  if (!units) for (const it of items) if (it.k === 'L' && it.upright === undefined && !it.cap) variable(formula, it.s);
  const unit = units ? unitLetters(items, formula, id) : [];
  /** A letter to set upright: of a unit, or a capital. Letters that are upright already stay as written. */
  const turns = (n: number) => items[n]?.k === 'L' && items[n].upright === undefined && (unit[n] || !!items[n].cap);
  const word = (from: number, to: number) => items.slice(from, to).map((it) => it.s).join('');
  let out = '';
  for (let i = 0; i < items.length;) {
    if (!turns(i)) { out += items[i++].s; continue; }
    let j = i;
    while (turns(j)) j++;                                      // letters i … j-1 become one upright word
    // A unit keeps its power on the whole word (cm^2). A script or prime after capitals belongs to the last one only
    // (AB^2 is A·B², and AB ' is AB' since TeX reads past a typed space), so that capital gets a group of its own.
    let k = j;
    while (items[k]?.k === 'G' && !items[k].cmd) k++;
    const scripted = items[k]?.k === 'S' || items[k]?.k === 'P';
    const last = !unit[i] && j - i > 1 && scripted ? j - 1 : j;
    out += `\\mathrm{${word(i, last)}}` + (last < j ? `\\mathrm{${word(last, j)}}` : '');
    i = j;
  }
  return out;
}

/**
 * The LaTeX to hand to KaTeX so that capitals and units are upright and lowercase variables italic (rules in the
 * header). Pure, idempotent, and it never throws: a formula it cannot read safely comes back exactly as given.
 */
export function normalizeMathTypography(tex: string): string {
  if (typeof tex !== 'string' || !/[A-Za-z\u00c0-\u024f]/.test(tex)) return tex;
  try {
    const toks = tokenize(tex);
    const formula: Formula = {
      variables: new Set(), seen: 0, mayHaveUnits: false, cues: [], kinds: new Set(), marks: [], algebraic: [], candidates: [], decide: false,
    };
    const capitals = rewrite(toks, formula);                   // first reading: capitals set, variables and units gathered
    if (!formula.mayHaveUnits) return capitals;
    // Lists in an algebra side of the list around them: a one-letter candidate there is a variable of the formula.
    const algebraic: boolean[] = [];
    for (let n = 0, runs = 0; n < formula.marks.length; n++) algebraic[n] = (runs += formula.marks[n] ?? 0) > 0;
    for (const [list, letter] of formula.candidates) if (algebraic[list]) formula.variables.add(letter);
    const kinds = new Set<number>();
    for (const cue of formula.cues) {
      if (cue.styled || ![...cue.letters].some((letter) => formula.variables.has(letter))) for (const kind of cue.kinds) kinds.add(kind);
    }
    return rewrite(toks, { ...formula, kinds, algebraic, decide: true });
  } catch {
    return tex;
  }
}
