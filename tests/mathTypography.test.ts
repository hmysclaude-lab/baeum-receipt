import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import katex from 'katex';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MathText } from '../src/components/MathText.tsx';
import { renderLatexToHtml, splitMathSegments } from '../src/lib/math.ts';
import { normalizeMathTypography } from '../src/lib/mathTypography.ts';

/**
 * The user's rule: in LaTeX formulas, capital letters and units are upright roman and lowercase letters italic.
 * Every case is checked twice: on the LaTeX handed to KaTeX, and on what KaTeX then draws. KaTeX draws an upright
 * letter in a span of class "mathrm" and an italic one in a span of class "mathnormal".
 */

/** The part KaTeX draws (its MathML copy for screen readers comes first and is not looked at). */
const drawn = (html: string) => {
  const at = html.indexOf('class="katex-html"');
  return at < 0 ? html : html.slice(html.indexOf('>', at) + 1);
};
const lettersIn = (html: string, cls: string) =>
  [...drawn(html).matchAll(/<span class="([^"]*)"(?: style="[^"]*")?>([A-Za-z]+)<\/span>/g)]
    .filter((m) => m[1].split(' ').includes(cls))
    .map((m) => m[2])
    .join('');
const upright = (html: string) => lettersIn(html, 'mathrm');
const italic = (html: string) => lettersIn(html, 'mathnormal');
/** KaTeX orders a fraction's spans bottom-up, so letters are compared as a set with counts, not in reading order. */
const sorted = (letters: string) => [...letters].sort().join('');

/**
 * The structure KaTeX builds: its MathML with the font variants and the grouping rows removed. A power on a unit is
 * the one intended difference (cm^2 squares the unit, not the letter m), so where the display form has one the
 * <msup> tags are left out of the comparison. Rendered with the app's options, so an unknown command is drawn in red
 * as it is on screen.
 */
const structure = (tex: string, display: string) => {
  const unitPower = /\\mathrm\{[a-zA-Z]*[a-z][a-zA-Z]*\}\s*\^/.test(display);
  const html = katex.renderToString(tex, { throwOnError: false, strict: 'ignore', trust: false, maxExpand: 100 });
  const mathml = html.slice(html.indexOf('<math'), html.indexOf('<annotation'));
  const plain = mathml.replace(/ mathvariant="normal"/g, '').replace(/<\/?mrow>/g, '');
  return unitPower ? plain.replace(/<\/?msup>/g, '') : plain;
};

/** [LaTeX as stored, LaTeX handed to KaTeX, letters drawn upright, letters drawn italic] */
type Case = [tex: string, display: string, upright: string, italic: string];

function check([tex, display, up, ital]: Case, displayMode = false) {
  expect(normalizeMathTypography(tex)).toBe(display);
  const html = renderLatexToHtml(tex, displayMode);
  expect(html).not.toContain('katex-error');
  expect(sorted(upright(html))).toBe(sorted(up));
  expect(sorted(italic(html))).toBe(sorted(ital));
}
const each = (cases: Case[]) => { for (const c of cases) it(c[0], () => check(c)); };

const CAPITALS: Case[] = [
  // strings this app shows today (offlineHsteps.ts, prompts, tests)
  ['\\angle C = 90^\\circ', '\\angle \\mathrm{C} = 90^\\circ', 'C', ''],
  ['\\overline{AC} = 5', '\\overline{\\mathrm{AC}} = 5', 'AC', ''],
  ['\\triangle ABC \\sim \\triangle DEF', '\\triangle \\mathrm{ABC} \\sim \\triangle \\mathrm{DEF}', 'ABCDEF', ''],
  ['\\angle ABC = 60^\\circ', '\\angle \\mathrm{ABC} = 60^\\circ', 'ABC', ''],
  ['\\triangle OAB = \\frac{1}{2} \\times 4 \\times 6 = 12', '\\triangle \\mathrm{OAB} = \\frac{1}{2} \\times 4 \\times 6 = 12', 'OAB', ''],
  ['{}_n C_r', '{}_n \\mathrm{C}_r', 'C', 'nr'],
  ['P(A \\cap B)', '\\mathrm{P}(\\mathrm{A} \\cap \\mathrm{B})', 'PAB', ''],
  ['A(4, 0)', '\\mathrm{A}(4, 0)', 'A', ''],
  ['OAB', '\\mathrm{OAB}', 'OAB', ''],
  ['A, B', '\\mathrm{A}, \\mathrm{B}', 'AB', ''],
  ['\\begin{cases} x + y = A \\\\ x - y = B \\end{cases}', '\\begin{cases} x + y = \\mathrm{A} \\\\ x - y = \\mathrm{B} \\end{cases}', 'AB', 'xyxy'],
  // a capital next to a lowercase letter: only the capital changes
  ['Ax + By + C = 0', '\\mathrm{A}x + \\mathrm{B}y + \\mathrm{C} = 0', 'ABC', 'xy'],
  ['E(X) = np', '\\mathrm{E}(\\mathrm{X}) = np', 'EX', 'np'],
  ['H_2O', '\\mathrm{H}_2\\mathrm{O}', 'HO', ''],
  // Hangul inside math is left where it is
  ['점 A에서 B까지', '점 \\mathrm{A}에서 \\mathrm{B}까지', 'AB', ''],
];

const LOWERCASE: Case[] = [
  ['y = -\\frac{3}{2}x + 6', 'y = -\\frac{3}{2}x + 6', '', 'yx'],
  ['f(x) = x^2', 'f(x) = x^2', '', 'fxx'],
  ['-\\frac{3}{2}x + 6 = 0 \\Rightarrow x = 4', '-\\frac{3}{2}x + 6 = 0 \\Rightarrow x = 4', '', 'xx'],
  ['2x + 3 = 11', '2x + 3 = 11', '', 'x'],
  ['ab + cd', 'ab + cd', '', 'abcd'],
  ['E = mc^2', '\\mathrm{E} = mc^2', 'E', 'mc'],
  ['\\int_0^1 f(x)\\,dx', '\\int_0^1 f(x)\\,dx', '', 'fxdx'],
];

const STRUCTURE: Case[] = [
  // a bare \mathrm after ^ or _ is not an argument: the capital gets a group of its own
  ['x_A + A_1 + x^A', 'x_{\\mathrm{A}} + \\mathrm{A}_1 + x^{\\mathrm{A}}', 'AAA', 'xx'],
  ['S_{AB}', '\\mathrm{S}_{\\mathrm{AB}}', 'SAB', ''],
  ["A' + A''", "\\mathrm{A}' + \\mathrm{A}''", 'AA', ''],
  // a script belongs to the last letter only: AB^2 is A·B², also past a typed space, which TeX ignores; after a
  // spacing command it belongs to the space
  ['AB^2', '\\mathrm{A}\\mathrm{B}^2', 'AB', ''],
  ["QA '", "\\mathrm{Q}\\mathrm{A} '", 'QA', ''],
  ['AB  ^2', '\\mathrm{A}\\mathrm{B}  ^2', 'AB', ''],
  ['AB\\,^2', '\\mathrm{AB}\\,^2', 'AB', ''],
  // a bare letter is a whole argument (\frac AB is A over B, \vec AB puts the arrow on A only)
  ['\\frac AB', '\\frac {\\mathrm{A}}{\\mathrm{B}}', 'AB', ''],
  ['\\vec AB', '\\vec {\\mathrm{A}}\\mathrm{B}', 'AB', ''],
  ['\\hat A', '\\hat {\\mathrm{A}}', 'A', ''],
  ['\\vec{A} + \\overline{AB}', '\\vec{\\mathrm{A}} + \\overline{\\mathrm{AB}}', 'AAB', ''],
  ['\\not A', '\\not {\\mathrm{A}}', 'A', ''],
  ['\\sqrt[N]{x}', '\\sqrt[\\mathrm{N}]{x}', 'N', 'x'],
  ['\\sqrt[3]{A} + \\frac{B}{c}', '\\sqrt[3]{\\mathrm{A}} + \\frac{\\mathrm{B}}{c}', 'AB', 'c'],
  ['\\overrightarrow{AB} = \\vec{a}', '\\overrightarrow{\\mathrm{AB}} = \\vec{a}', 'AB', 'a'],
  ['\\boxed{S = ab}', '\\boxed{\\mathrm{S} = ab}', 'S', 'ab'],
  ['\\sum_{k=1}^{N} k', '\\sum_{k=1}^{\\mathrm{N}} k', 'N', 'kk'],
  ['\\left. \\frac{dy}{dx} \\right|_{x=A}', '\\left. \\frac{dy}{dx} \\right|_{x=\\mathrm{A}}', 'A', 'dydxx'],
  ['\\Delta ABC \\Rightarrow \\left( \\frac{A}{2} \\right)', '\\Delta \\mathrm{ABC} \\Rightarrow \\left( \\frac{\\mathrm{A}}{2} \\right)', 'ABCA', ''],
  ['\\Big( A \\Big)', '\\Big( \\mathrm{A} \\Big)', 'A', ''],
  ['\\left\\{ A \\right\\}', '\\left\\{ \\mathrm{A} \\right\\}', 'A', ''],
];

