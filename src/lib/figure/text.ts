/**
 * Figure labels: a tiny plain-text notation (x^2, a_1, 40°, √2, \angle, \pi …) turned into styled runs, an estimated width
 * (no DOM: the Edge gate places labels too), and the numbers a label claims (a length, an angle, a point's coordinates,
 * a curve's equation) so the gate can compare them with the drawing.
 */
import { compileExpr, constantValue, type Fn } from './expr.ts';

export type Run = { text: string; shift: 0 | 1 | -1; italic: boolean; over: boolean };
const WORDS: Record<string, string> = { circ: '°', degree: '°', angle: '∠', triangle: '△', pi: 'π', theta: 'θ', alpha: 'α', beta: 'β', gamma: 'γ',
  perp: '⊥', parallel: '∥', cdot: '·', times: '×', prime: '′', square: '□' };
/** Commands with a {group}: \sqrt{2} → √2, \overline{AB} → AB with a bar. Anything else stays as the group text. */
function expand(source: string): { text: string; over: boolean }[] {
  const out: { text: string; over: boolean }[] = [];
  let rest = source.replace(/\$/g, '');
  for (;;) {
    const m = /\\(sqrt|overline)\{([^{}]{0,24})\}/.exec(rest);
    if (!m) break;
    out.push({ text: rest.slice(0, m.index), over: false });
    out.push(m[1] === 'sqrt' ? { text: m[2].length > 1 ? `√(${m[2]})` : `√${m[2]}`, over: false } : { text: m[2], over: true });
    rest = rest.slice(m.index + m[0].length);
  }
  out.push({ text: rest, over: false });
  // A typed hyphen is a minus sign on a figure (y=x−1, −3); the typographic minus also never breaks a line.
  return out.map(part => ({ ...part, text: part.text.replace(/\\([a-z]+)/g, (_, word: string) => WORDS[word] ?? word).replace(/'/g, '′').replace(/-/g, '−') }));
}
const italicChar = (ch: string) => /[a-zα-ωθ]/.test(ch);
/** Split text into runs: ^x / ^{..} raise, _x / _{..} lower; lone lower-case letters and Greek are italic, words (sin, cm) upright. */
export function labelRuns(source: string): Run[] {
  const runs: Run[] = [];
  const push = (text: string, shift: Run['shift'], over: boolean) => {
    // Italic per letter group: a run of 2+ Latin letters is a word (upright), a single letter is a variable (italic).
    for (const piece of text.match(/[a-z]{2,}|[a-zα-ωθ]|[^a-zα-ωθ]+/g) ?? []) {
      const italic = piece.length === 1 && italicChar(piece);
      const last = runs[runs.length - 1];
      if (last && last.shift === shift && last.italic === italic && last.over === over) last.text += piece;
      else runs.push({ text: piece, shift, italic, over });
    }
  };
  for (const part of expand(source)) {
    const text = part.text;
    for (let i = 0; i < text.length;) {
      const ch = text[i];
      if ((ch === '^' || ch === '_') && i + 1 < text.length) {
        const shift = ch === '^' ? 1 : -1;
        if (text[i + 1] === '{') { const end = text.indexOf('}', i + 2); const body = end < 0 ? text.slice(i + 2) : text.slice(i + 2, end); push(body, shift, part.over); i = end < 0 ? text.length : end + 1; }
        else { const m = /^[-−]?[0-9]+|^[\s\S]/.exec(text.slice(i + 1)); const body = m ? m[0] : text[i + 1]; push(body, shift, part.over); i += 1 + body.length; }
        continue;
      }
      const next = text.slice(i).search(/[\^_]/);
      const chunk = next < 0 ? text.slice(i) : next === 0 ? ch : text.slice(i, i + next);
      push(chunk, 0, part.over); i += chunk.length;
    }
  }
  return runs.filter(run => run.text.length);
}
const SMALL = 0.7;
/** Estimated advance width in px of one character at font size 1 (serif Latin, CJK full width). Deterministic on every runtime. */
function charWidth(ch: string): number {
  if (/[가-힣ㄱ-ㅎㅏ-ㅣ一-龥]/.test(ch)) return 1;
  if (/[A-Z]/.test(ch)) return /[MW]/.test(ch) ? 0.9 : /[IJ]/.test(ch) ? 0.4 : 0.7;
  if (/[a-z]/.test(ch)) return /[mw]/.test(ch) ? 0.75 : /[ijlt]/.test(ch) ? 0.3 : 0.5;
  if (/[0-9]/.test(ch)) return 0.5;
  if (ch === ' ') return 0.25;
  if (/[()[\],.:;′°']/.test(ch)) return 0.33;
  if (/[=+−\-×·<>≤≥]/.test(ch)) return 0.58;
  if (/[√∠△⊥∥□]/.test(ch)) return 0.7;
  return 0.6;
}
export function runsWidth(runs: Run[], size: number): number {
  return runs.reduce((sum, run) => sum + [...run.text].reduce((w, ch) => w + charWidth(ch), 0) * size * (run.shift ? SMALL : 1), 0);
}
export const RUN_SMALL = SMALL;

/** The plain text a screen reader or the gate reads: symbols kept, markup notation dropped. */
export const labelPlain = (source: string) => labelRuns(source).map(run => run.text).join('');

/** Commands expanded, ^ and _ kept, look-alike symbols unified (º ˚ → °, ² ³ → ^2 ^3): the notation the claim readers parse. */
const flat = (source: string) => expand(source).map(part => part.text).join('').replace(/[º˚]/g, '°').replace(/\^\{?°\}?/g, '°')
  .replace(/²/g, '^2').replace(/³/g, '^3').replace(/[{}]/g, m => m === '{' ? '(' : ')');
/** Letters a student reads as a name or an unknown (x, 2a, θ, ?, 가): such a label is a symbol, not a number to check. */
const NAMES = /[a-zA-Zα-ωθ가-힣?□]/;
function numberOf(text: string): number | null {
  if (!text || NAMES.test(text.replace(/π|sqrt/g, ''))) return null;
  return constantValue(text.replace(/(\d|\))√(\d+(?:\.\d+)?|\([^)]*\))/g, '$1*sqrt($2)').replace(/√(\d+(?:\.\d+)?|\([^)]*\))/g, 'sqrt($1)').replace(/π/g, 'pi'));
}
export type Claim = { kind: 'empty' } | { kind: 'number'; value: number } | { kind: 'symbol' } | { kind: 'unreadable' };
/**
 * What a length, angle or axis label says. A number is checked against the drawing; a symbol (x, 2a, x+1, θ, ?) cannot be and is
 * allowed; a label with digits that reads as neither ("3;5", "9 cm cm", "50°C") is `unreadable` and refused, so a figure never
 * carries a number nobody checked. "AB=9" and "∠B=50°" are read by their right side; cm·mm·km·cm² (with or without
 * parentheses) are dropped from lengths and ° 도 from angles.
 */
export function readClaim(source: string, unit: 'length' | 'angle' | 'plain' = 'plain'): Claim {
  let text = flat(source).replace(/\s+/g, '').replace(/−/g, '-');
  if (!text) return { kind: 'empty' };
  const eq = text.lastIndexOf('=');
  if (eq >= 0) text = text.slice(eq + 1);
  if (unit === 'length') text = text.replace(/\(?(?:cm\^2|cm|mm|km)\)?$/, '');
  if (unit === 'angle') text = text.replace(/(?:°|도)$/, '');
  const value = numberOf(text);
  if (value !== null) return { kind: 'number', value };
  if (NAMES.test(text.replace(/π|sqrt|√/g, ''))) return { kind: 'symbol' };
  return /\d/.test(text) || !text ? { kind: 'unreadable' } : { kind: 'symbol' };
}
/** A label's numeric value: "6", "6 cm", "9(cm)", "AB=9", "3√2", "5/2". Null for symbols and unreadable text. */
export function labelNumber(source: string): number | null {
  const claim = readClaim(source, 'length');
  return claim.kind === 'number' ? claim.value : null;
}
/** An angle label in degrees ("40°", "40^\circ", "50º", "∠B=50°", "40도"), or null (θ, x, ∠A …). */
export function angleLabelDegrees(source: string): number | null {
  const claim = readClaim(source, 'angle');
  return claim.kind === 'number' ? claim.value : null;
}
function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    else if (text[i] === ',' && depth === 0) { parts.push(text.slice(from, i)); from = i + 1; }
  }
  parts.push(text.slice(from));
  return parts;
}
/**
 * A point label: its name ("A", "P′", "A_1") and, when written, its coordinates "P(1, −4)" / "(a, 2)" — each part a Claim.
 * Digits outside those forms ("P(3; 5)", "P 3,5") are `unreadable`.
 */
export function pointLabelClaim(source: string): { kind: 'name' } | { kind: 'coords'; x: Claim; y: Claim } | { kind: 'unreadable' } {
  const text = flat(source).trim();
  const rest = text.replace(/^[A-Z]′*(?:_\(?\d+\)?|\d)?/, '').trim();
  if (!rest) return { kind: 'name' };
  const inner = /^\((.*)\)$/.exec(rest);
  if (inner) {
    const parts = splitTop(inner[1]);
    if (parts.length === 2) return { kind: 'coords', x: readClaim(parts[0]), y: readClaim(parts[1]) };
  }
  return /\d/.test(rest) ? { kind: 'unreadable' } : { kind: 'name' };
}
/** "P(1, 2)", "(−1, 3)", "A(√2, 0)" → [x, y]; null when either part is not a number (a, f(a)). */
export function coordinateClaim(source: string): [number, number] | null {
  const claim = pointLabelClaim(source);
  return claim.kind === 'coords' && claim.x.kind === 'number' && claim.y.kind === 'number' ? [claim.x.value, claim.y.value] : null;
}
export type Equation = { kind: 'none' } | { kind: 'symbolic' } | { kind: 'y'; f: Fn } | { kind: 'x'; value: number } | { kind: 'unreadable' };
/**
 * A curve or line label: "y=x^2-2x", "y=x²", "y=|x|", "y=√x" → `y` with the function; "x=1" → `x`; "y=f(x)", "y=ax+b" →
 * `symbolic` (other names: not checkable); not an equation → `none`; an equation the grammar cannot read → `unreadable`.
 */
export function equationClaim(source: string): Equation {
  const text = flat(source).replace(/−/g, '-').replace(/\|([^|]+)\|/g, 'abs($1)').trim();
  const m = /^([xy])\s*=\s*(.+)$/.exec(text);
  if (!m) return { kind: 'none' };
  if (m[1] === 'x') { const claim = readClaim(m[2]); return claim.kind === 'number' ? { kind: 'x', value: claim.value } : claim.kind === 'symbol' ? { kind: 'symbolic' } : { kind: 'unreadable' }; }
  const rhs = m[2].replace(/√\s*(\d+(?:\.\d+)?|x|\([^)]*\))/g, 'sqrt($1)').replace(/π/g, 'pi');
  if (/[a-zA-Zα-ωθ가-힣]/.test(rhs.replace(/sqrt|sin|cos|tan|abs|exp|ln|log|pi|[xe]/g, ''))) return { kind: 'symbolic' };
  try { return { kind: 'y', f: compileExpr(rhs) }; } catch { return { kind: 'unreadable' }; }
}
/** "y=x^2-2x+1" → f; null for symbolic or unreadable labels. */
export function functionClaim(source: string): Fn | null {
  const claim = equationClaim(source);
  return claim.kind === 'y' ? claim.f : null;
}
