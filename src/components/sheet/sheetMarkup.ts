/**
 * The markup of one printed line of a v1 sheet, as HTML text. The proposer measures exactly this (src/lib/sheet/
 * measure.ts) and every viewer draws exactly this (ExamSheet.tsx), so a line is the same DOM in both places.
 *
 * A line is `<span class="xs1-li">` holding its units, each `<span class="xs1-u">`, with a zero-width space
 * between two units (`.xs1-g`: screen readers keep the words apart; the 11 units of gap are a margin, never a
 * glyph). A formula inside a unit is `<span class="xs1-m">` around KaTeX's own markup; a display formula is a unit
 * of its own on a line of its own.
 *
 * Part of layout version 1 (contract 4.6): do not change what this writes once v1 is released.
 */
import { renderLatexToHtml } from '../../lib/math.ts';
import { sheetRuns, sheetUnits, type SheetUnit } from '../../lib/sheet/v1.ts';
import type { SheetItem, SheetLayout, SheetLine } from '../../lib/sheet/types.ts';
import '../../styles/sheet-font-v1.css';
import '../../styles/exam-sheet-v1.css';

/** The face the sheet is set in, as `document.fonts` wants it. */
export const SHEET_FONT = '400 36px "BaeumSheetSerif1"';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (ch) => ESCAPES[ch]);

/** The class of a unit's element. */
export function sheetUnitClass(unit: SheetUnit): string {
  return unit.kind === 'display' ? 'xs1-u is-display' : 'xs1-u';
}

/** What goes inside a unit's element: its words as text, its formulas through KaTeX. */
export function sheetUnitInnerHtml(unit: SheetUnit): string {
  if (unit.kind === 'display') return renderLatexToHtml(unit.tex, true);
  if (unit.kind !== 'unit') return '';
  return unit.parts.map((part) => ('math' in part ? `<span class="xs1-m">${renderLatexToHtml(part.math, false)}</span>` : escapeHtml(part.text))).join('');
}

/** One unit as HTML. */
export function sheetUnitHtml(unit: SheetUnit): string {
  return `<span class="${sheetUnitClass(unit)}">${sheetUnitInnerHtml(unit)}</span>`;
}

/** The inside of a line's `.xs1-li`: its units, a zero-width space between two of them. */
export function sheetLineHtml(units: readonly SheetUnit[]): string {
  return units
    .filter((unit) => unit.kind !== 'br')
    .map(sheetUnitHtml)
    .join('<span class="xs1-g"> </span>');
}

/** The units drawn on line `k` of a run: from its first unit up to the next line's, breaks left out. */
export function sheetLineUnits(units: readonly SheetUnit[], lines: readonly SheetLine[], k: number): SheetUnit[] {
  const start = lines[k]?.[0] ?? 0;
  const end = k + 1 < lines.length ? lines[k + 1][0] : units.length;
  return units.slice(start, end).filter((unit) => unit.kind !== 'br');
}

/** Whether a line is a display formula (a line of its own, centred, never fitted). */
export function isDisplayLine(units: readonly SheetUnit[]): boolean {
  return units.length === 1 && units[0].kind === 'display';
}

/** Every printed word of an item, for asking the browser to load the faces that cover them. */
export function sheetPrintedText(item: SheetItem): string {
  const texts = [item.heading, ...sheetRuns(item, 1).map((run) => run.text)];
  const words: string[] = [];
  for (const text of texts) {
    for (const unit of sheetUnits(typeof text === 'string' ? text : '')) {
      if (unit.kind === 'unit') for (const part of unit.parts) if ('text' in part) words.push(part.text);
    }
  }
  // The marks and the fixed words the sheet prints itself.
  words.push('①②③④⑤⑥⑦⑧⑨⑩ (가)(나)(다)(라)(마)(바) ㄱ.ㄴ.ㄷ.ㄹ.ㅁ.ㅂ. <보 기> 풀이 0123456789.[]점');
  return words.join(' ');
}

/** A layout's lines of one run, or none. */
export function runLines(layout: Pick<SheetLayout, 'runs'>, index: number): SheetLine[] {
  const lines = Array.isArray(layout.runs) ? layout.runs[index] : undefined;
  return Array.isArray(lines) ? lines : [];
}