const STYLED_BY_THE_AUTHOR: Case[] = [
  ['x \\in \\mathrm{A}', 'x \\in \\mathrm{A}', 'A', 'x'],
  ['\\text{넓이 } S', '\\text{넓이 } \\mathrm{S}', 'S', ''],
  ['\\textrm{AB} + C', '\\textrm{AB} + \\mathrm{C}', 'C', ''],
  ['\\mathbf{A}', '\\mathbf{A}', '', ''],
  ['\\mathbb{R}', '\\mathbb{R}', '', ''],
  ['\\mathcal{L}', '\\mathcal{L}', '', ''],
  ['\\mathit{AB}', '\\mathit{AB}', '', ''],
  // the way to keep one capital italic
  ['\\mathnormal{A} + B', '\\mathnormal{A} + \\mathrm{B}', 'B', 'A'],
  ['\\boldsymbol{A}B', '\\boldsymbol{A}\\mathrm{B}', 'B', ''],
  ['{\\rm cm} A', '{\\rm cm} \\mathrm{A}', 'cmA', ''],
  ['\\operatorname{Var}(X)', '\\operatorname{Var}(\\mathrm{X})', 'VarX', ''],
  // function names are commands: only the capital after them changes
  ['\\sin x + \\log_a M', '\\sin x + \\log_a \\mathrm{M}', 'M', 'xa'],
  ['\\sin A = \\frac{a}{c}', '\\sin \\mathrm{A} = \\frac{a}{c}', 'A', 'ac'],
  // units the author already wrote as text (strings from this app)
  ['5\\,\\text{cm}', '5\\,\\text{cm}', '', ''],
  ['12\\text{cm}', '12\\text{cm}', '', ''],
  ['10\\text{ cm}^2', '10\\text{ cm}^2', '', ''],
  // but $…$ inside \text is mathematics again
  ['\\text{점 $A$에서 약 $5cm$}', '\\text{점 $\\mathrm{A}$에서 약 $5\\mathrm{cm}$}', 'Acm', ''],
  // letters the author set upright stay as written, and are read as the letters they are: a unit written with
  // \mathrm counts as the unit beside 1m, and the h the author forgot after \mathrm{km}/ follows it
  ['\\mathrm{AB}^2', '\\mathrm{AB}^2', 'AB', ''],
  ['\\mathrm{A}B^2', '\\mathrm{A}\\mathrm{B}^2', 'AB', ''],
  ['\\mathrm A B', '\\mathrm A \\mathrm{B}', 'AB', ''],
  ['\\mathrm{d}x', '\\mathrm{d}x', 'd', 'x'],
  ['5\\,\\mathrm{cm}', '5\\,\\mathrm{cm}', 'cm', ''],
  ['1m = 100\\,\\mathrm{cm}', '1\\mathrm{m} = 100\\,\\mathrm{cm}', 'mcm', ''],
  ['60\\,\\mathrm{km}/h', '60\\,\\mathrm{km}/\\mathrm{h}', 'kmh', ''],
  ['3\\mathrm{m} + 2', '3\\mathrm{m} + 2', 'm', ''],
];

const NOT_MATHEMATICS: Case[] = [
  ['\\textcolor{#FF0000}{A}', '\\textcolor{#FF0000}{\\mathrm{A}}', 'A', ''],
  ['\\color{#00AA00} B', '\\color{#00AA00} \\mathrm{B}', 'B', ''],
  ['\\hspace{2pt} A', '\\hspace{2pt} \\mathrm{A}', 'A', ''],
  ['a \\\\[2pt] B', 'a \\\\[2pt] \\mathrm{B}', 'B', 'a'],
  ['\\kern 3pt A', '\\kern 3pt \\mathrm{A}', 'A', ''],
  ['\\begin{Bmatrix} A & B \\end{Bmatrix}', '\\begin{Bmatrix} \\mathrm{A} & \\mathrm{B} \\end{Bmatrix}', 'AB', ''],
  ['\\begin{array}{cc} A & B \\\\ C & D \\end{array}', '\\begin{array}{cc} \\mathrm{A} & \\mathrm{B} \\\\ \\mathrm{C} & \\mathrm{D} \\end{array}', 'ABCD', ''],
  // the column letters of an array are no variables: c and l do not make cm and ml products (rule 2d)
  ['\\begin{array}{c|l} 5cm & 2ml \\end{array}', '\\begin{array}{c|l} 5\\mathrm{cm} & 2\\mathrm{ml} \\end{array}', 'cmml', ''],
  ['\\begin{pmatrix*}[r] 5cm & A \\end{pmatrix*}', '\\begin{pmatrix*}[r] 5\\mathrm{cm} & \\mathrm{A} \\end{pmatrix*}', 'cmA', ''],
  // a TeX length is not a unit of the formula: 1cm stays a length, the 5cm after it is a quantity
  ['\\hspace{1cm} 5cm', '\\hspace{1cm} 5\\mathrm{cm}', 'cm', ''],
  ['\\rule{1cm}{2pt} A', '\\rule{1cm}{2pt} \\mathrm{A}', 'A', ''],
  ['\\kern 1cm 5cm', '\\kern 1cm 5\\mathrm{cm}', 'cm', ''],
  ['a \\\\[1cm] 5cm', 'a \\\\[1cm] 5\\mathrm{cm}', 'cm', 'a'],
];

const UNITS: Case[] = [
  // glued to a number, or after a space or a spacing command
  ['5cm', '5\\mathrm{cm}', 'cm', ''],
  ['5 cm', '5 \\mathrm{cm}', 'cm', ''],
  ['5\\,cm', '5\\,\\mathrm{cm}', 'cm', ''],
  ['3 kg', '3 \\mathrm{kg}', 'kg', ''],
  ['30 mL', '30 \\mathrm{mL}', 'mL', ''],
  ['0.5kg', '0.5\\mathrm{kg}', 'kg', ''],
  // a power stays on the unit
  ['2 cm^2', '2 \\mathrm{cm}^2', 'cm', ''],
  // compound units
  ['12 km/h', '12 \\mathrm{km}/\\mathrm{h}', 'kmh', ''],
  ['3 m/s^2', '3 \\mathrm{m}/\\mathrm{s}^2', 'ms', ''],
  ['5 g/cm^3', '5 \\mathrm{g}/\\mathrm{cm}^3', 'gcm', ''],
  ['60 km/L', '60 \\mathrm{km}/\\mathrm{L}', 'kmL', ''],
  // degrees Celsius: C is a capital
  ['36°C', '36°\\mathrm{C}', 'C', ''],
  ['36^\\circ C', '36^\\circ \\mathrm{C}', 'C', ''],
  // units of everyday problems, some with a capital in them
  ['5 kWh', '5 \\mathrm{kWh}', 'kWh', ''],
  ['1013 hPa', '1013 \\mathrm{hPa}', 'hPa', ''],
  ['60dB', '60\\mathrm{dB}', 'dB', ''],
  ['200kcal', '200\\mathrm{kcal}', 'kcal', ''],
  // glued to a fraction, a root or a bracket; after a space also to a variable
  ['\\frac{3}{4}kg', '\\frac{3}{4}\\mathrm{kg}', 'kg', ''],
  ['\\frac{x}{2}cm', '\\frac{x}{2}\\mathrm{cm}', 'cm', 'x'],
  ['5\\sqrt{2}cm', '5\\sqrt{2}\\mathrm{cm}', 'cm', ''],
  ['16\\pi cm^2', '16\\pi \\mathrm{cm}^2', 'cm', ''],
  ['3 \\times 10^5 km', '3 \\times 10^5 \\mathrm{km}', 'km', ''],
  // glued to a whole-number power
  ['3 \\times 10^5km', '3 \\times 10^5\\mathrm{km}', 'km', ''],
  ['x^2cm^2', 'x^2\\mathrm{cm}^2', 'cm', 'x'],
  ['x cm', 'x \\mathrm{cm}', 'cm', 'x'],
  ['(x+3)cm', '(x+3)\\mathrm{cm}', 'cm', 'x'],
  ['x = 5cm', 'x = 5\\mathrm{cm}', 'cm', 'x'],
  ['\\overline{AB} = 5cm', '\\overline{\\mathrm{AB}} = 5\\mathrm{cm}', 'ABcm', ''],
  // the unit of an answer line, alone in round brackets
  ['\\frac{1}{2} \\times 6 \\times 4 = 12 (cm^2)', '\\frac{1}{2} \\times 6 \\times 4 = 12 (\\mathrm{cm}^2)', 'cm', ''],
  // sums and products of quantities
  ['5cm + 3cm = 8cm', '5\\mathrm{cm} + 3\\mathrm{cm} = 8\\mathrm{cm}', 'cmcmcm', ''],
  ['5cm \\times 4cm = 20cm^2', '5\\mathrm{cm} \\times 4\\mathrm{cm} = 20\\mathrm{cm}^2', 'cmcmcm', ''],
  // a bare number beside a quantity does not make it algebra (a student's line, transcribed as written)
  ['3cm + 5 = 8cm', '3\\mathrm{cm} + 5 = 8\\mathrm{cm}', 'cmcm', ''],
  ['2km + 1', '2\\mathrm{km} + 1', 'km', ''],
  // a typed space changes nothing (TeX ignores it): before a power, around a slash, inside the brackets
  ['5 cm ^2', '5 \\mathrm{cm} ^2', 'cm', ''],
  ['60 km / h', '60 \\mathrm{km} / \\mathrm{h}', 'kmh', ''],
  ['12 ( cm^2 )', '12 ( \\mathrm{cm}^2 )', 'cm', ''],
  // what may follow a unit: a number, a sign, a comma
  ['1 km 200 m', '1 \\mathrm{km} 200 \\mathrm{m}', 'kmm', ''],
  ['5 cm \\times 3 cm', '5 \\mathrm{cm} \\times 3 \\mathrm{cm}', 'cmcm', ''],
  ['5 cm, x = 2', '5 \\mathrm{cm}, x = 2', 'cm', 'x'],
];

/** Rule 2b of mathTypography.ts, each case with the side that becomes a unit and the side that stays a variable. */
const ONE_LETTER_UNITS: Case[] = [
  // far more often a variable in school mathematics: stays italic
  ['3m+2', '3m+2', '', 'm'],
  ['3m + 2', '3m + 2', '', 'm'],
  ['2g', '2g', '', 'g'],
  ['5t', '5t', '', 't'],
  ['4s', '4s', '', 's'],
  ['2h', '2h', '', 'h'],
  ['2l', '2l', '', 'l'],
  ['5m', '5m', '', 'm'],
  ['3m \\times 2m = 6m^2', '3m \\times 2m = 6m^2', '', 'mmm'],
  // 1. after a number and a spacing command it is a unit …
  ['5\\,m', '5\\,\\mathrm{m}', 'm', ''],
  ['5~g', '5~\\mathrm{g}', 'g', ''],
  ['5\\ s', '5\\ \\mathrm{s}', 's', ''],
  ['10^3\\,g', '10^3\\,\\mathrm{g}', 'g', ''],
  ['\\frac{1}{2}\\,m', '\\frac{1}{2}\\,\\mathrm{m}', 'm', ''],
  // … but a typed space is not enough (TeX ignores it), and neither is a spacing command after a variable
  ['5 m', '5 m', '', 'm'],
  ['3 m + 2', '3 m + 2', '', 'm'],
  ['x\\,m', 'x\\,m', '', 'xm'],
  ['\\int e^{-t}\\,t\\,dt', '\\int e^{-t}\\,t\\,dt', '', 'ettdt'],
  // … nor when a letter or a bracket follows, directly or behind a slash: g carries t², m is applied, m/n is a fraction
  ['\\frac{1}{2}\\,g t^2', '\\frac{1}{2}\\,g t^2', '', 'gt'],
  ['2\\,m\\,(x)', '2\\,m\\,(x)', '', 'mx'],
  ['5\\,m/n', '5\\,m/n', '', 'mn'],
  ['5\\,m / n', '5\\,m / n', '', 'mn'],
  // 2. inside a compound unit it is a unit: one with a unit of two or more letters or the litre in it, or m/s …
  ['3m/s', '3\\mathrm{m}/\\mathrm{s}', 'ms', ''],
  ['9.8m/s^2', '9.8\\mathrm{m}/\\mathrm{s}^2', 'ms', ''],
  ['3 m/min', '3 \\mathrm{m}/\\mathrm{min}', 'mmin', ''],
  ['5 g/L', '5 \\mathrm{g}/\\mathrm{L}', 'gL', ''],
  ['200 kcal/g', '200 \\mathrm{kcal}/\\mathrm{g}', 'kcalg', ''],
  ['x km/h', 'x \\mathrm{km}/\\mathrm{h}', 'kmh', 'x'],
  // … but other quotients of single letters are fractions of variables, and t is never part of a compound:
  // 6km/t is 6 km over a time t
  ['3m/n', '3m/n', '', 'mn'],
  ['2s/t', '2s/t', '', 'st'],
  ['3m/h', '3m/h', '', 'mh'],
  ['2l/m', '2l/m', '', 'lm'],
  ['6km/t', '6\\mathrm{km}/t', 'km', 't'],
  ['6km / t', '6\\mathrm{km} / t', 'km', 't'],
  // … and a compound whose letters are variables of the formula is a fraction too (rule 2d)
  ['m = 2, s = 3, 3m/s', 'm = 2, s = 3, 3m/s', '', 'msms'],
  // 3. after a number, with a unit of the same kind of quantity in the list …
  ['1m = 100cm', '1\\mathrm{m} = 100\\mathrm{cm}', 'mcm', ''],
  ['x = 1m + 50cm', 'x = 1\\mathrm{m} + 50\\mathrm{cm}', 'mcm', 'x'],
  ['2 kg 300 g = 2300 g', '2 \\mathrm{kg} 300 \\mathrm{g} = 2300 \\mathrm{g}', 'kggg', ''],
  ['1km + 500m = 1500m', '1\\mathrm{km} + 500\\mathrm{m} = 1500\\mathrm{m}', 'kmmm', ''],
  ['1m^2 = 10000cm^2', '1\\mathrm{m}^2 = 10000\\mathrm{cm}^2', 'mcm', ''],
  ['1t = 1000kg', '1\\mathrm{t} = 1000\\mathrm{kg}', 'tkg', ''],
  ['1l = 1000ml', '1\\mathrm{l} = 1000\\mathrm{ml}', 'lml', ''],
  ['2h 30min', '2\\mathrm{h} 30\\mathrm{min}', 'hmin', ''],
  ['t = 2h 30min', 't = 2\\mathrm{h} 30\\mathrm{min}', 'hmin', 't'],
  ['60km/h로 2h', '60\\mathrm{km}/\\mathrm{h}로 2\\mathrm{h}', 'kmhh', ''],
  // … but h beside a length is a height, not an hour
  ['2h = 10cm', '2h = 10\\mathrm{cm}', 'cm', 'h'],
  // … a variable on the letter's own side makes that side algebra; m is then a variable, and cm is spelled with it
  ['x + 2m = 5cm', 'x + 2m = 5cm', '', 'xmcm'],
  ['\\frac{x}{2} + 2g = 5kg', '\\frac{x}{2} + 2g = 5kg', '', 'xgkg'],
  // … inside round brackets it is a variable: the unit after the bracket measures all of it
  ['(3m + 5)cm', '(3m + 5)cm', '', 'mcm'],
  ['(3x + 5)cm', '(3x + 5)\\mathrm{cm}', 'cm', 'x'],
  // … and so is a letter that carries a unit itself, or that the formula uses as a variable elsewhere
  ['5t cm', '5t \\mathrm{cm}', 'cm', 't'],
  ['S = 3m (cm^2)', '\\mathrm{S} = 3m (cm^2)', 'S', 'mcm'],
  ['h = 2, 3h = 180min', 'h = 2, 3h = 180\\mathrm{min}', 'min', 'hh'],
];

const NOT_UNITS: Case[] = [
  // a unit is never applied, indexed, primed, or given a power that is not a whole number
  ['2km(k+1)', '2km(k+1)', '', 'kmk'],
  ['5cm_1', '5cm_1', '', 'cm'],
  ["5cm'", "5cm'", '', 'cm'],
  ['2 min(a, b)', '2 min(a, b)', '', 'minab'],
  ['5cm^n', '5cm^n', '', 'cmn'],
  // … nor followed by a letter, a bracket, an index or a prime past a space: TeX ignores a typed space, so
  // "2km x" is 2kmx, and a spacing command does not end a product
  ['2km x + 1', '2km x + 1', '', 'kmx'],
  ['x^2 - 2km x + 3 = 0', 'x^2 - 2km x + 3 = 0', '', 'xkmx'],
  ['2 min (a, b)', '2 min (a, b)', '', 'minab'],
  ['2km \\left(x + 1\\right)', '2km \\left(x + 1\\right)', '', 'kmx'],
  ['5 cm _1', '5 cm _1', '', 'cm'],
  ["5 cm '", "5 cm '", '', 'cm'],
  ['5cm\\,x', '5cm\\,x', '', 'cmx'],
  ['3 cm A', '3 cm \\mathrm{A}', 'A', 'cm'],
  // the whole run of letters must be the unit
  ['2kmn', '2kmn', '', 'kmn'],
  // not glued to an index, a prime or a power that is not a whole number
  ['x_1cm', 'x_1cm', '', 'xcm'],
  ["x'cm", "x'cm", '', 'xcm'],
  ['x^ncm', 'x^ncm', '', 'xncm'],
  ['f^{-1}(cm)', 'f^{-1}(cm)', '', 'fcm'],
  // not after something that is not a quantity
  ['f(cm)', 'f(cm)', '', 'fcm'],
  ['\\log_2 km', '\\log_2 km', '', 'km'],
  // not inside subscripts and superscripts
  ['x^{2km}', 'x^{2km}', '', 'xkm'],
  ['a_{5cm}', 'a_{5cm}', '', 'acm'],
  // not at the start of a row: km = 6 is a product, with or without the k + m below it
  ['\\begin{cases} km = 6 \\\\ x = 2 \\end{cases}', '\\begin{cases} km = 6 \\\\ x = 2 \\end{cases}', '', 'kmx'],
  // rule 2d: a unit spelled with a letter that the formula uses as a variable is a product, wherever that
  // variable stands: beside it, on the other side of the equation, in the other half of a fraction, in a subscript
  ['4km + 2k + 2m + 1', '4km + 2k + 2m + 1', '', 'kmkm'],
  ['2(2km + k + m) + 1', '2(2km + k + m) + 1', '', 'kmkm'],
  ['(2k+1)(2m+1) = 4km + 2k + 2m + 1', '(2k+1)(2m+1) = 4km + 2k + 2m + 1', '', 'kmkmkm'],
  ['2k \\times 2m = 4km', '2k \\times 2m = 4km', '', 'kmkm'],
  ['k^2 - 4km = 0 \\Rightarrow k^2 = 4km', 'k^2 - 4km = 0 \\Rightarrow k^2 = 4km', '', 'kkmkkm'],
  ['\\frac{|2km - 1|}{\\sqrt{m^2 + 1}}', '\\frac{|2km - 1|}{\\sqrt{m^2 + 1}}', '', 'kmm'],
  ['a_k = 3km', 'a_k = 3km', '', 'akkm'],
  ['y = mx + n, 5cm', 'y = mx + n, 5cm', '', 'ymxncm'],
  // the price of that rule: c = 5cm stays as it was, while x = 5cm and a = 3cm are units (see UNITS)
  ['c = 5cm', 'c = 5cm', '', 'ccm'],
];

/*
 * Found by an independent audit of 2026-12-11 (2,187 formulas: this repo, ATIMATH and a stress set), and the siblings
 * found while fixing them. Each case is checked like those above: the display form, the letters KaTeX draws upright
 * and italic, and (with ALL_CASES) idempotence, nothing added but \mathrm and braces, and the structure KaTeX builds.
 */

/** A % comment is not seen by TeX: a *, an [option] or a length behind one still belongs to its command. */
const COMMENTS: Case[] = [
  ['\\rule%\n[1pt]{2cm}{3pt} A', '\\rule%\n[1pt]{2cm}{3pt} \\mathrm{A}', 'A', ''],
  ['\\kern%\n2cm + A', '\\kern%\n2cm + \\mathrm{A}', 'A', ''],
  ['\\hskip%\n1cm + A', '\\hskip%\n1cm + \\mathrm{A}', 'A', ''],
  ['\\kern 2%\ncm A', '\\kern 2%\ncm \\mathrm{A}', 'A', ''],
  ['\\hspace%\n*{2cm} + A', '\\hspace%\n*{2cm} + \\mathrm{A}', 'A', ''],
  ['\\operatorname%\n*{ArgMax} + A', '\\operatorname%\n*{ArgMax} + \\mathrm{A}', 'AAMagrx', ''],
  ['\\operatorname%\n*{2cm} + A', '\\operatorname%\n*{2cm} + \\mathrm{A}', 'A', ''],
  ['\\begin{aligned} A &= 1 \\\\%\n[2cm] B &= 2 \\end{aligned}', '\\begin{aligned} \\mathrm{A} &= 1 \\\\%\n[2cm] \\mathrm{B} &= 2 \\end{aligned}', 'AB', ''],
  ['A \\\\%\n[2cm] B', '\\mathrm{A} \\\\%\n[2cm] \\mathrm{B}', 'AB', ''],
  ['{A \\above%\n 2cm {B}}', '{\\mathrm{A} \\above%\n 2cm {\\mathrm{B}}}', 'AB', ''],
  ['\\includegraphics%\n[height=1cm]{https://example.com/A.png} B', '\\includegraphics%\n[height=1cm]{https://example.com/A.png} \\mathrm{B}', 'B', ''],
  ['\\begin{pmatrix*}%\n[r] 5cm & A \\end{pmatrix*}', '\\begin{pmatrix*}%\n[r] 5\\mathrm{cm} & \\mathrm{A} \\end{pmatrix*}', 'Acm', ''],
  ['\\mathrm%\n{cm} + 5%\ncm', '\\mathrm%\n{cm} + 5%\n\\mathrm{cm}', 'ccmm', ''],
  ['5cm^%\n2', '5\\mathrm{cm}^%\n2', 'cm', ''],
  // a comment is not even a space: x%⏎cm is xcm, a product, and 5cm%⏎2 is glued to a digit
  ['x%\ncm', 'x%\ncm', '', 'cmx'],
  ['x %\ncm', 'x %\n\\mathrm{cm}', 'cm', 'x'],
  ['5%\ncm', '5%\n\\mathrm{cm}', 'cm', ''],
  ['5cm%\n2', '5cm%\n2', '', 'cm'],
];

/** An old font switch styles what KaTeX gives it and no more; the rest is restyled. */
const FONT_SWITCH_SCOPE: Case[] = [
  // a cell, a row, the inside of \left … \right, one side of an infix fraction
  ['\\begin{cases} \\rm A & B \\\\ C & D \\end{cases}', '\\begin{cases} \\rm A & \\mathrm{B} \\\\ \\mathrm{C} & \\mathrm{D} \\end{cases}', 'ABCD', ''],
  ['\\begin{aligned} \\rm A &= B \\\\ C &= D \\end{aligned}', '\\begin{aligned} \\rm A &= \\mathrm{B} \\\\ \\mathrm{C} &= \\mathrm{D} \\end{aligned}', 'ABCD', ''],
  ['\\begin{pmatrix}\\rm A & B \\\\ C & D\\end{pmatrix} + E', '\\begin{pmatrix}\\rm A & \\mathrm{B} \\\\ \\mathrm{C} & \\mathrm{D}\\end{pmatrix} + \\mathrm{E}', 'ABCDE', ''],
  ['\\begin{pmatrix} \\it A & B \\\\ C & D \\end{pmatrix}', '\\begin{pmatrix} \\it A & \\mathrm{B} \\\\ \\mathrm{C} & \\mathrm{D} \\end{pmatrix}', 'BCD', ''],
  ['\\begin{pmatrix} \\bf A & B \\\\ C & D \\end{pmatrix}', '\\begin{pmatrix} \\bf A & \\mathrm{B} \\\\ \\mathrm{C} & \\mathrm{D} \\end{pmatrix}', 'BCD', ''],
  ['\\begin{cases} \\rm A \\cr B \\end{cases}', '\\begin{cases} \\rm A \\cr \\mathrm{B} \\end{cases}', 'AB', ''],
  ['\\begin{cases} \\rm A \\newline B \\end{cases}', '\\begin{cases} \\rm A \\newline \\mathrm{B} \\end{cases}', 'AB', ''],
  ['\\sum_{\\substack{\\rm A=1 \\\\ B=2}} C', '\\sum_{\\substack{\\rm A=1 \\\\ \\mathrm{B}=2}} \\mathrm{C}', 'ABC', ''],
  ['\\left(\\rm A\\right) + B', '\\left(\\rm A\\right) + \\mathrm{B}', 'AB', ''],
  ['\\left[\\bf A\\right] + B', '\\left[\\bf A\\right] + \\mathrm{B}', 'B', ''],
  ['\\left(\\rm A \\middle| B\\right) + C', '\\left(\\rm A \\middle| B\\right) + \\mathrm{C}', 'ABC', ''],
  ['{\\rm A \\over B}', '{\\rm A \\over \\mathrm{B}}', 'AB', ''],
  ['{\\rm A \\choose B}', '{\\rm A \\choose \\mathrm{B}}', 'AB', ''],
  ['{\\rm A \\above 1pt B}', '{\\rm A \\above 1pt \\mathrm{B}}', 'AB', ''],
  ['\\begingroup \\rm A \\endgroup B', '\\begingroup \\rm A \\endgroup \\mathrm{B}', 'AB', ''],
  // the ] of an optional argument and the $ of mathematics in text end it too
  ['\\sqrt[\\rm n]{A} + B', '\\sqrt[\\rm n]{\\mathrm{A}} + \\mathrm{B}', 'ABn', ''],
  ['\\text{$\\rm A$} B', '\\text{$\\rm A$} \\mathrm{B}', 'AB', ''],
  // but a row ends it only in the cell of an environment, not in a group or in \left … \right there
  ['\\rm A \\\\ B', '\\rm A \\\\ B', 'AB', ''],
  ['{\\bf A \\\\ B} C', '{\\bf A \\\\ B} \\mathrm{C}', 'C', ''],
  ['\\begin{cases} \\left( \\bf A \\\\ B \\right) \\end{cases} C', '\\begin{cases} \\left( \\bf A \\\\ B \\right) \\end{cases} \\mathrm{C}', 'C', ''],
  ['{\\rm \\left( A \\over B \\right) C} D', '{\\rm \\left( A \\over B \\right) C} \\mathrm{D}', 'ABCD', ''],
  ['{\\rm cm} + \\bf 5cm', '{\\rm cm} + \\bf 5cm', 'cm', ''],
  // KaTeX carries no font into an environment or a box: the capitals there are drawn italic unless restyled
  ['\\rm A \\begin{matrix} B & C \\end{matrix} D', '\\rm A \\begin{matrix} \\mathrm{B} & \\mathrm{C} \\end{matrix} D', 'ABCD', ''],
  ['\\mathbf{\\begin{pmatrix} A \\end{pmatrix}} B', '\\mathbf{\\begin{pmatrix} \\mathrm{A} \\end{pmatrix}} \\mathrm{B}', 'AB', ''],
  ['{\\rm \\boxed{A}} B', '{\\rm \\boxed{\\mathrm{A}}} \\mathrm{B}', 'AB', ''],
];

/** \pmb and \textcircled keep KaTeX's math font, so a capital in them is restyled; KaTeX 0.16 has no \mbox. */
const MATH_IN_DECORATIONS: Case[] = [
  ['\\pmb{A} + B', '\\pmb{\\mathrm{A}} + \\mathrm{B}', 'AB', ''],
  ['\\pmb A + B', '\\pmb {\\mathrm{A}} + \\mathrm{B}', 'AB', ''],
  ['\\textcircled{A} + B', '\\textcircled{\\mathrm{A}} + \\mathrm{B}', 'AB', ''],
  ['\\textcircled A + B', '\\textcircled {\\mathrm{A}} + \\mathrm{B}', 'AB', ''],
  ['\\mbox{A} + B', '\\mbox{\\mathrm{A}} + \\mathrm{B}', 'AB', ''],
];

/** A relation, an arrow, an operator or a group of one stands for no value: the letters after it stay a product. */
const NO_VALUE: Case[] = [
  ['x \\not= cm', 'x \\not= cm', '', 'cmx'],
  ['x \\not= km', 'x \\not= km', '', 'kmx'],
  ['a \\not= min', 'a \\not= min', '', 'aimn'],
  ['x \\not\\in km', 'x \\not\\in km', '', 'kmx'],
  ['a \\stackrel{?}{=} cm', 'a \\stackrel{?}{=} cm', '', 'acm'],
  ['a \\overset{\\text{def}}{=} km', 'a \\overset{\\text{def}}{=} km', '', 'akm'],
  ['a \\underset{?}{=} cm', 'a \\underset{?}{=} cm', '', 'acm'],
  ['A \\xrightarrow{f} cm', '\\mathrm{A} \\xrightarrow{f} cm', 'A', 'cfm'],
  ['A \\xleftarrow{g} km', '\\mathrm{A} \\xleftarrow{g} km', 'A', 'gkm'],
  ['y \\mathrel{=} cm', 'y \\mathrel{=} cm', '', 'cmy'],
  ['x \\mathbin{+} km', 'x \\mathbin{+} km', '', 'kmx'],
  ['x {=} cm', 'x {=} cm', '', 'cmx'],
  ['x {+} km', 'x {+} km', '', 'kmx'],
  ['x \\textcolor{red}{=} cm', 'x \\textcolor{red}{=} cm', '', 'cmx'],
  ['x \\red{=}cm', 'x \\red{=}cm', '', 'cmx'],
  // what wraps a value is one: a colour, or what is set over a letter
  ['\\textcolor{red}{5}cm', '\\textcolor{red}{5}\\mathrm{cm}', 'cm', ''],
  ['\\overset{A}{B} cm', '\\overset{\\mathrm{A}}{\\mathrm{B}} \\mathrm{cm}', 'ABcm', ''],
];

/** Nothing a unit could multiply may follow it: an opening bracket of any kind or size, a value (rule 2c). */
const OPENERS: Case[] = [
  ['2km\\bigl(x+1\\bigr)', '2km\\bigl(x+1\\bigr)', '', 'kmx'],
  ['2km\\Bigl(x+1\\Bigr)', '2km\\Bigl(x+1\\Bigr)', '', 'kmx'],
  ['2km\\big(x+1\\big)', '2km\\big(x+1\\big)', '', 'kmx'],
  ['2 min \\bigl(a, b\\bigr)', '2 min \\bigl(a, b\\bigr)', '', 'abimn'],
  ['5cm \\Bigl(x+y\\Bigr)', '5cm \\Bigl(x+y\\Bigr)', '', 'cmxy'],
  ['2km[x+1]', '2km[x+1]', '', 'kmx'],
  ['2km\\{x\\}', '2km\\{x\\}', '', 'kmx'],
  ['2km\\langle x\\rangle', '2km\\langle x\\rangle', '', 'kmx'],
  ['2km\\mathopen{(}x)', '2km\\mathopen{(}x)', '', 'kmx'],
  ['5cm|x|', '5cm|x|', '', 'cmx'],
  ['2km\\sqrt{3}', '2km\\sqrt{3}', '', 'km'],
];

/** Units in sized brackets, mixed-case units (never half upright), and compound units with capitals or a product dot. */
const MORE_UNITS: Case[] = [
  ['12 \\left(cm^2\\right)', '12 \\left(\\mathrm{cm}^2\\right)', 'cm', ''],
  ['12\\bigl(cm^2\\bigr)', '12\\bigl(\\mathrm{cm}^2\\bigr)', 'cm', ''],
  ['12\\Bigl( cm^2 \\Bigr)', '12\\Bigl( \\mathrm{cm}^2 \\Bigr)', 'cm', ''],
  ['60 \\left(km/h\\right)', '60 \\left(\\mathrm{km}/\\mathrm{h}\\right)', 'hkm', ''],
  ['3 \\left(m\\right)', '3 \\left(m\\right)', '', 'm'],
  ['5 dL', '5 \\mathrm{dL}', 'Ld', ''],
  ['5 cL', '5 \\mathrm{cL}', 'Lc', ''],
  ['1L = 10dL', '1\\mathrm{L} = 10\\mathrm{dL}', 'LLd', ''],
  ['2.4 GHz', '2.4 \\mathrm{GHz}', 'GHz', ''],
  ['5 MPa', '5 \\mathrm{MPa}', 'MPa', ''],
  ['50 mA', '50 \\mathrm{mA}', 'Am', ''],
  ['100 mV', '100 \\mathrm{mV}', 'Vm', ''],
  ['5 mW', '5 \\mathrm{mW}', 'Wm', ''],
  ['22 kV', '22 \\mathrm{kV}', 'Vk', ''],
  ['5 eV', '5 \\mathrm{eV}', 'Ve', ''],
  ['2 MeV', '2 \\mathrm{MeV}', 'MVe', ''],
  ['3000mAh', '3000\\mathrm{mAh}', 'Ahm', ''],
  ['120mmHg', '120\\mathrm{mmHg}', 'Hgmm', ''],
  ['5\\,kN', '5\\,\\mathrm{kN}', 'Nk', ''],
  ['5\\,J/kg', '5\\,\\mathrm{J}/\\mathrm{kg}', 'Jgk', ''],
  ['5\\,N/cm^2', '5\\,\\mathrm{N}/\\mathrm{cm}^2', 'Ncm', ''],
  ['5\\,N/m^2', '5\\,\\mathrm{N}/\\mathrm{m}^2', 'Nm', ''],
  ['5\\,W/m^2', '5\\,\\mathrm{W}/\\mathrm{m}^2', 'Wm', ''],
  ['5\\,J/g', '5\\,\\mathrm{J}/\\mathrm{g}', 'Jg', ''],
  ['9.8\\,N/kg', '9.8\\,\\mathrm{N}/\\mathrm{kg}', 'Ngk', ''],
  ['5\\,kg\\cdot m/s^2', '5\\,\\mathrm{kg}\\cdot \\mathrm{m}/\\mathrm{s}^2', 'gkms', ''],
  ['5\\,N\\cdot m', '5\\,\\mathrm{N}\\cdot \\mathrm{m}', 'Nm', ''],
  ['5\\,kW\\cdot h', '5\\,\\mathrm{kW}\\cdot \\mathrm{h}', 'Whk', ''],
  // a product dot takes only m, s and h as one-letter factors, and one-letter factors alone are variables
  ['5kg\\cdot g', '5kg\\cdot g', '', 'ggk'],
  ['3 m \\cdot s', '3 m \\cdot s', '', 'ms'],
  ['2\\,m\\cdot s', '2\\,\\mathrm{m}\\cdot s', 'm', 's'],
];

/** The ambiguous cases the header decides for a unit (its list "Cases decided on purpose"). */
const DECIDED_UNITS: Case[] = [
  // the kind of quantity comes from the whole formula, and from units the author set upright …
  ['\\frac{100m}{5s} = 20m/s', '\\frac{100\\mathrm{m}}{5\\mathrm{s}} = 20\\mathrm{m}/\\mathrm{s}', 'mmss', ''],
  ['\\frac{100km}{2h} = 50km/h', '\\frac{100\\mathrm{km}}{2\\mathrm{h}} = 50\\mathrm{km}/\\mathrm{h}', 'hhkkmm', ''],
  ['\\frac{2m}{3} + 5cm', '\\frac{2\\mathrm{m}}{3} + 5\\mathrm{cm}', 'cmm', ''],
  ['1m = 100\\,\\text{cm}', '1\\mathrm{m} = 100\\,\\text{cm}', 'm', ''],
  ['1m^2 = 10000\\,\\mathrm{cm^2}', '1\\mathrm{m}^2 = 10000\\,\\mathrm{cm^2}', 'cmm', ''],
  ['12\\,\\mathrm{km/h}\\text{로 }2h', '12\\,\\mathrm{km/h}\\text{로 }2\\mathrm{h}', 'h', ''],
  // … and the side of a fraction is that of the fraction: a variable there, or a bracket around it, still decides
  ['\\frac{x}{2m} + 5cm', '\\frac{x}{2m} + 5cm', '', 'cmmx'],
  ['x + \\frac{2m}{3} = 5cm', 'x + \\frac{2m}{3} = 5cm', '', 'cmmx'],
  ['(\\frac{2m}{3} + 5)cm', '(\\frac{2m}{3} + 5)cm', '', 'cmm'],
  ['\\frac{\\frac{x}{2}}{3g} = 5kg', '\\frac{\\frac{x}{2}}{3g} = 5kg', '', 'ggkx'],
  // a number may be a fraction or a root of decimals, signed or spaced numbers, or of \pi
  ['\\frac{1.5}{2}\\,m', '\\frac{1.5}{2}\\,\\mathrm{m}', 'm', ''],
  ['\\frac{-1}{2}\\,m', '\\frac{-1}{2}\\,\\mathrm{m}', 'm', ''],
  ['\\frac{ 1 }{ 2 }\\,m', '\\frac{ 1 }{ 2 }\\,\\mathrm{m}', 'm', ''],
  ['\\sqrt{2.5}\\,m', '\\sqrt{2.5}\\,\\mathrm{m}', 'm', ''],
  ['\\frac{\\pi}{2}\\,m', '\\frac{\\pi}{2}\\,\\mathrm{m}', 'm', ''],
  // closing brackets other than ): ], \}, and a bar that closes (the second of two, or \right|)
  ['\\left|x\\right|cm', '\\left|x\\right|\\mathrm{cm}', 'cm', 'x'],
  ['|x|cm', '|x|\\mathrm{cm}', 'cm', 'x'],
  ['|a||b|cm', '|a||b|\\mathrm{cm}', 'cm', 'ab'],
  ['[x+1]cm', '[x+1]\\mathrm{cm}', 'cm', 'x'],
  ['\\left[x+1\\right]cm', '\\left[x+1\\right]\\mathrm{cm}', 'cm', 'x'],
  ['\\{3x + 2\\}cm', '\\{3x + 2\\}\\mathrm{cm}', 'cm', 'x'],
  ['\\lfloor x \\rfloor cm', '\\lfloor x \\rfloor \\mathrm{cm}', 'cm', 'x'],
  // … a letter inside them is a variable, and a bar that opens holds an absolute value
  ['|3m + 5|cm', '|3m + 5|cm', '', 'cmm'],
  ['|km - 1|', '|km - 1|', '', 'km'],
  // the lowercase units added: mol, atm, rad, cc
  ['2 mol', '2 \\mathrm{mol}', 'lmo', ''],
  ['1 atm', '1 \\mathrm{atm}', 'amt', ''],
  ['3 rad', '3 \\mathrm{rad}', 'adr', ''],
  ['250 cc', '250 \\mathrm{cc}', 'cc', ''],
  ['1L = 1000cc', '1\\mathrm{L} = 1000\\mathrm{cc}', 'Lcc', ''],
  ['100\\,kJ/mol', '100\\,\\mathrm{kJ}/\\mathrm{mol}', 'Jklmo', ''],
  // a capital with an accent is a capital; a lowercase letter with one stays italic
  ['A\u0301 + B', '\\mathrm{A\u0301} + \\mathrm{B}', 'AB', ''],
  ['\u00c1B^2', '\\mathrm{\u00c1}\\mathrm{B}^2', 'AB', ''],
  ['\\overline{A\u0301B}', '\\overline{\\mathrm{A\u0301B}}', 'AB', ''],
  ['\u00e9 + 5cm', '\u00e9 + 5\\mathrm{cm}', 'cm', 'e'],
];

/** The ambiguous cases the header decides for a product: a lowercase letter is more often a variable. */
const DECIDED_PRODUCTS: Case[] = [
  // the side c, an index, a limit variable (rule 2d)
  ['a = 3cm, b = 4cm, c = 5cm', 'a = 3cm, b = 4cm, c = 5cm', '', 'abccccmmm'],
  ['\\sum_{k=1}^{n} 5km', '\\sum_{k=1}^{n} 5km', '', 'kkmn'],
  ['\\lim_{m \\to \\infty} 5cm', '\\lim_{m \\to \\infty} 5cm', '', 'cmm'],
  // lowercase units not added: products in school mathematics, or a function typed without its backslash
  ['500 nm', '500 nm', '', 'mn'],
  ['2nm', '2nm', '', 'mn'],
  ['10 ms', '10 ms', '', 'ms'],
  ['5 dm', '5 dm', '', 'dm'],
  ['2 hr', '2 hr', '', 'hr'],
  ['2\\pi hr', '2\\pi hr', '', 'hr'],
  ['3 ha', '3 ha', '', 'ah'],
  ['S = \\frac{1}{2}ha', '\\mathrm{S} = \\frac{1}{2}ha', 'S', 'ah'],
  ['10 sec', '10 sec', '', 'ces'],
];

const AUDIT_CASES = [...COMMENTS, ...FONT_SWITCH_SCOPE, ...MATH_IN_DECORATIONS, ...NO_VALUE, ...OPENERS, ...MORE_UNITS, ...DECIDED_UNITS, ...DECIDED_PRODUCTS];

const ALL_CASES = [...CAPITALS, ...LOWERCASE, ...STRUCTURE, ...STYLED_BY_THE_AUTHOR, ...NOT_MATHEMATICS, ...UNITS, ...ONE_LETTER_UNITS, ...NOT_UNITS, ...AUDIT_CASES];

describe('math typography: capitals upright, lowercase italic', () => {
  describe('capital letters become upright', () => each(CAPITALS));
  describe('lowercase letters stay italic', () => each(LOWERCASE));
  describe('scripts, primes and bare arguments stay valid LaTeX', () => each(STRUCTURE));
  describe('what the author styled stays as written', () => each(STYLED_BY_THE_AUTHOR));
  describe('command names and arguments that are not mathematics are not touched', () => each(NOT_MATHEMATICS));

  it('keeps Hangul inside math where it is', () => {
    const html = renderLatexToHtml('점 A에서 B까지', false);
    expect(drawn(html).replace(/<[^>]*>/g, '')).toBe('점A에서B까지');
  });

  it('keeps \\mathit, \\mathbf and \\mathbb in the font the author chose', () => {
    expect(drawn(renderLatexToHtml('\\mathit{AB}', false))).toContain('<span class="mord mathit">AB</span>');
    expect(drawn(renderLatexToHtml('\\mathbf{A}', false))).toContain('<span class="mord mathbf">A</span>');
    expect(drawn(renderLatexToHtml('\\mathbb{R}', false))).toContain('<span class="mord mathbb">R</span>');
  });

  it('leaves the argument of \\tag and \\label alone', () => {
    check(['\\tag{A} x = B', '\\tag{A} x = \\mathrm{B}', 'B', 'x'], true);
    expect(normalizeMathTypography('\\label{A} B')).toBe('\\label{A} \\mathrm{B}');
  });
});

describe('math typography: units upright', () => {
  describe('units after a number', () => each(UNITS));
  describe('one-letter units, both sides of the rule', () => each(ONE_LETTER_UNITS));
  describe('letters that only look like a unit', () => each(NOT_UNITS));
});

describe('math typography: what the audit of 2026-12-11 found', () => {
  describe('a % comment before *, [option] or a length', () => each(COMMENTS));
  describe('an old font switch styles only what KaTeX gives it', () => each(FONT_SWITCH_SCOPE));
  describe('\\pmb and \\textcircled hold mathematics', () => each(MATH_IN_DECORATIONS));
  describe('relations, arrows and operators stand for no value', () => each(NO_VALUE));
  describe('no opening bracket or value may follow a unit', () => each(OPENERS));
  describe('units in sized brackets, mixed-case and compound units', () => each(MORE_UNITS));
  describe('ambiguous cases decided for a unit', () => each(DECIDED_UNITS));
  describe('ambiguous cases decided for a product', () => each(DECIDED_PRODUCTS));

  it('passes over a comment before the star of \\tag*', () => {
    check(['\\tag%\n*{A} x = B', '\\tag%\n*{A} x = \\mathrm{B}', 'B', 'x'], true);
    check(['\\tag%\n*{5cm} x = B', '\\tag%\n*{5cm} x = \\mathrm{B}', 'B', 'x'], true);
  });

  it('is idempotent where an accented capital follows a run of letters', () => {
    // \mathrm{Á} must be read back as the letter it holds, or the letters before it would make a new unit
    const cases: Array<[tex: string, display: string]> = [
      ['\\frac{-1}{2} km/h\u00c1', '\\frac{-1}{2} \\mathrm{km}/h\\mathrm{\u00c1}'],
      ['5MeV^{-1}\u00c1', '5\\mathrm{M}e\\mathrm{V}^{-1}\\mathrm{\u00c1}'],
      ['(x+3) rad A\u0301', '(x+3) rad \\mathrm{A\u0301}'],
    ];
    for (const [tex, display] of cases) {
      expect(normalizeMathTypography(tex), tex).toBe(display);
      expect(normalizeMathTypography(display), tex).toBe(display);
      expect(renderLatexToHtml(tex, false), tex).not.toContain('katex-error');
    }
  });

  it('returns an environment without its \\end exactly as given', () => {
    for (const tex of ['\\begin{cases} A', '\\begin{cases} 5cm & B', '{\\begin{matrix} A }']) expect(normalizeMathTypography(tex), tex).toBe(tex);
  });

  it('stays linear on long and adversarial input', () => {
    // Each of these took seconds or more with a pattern that could split a run of spaces or of % two ways.
    const inputs = [
      '\\text' + '%'.repeat(5000) + 'x',
      '\\frac{' + ' '.repeat(200000) + '1}{2}\\,m',
      '5cm^{' + ' '.repeat(200000) + '2}',
      '\\sqrt[' + ' '.repeat(200000) + '3]{2}\\,m',
      '\\begin' + ' '.repeat(200000) + '{cases} A \\end{cases}',
      '5cm + '.repeat(20000),
      '|x|cm + '.repeat(20000),
      '\\rm A '.repeat(3000),
      '\\frac{'.repeat(1000) + 'x' + '}{2m}'.repeat(1000) + ' + 5cm',
    ];
    for (const tex of inputs) {
      const start = performance.now();
      const display = normalizeMathTypography(tex);
      expect(performance.now() - start, tex.slice(0, 30)).toBeLessThan(2000);
      expect(display.length, tex.slice(0, 30)).toBeGreaterThanOrEqual(tex.length);
    }
  });
});

describe('math typography: safety', () => {
  it('is idempotent on every case above', () => {
    for (const [tex] of ALL_CASES) {
      const once = normalizeMathTypography(tex);
      expect(normalizeMathTypography(once), tex).toBe(once);
    }
  });

  it('is idempotent where a first pass leaves letters half upright', () => {
    // A unit that is turned down keeps its capital upright (mL, L), and letters set upright are read as letters the
    // second time: the same unit is found and turned down again, not a shorter one that the first pass did not see.
    const cases: Array<[tex: string, display: string]> = [
      ['2mg/L_k', '2mg/\\mathrm{L}_k'],
      ['5mL(x)', '5m\\mathrm{L}(x)'],
      ['k, 5km/L', 'k, 5km/\\mathrm{L}'],
      ['s, 5mg/L/s', 's, 5mg/\\mathrm{L}/s'],
      ['3kWh_1', '3k\\mathrm{W}h_1'],
      ['AB^2 + 5cm', '\\mathrm{A}\\mathrm{B}^2 + 5\\mathrm{cm}'],
      ['x + 2m = 5cm, 1L', 'x + 2m = 5cm, 1\\mathrm{L}'],
    ];
    for (const [tex, display] of cases) {
      expect(normalizeMathTypography(tex), tex).toBe(display);
      expect(normalizeMathTypography(display), tex).toBe(display);
      expect(renderLatexToHtml(tex, false), tex).not.toContain('katex-error');
    }
  });

  it('adds nothing but \\mathrm and braces', () => {
    const bare = (s: string) => s.replace(/\\mathrm/g, '').replace(/[{}]/g, '');
    for (const [tex, display] of ALL_CASES) expect(bare(display), tex).toBe(bare(tex));
  });

  it('keeps the structure KaTeX builds: only the font of letters changes', () => {
    for (const [tex, display] of ALL_CASES) expect(structure(display, display), tex).toBe(structure(tex, display));
  });

  it('returns a formula it cannot read safely exactly as given, and never throws', () => {
    const unreadable = [
      '{A', 'A}', 'A $B$', '\\frac{A', '\\def\\A{B} A', '\\newcommand{\\A}{B} A', '\\verb|A| B',
      '\\begin{CD} A @>>> B \\end{CD}', '\\text{$A} B', '\\sqrt[A B',
    ];
    for (const tex of unreadable) expect(normalizeMathTypography(tex), tex).toBe(tex);
    const odd = ['', ' ', '\\', '\\\\', '%', 'A % B', '^', '_', 'x^', '\\frac', '\\begin{', '\\left(', '&', '~', "'", 'Á', '\uD83D', '{'.repeat(20000) + 'A'];
    for (const tex of odd) expect(() => normalizeMathTypography(tex), JSON.stringify(tex.slice(0, 20))).not.toThrow();
    expect(normalizeMathTypography('')).toBe('');
    expect(normalizeMathTypography(undefined as unknown as string)).toBe(undefined);
  });

  it('draws a formula with a parse error exactly as before, with the LaTeX the author wrote', () => {
    for (const tex of ['\\frac{A', 'A_B_C', 'A $B$']) {
      const html = renderLatexToHtml(tex, false);
      expect(html).toBe(katex.renderToString(tex, { displayMode: false, throwOnError: false, strict: 'ignore', trust: false, maxExpand: 100 }));
      expect(html).toContain('katex-error');
      expect(html).not.toContain('mathrm');
    }
  });

  it('still shows an unknown command in red and sets the capitals around it upright', () => {
    const html = renderLatexToHtml('\\nosuchcommand ABC', false);
    expect(html).not.toContain('katex-error');
    expect(drawn(html)).toContain('\\nosuchcommand');
    expect(upright(html)).toBe('ABC');
  });

  it('applies in display mode too', () => {
    const html = renderLatexToHtml('\\overline{AB} = 5cm', true);
    expect(html).toContain('katex-display');
    expect(upright(html)).toBe('ABcm');
    expect(italic(html)).toBe('');
  });
});

describe('math typography: generated formulas', () => {
  // A small seeded generator of formulas, most of them valid LaTeX: commands with braced and bare arguments, scripts,
  // environments, text, lengths, units, and some deliberately broken pieces.
  let seed = 20261211;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const pick = <T,>(list: T[]): T => list[Math.floor(rnd() * list.length)];
  const LETTERS = [...'ABCDPQXYSLabcxynkmghtls'];
  const UNIT_WORDS = ['cm', 'km', 'kg', 'mg', 'mL', 'ml', 'mm', 'm', 'g', 's', 'h', 't', 'l', 'L', 'min', 'km/h', 'm/s', 'm/s^2', 'cm^2',
    'g/cm^3', 'dB', 'kWh', 'g/L', 'mg/L', 's/t', 'km/t', 'm/h', 'L/min', 'km/h/s', '(cm^2)', '\\mathrm{cm}', '\\mathrm{m}', '\\mathrm{km}/h',
    'cm ^2', 'km / h', '( cm^2 )'];
  const GAPS = ['', ' ', '\\,', '\\ ', '~', '\\;', '\\quad '];
  const JOINS = ['+', '-', '=', '\\times ', '\\div ', '<', ',', '\\le ', '\\to ', ' ', '', '/', '\\\\'];
  const number = () => pick(['1', '2', '5', '12', '0.5', '100', '\\frac{1}{2}', '2\\pi', '5\\sqrt{2}', '(x+3)', '10^3', '\\frac{x}{2}', '2m', 'k']);
  const atom = (depth: number): string => {
    const r = rnd();
    if (r < 0.2) return pick(LETTERS);
    if (r < 0.4) return number() + pick(GAPS) + pick(UNIT_WORDS);
    if (r < 0.45) return pick(LETTERS) + pick(GAPS) + pick(UNIT_WORDS);
    if (r < 0.5) return pick(['\\alpha', '\\pi', '\\angle ', '\\triangle ', '\\Delta ', '\\sin ', '\\%', '\\{', '\\}', '점']);
    if (depth > 2) return pick(LETTERS);
    if (r < 0.6) return pick(['\\overline', '\\vec', '\\hat', '\\sqrt', '\\boxed', '\\mathrm', '\\mathbf', '\\mathit', '\\text', '\\operatorname', '\\not'])
      + (rnd() < 0.7 ? `{${expr(depth + 1)}}` : ` ${pick(LETTERS)}`);
    if (r < 0.67) return pick(['\\frac', '\\binom', '\\overset']) + (rnd() < 0.7 ? `{${expr(depth + 1)}}{${expr(depth + 1)}}` : ` ${pick(LETTERS)}${pick(LETTERS)}`);
    if (r < 0.74) return `{${expr(depth + 1)}}`;
    if (r < 0.8) return `(${expr(depth + 1)})`;
    if (r < 0.84) return `\\left(${expr(depth + 1)}\\right)`;
    if (r < 0.86) return `\\begin{cases}${expr(depth + 1)} & ${expr(depth + 1)} \\\\[2pt] ${expr(depth + 1)}\\end{cases}`;
    if (r < 0.88) return `\\begin{array}{cl}${expr(depth + 1)} & ${expr(depth + 1)}\\end{array}`;
    if (r < 0.92) return pick(['\\hspace{1cm}', '\\kern 3pt', '\\rule{1cm}{2pt}', '\\color{red}', '\\textcolor{#FF0000}{A}', '{\\rm cm}', '\\text{점 $A$}']);
    return pick(['{', '}', '$', '\\frac{', '\\begin{', '%', '\\verb|A|', '\\def\\A{B}', '^', '_', '&']);   // broken on purpose
  };
  const script = () => (rnd() < 0.7 ? '' : pick(['^2', '^n', '^A', '^{-1}', '_1', '_A', '_k', '_{AB}', "'", '_1^2', '^{2m}', " '", ' ^2', ' _1']));
  function expr(depth: number): string {
    let out = '';
    const n = 1 + Math.floor(rnd() * 4);
    for (let i = 0; i < n; i++) out += atom(depth) + script() + (i < n - 1 ? pick(JOINS) : '');
    return out;
  }
  const formulas = Array.from({ length: 1500 }, () => expr(0));
  const options = { displayMode: false, throwOnError: false, strict: 'ignore', trust: false, maxExpand: 100 } as const;
  // What is written in the drawing, without its brackets: KaTeX builds a \left( … \right) pair from other pieces when
  // its content grows by a hair, and an upright unit carries its power a hair higher than a single letter does.
  const drawnText = (html: string) => drawn(html).replace(/<[^>]*>/g, '').replace(/[()[\]{}|\u200b]/g, '');

  it('never throws, is idempotent, and adds nothing but \\mathrm and braces', () => {
    const bare = (s: string) => s.replace(/\\mathrm/g, '').replace(/[{}]/g, '');
    for (const tex of formulas) {
      const display = normalizeMathTypography(tex);
      expect(normalizeMathTypography(display), tex).toBe(display);
      expect(bare(display), tex).toBe(bare(tex));
    }
  });

  it('never turns a formula KaTeX can draw into one it cannot, nor changes what is written in it or how it is built', () => {
    // KaTeX warns on the console about glyphs it has no metrics for (a generated \mathrm{\pi}); not this test's subject.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let drawable = 0;
    let restyled = 0;
    try {
      for (const tex of formulas) {
        let before: string;
        try { before = katex.renderToString(tex, options); } catch { continue; }
        if (before.includes('katex-error')) continue;
        drawable += 1;
        const display = normalizeMathTypography(tex);
        if (display !== tex) restyled += 1;
        const after = katex.renderToString(display, options);
        expect(after.includes('katex-error'), tex).toBe(false);
        expect(drawnText(after), tex).toBe(drawnText(before));
        expect(drawnText(renderLatexToHtml(tex, false)), tex).toBe(drawnText(before));
        expect(structure(display, display), tex).toBe(structure(tex, display));
      }
    } finally {
      warn.mockRestore();
    }
    expect(drawable).toBeGreaterThan(600);   // the generator really exercises valid formulas
    expect(restyled).toBeGreaterThan(500);
  });
});

describe('math typography: the stored text is not changed', () => {
  it('keeps the LaTeX the author wrote in the annotation KaTeX writes next to the drawing', () => {
    // The annotation is byte for byte what KaTeX writes for the stored LaTeX, so nothing outside the drawing differs.
    const annotation = (html: string) => /<annotation encoding="application\/x-tex">[^]*?<\/annotation>/.exec(html)?.[0];
    for (const tex of ['\\overline{AC} = 5', '5cm', 'A\' < B \\& \\text{"C"} > D']) {
      const html = renderLatexToHtml(tex, false);
      expect(html).not.toContain('katex-error');
      expect(upright(html)).not.toBe('');
      expect(annotation(html)).toBe(annotation(katex.renderToString(tex, { throwOnError: true, strict: 'ignore' })));
      expect(annotation(html)).not.toContain('mathrm');
      expect(html.split('</annotation>')).toHaveLength(2);
    }
  });

  it('does not touch the text that answer checking and editing read', () => {
    const stored = '삼각형 $ABC$에서 $\\overline{AC} = 5cm$';
    const segments = splitMathSegments(stored);
    for (const seg of segments) if (seg.kind !== 'text') renderLatexToHtml(seg.content, false);
    expect(splitMathSegments(stored)).toEqual(segments);
    expect(segments.map((seg) => seg.content)).toEqual(['삼각형 ', 'ABC', '에서 ', '\\overline{AC} = 5cm']);
  });

  it('reaches every screen through MathText', () => {
    const html = renderToStaticMarkup(createElement(MathText, { text: '삼각형 $ABC$의 넓이는 $12cm^2$이고 $x = 3$' }));
    expect(html).not.toContain('katex-error');
    expect(upright(html.slice(0, html.indexOf('넓이')))).toBe('ABC');
    expect(sorted(upright(html))).toBe(sorted('ABCcm'));
    expect(italic(html)).toBe('x');
    expect(html).toContain('삼각형 ');
  });
});

describe('math typography: the safety net in renderLatexToHtml', () => {
  afterEach(() => {
    vi.doUnmock('../src/lib/mathTypography.ts');
    vi.resetModules();
  });

  it('draws the formula as the author wrote it when the display form does not parse', async () => {
    vi.resetModules();
    vi.doMock('../src/lib/mathTypography.ts', () => ({ normalizeMathTypography: () => '\\frac{' }));
    const { renderLatexToHtml: render } = await import('../src/lib/math.ts');
    const html = render('ABC', false);
    expect(html).toBe(katex.renderToString('ABC', { displayMode: false, throwOnError: false, strict: 'ignore', trust: false, maxExpand: 100 }));
    expect(italic(html)).toBe('ABC');
  });

  it('draws the formula as the author wrote it when making the display form throws', async () => {
    vi.resetModules();
    vi.doMock('../src/lib/mathTypography.ts', () => ({ normalizeMathTypography: () => { throw new Error('boom'); } }));
    const { renderLatexToHtml: render } = await import('../src/lib/math.ts');
    expect(italic(render('ABC', false))).toBe('ABC');
  });
});
