/**
 * Layout version 1 of the sheet. FROZEN once released: a note stores `v: 1` with its lines, and every device
 * draws those lines with exactly these numbers and this tokenizer for as long as the note lives. A change to
 * anything in this file is a new version (a new file, `SHEET_VERSION = 2`), never an edit here.
 *
 * Pure: no DOM, no React, nothing from `src/components`. The same code runs in the browser (the proposer lays
 * the item out, every viewer draws it), in the Worker (the room checks a proposal) and in the tests.
 *
 * All numbers are paper units (1/1000 of the paper width, one CSS px at the logical width of 1000) unless they
 * say px.
 *
 * How the pieces go together:
 *   proposer  `sheetRuns(item, cols)` gives the text runs and their line widths; each run is cut by `sheetUnits`,
 *             every unit is measured, `breakSheetLines` chooses the lines, `toSheetLine` makes the stored
 *             triple; `sheetChoiceCols` and `sheetFigureBox` give the columns and the figure box;
 *             `sheetHeight` gives `h`. The result is a `SheetLayout`.
 *   room      `layoutFitsItem(itsOwnItem, layout)`, then `sheetHeight(itsOwnItem, layout) === layout.h`.
 *   viewer    `sanitizeSheetNote` on what it received or stored, then draws run by run: the units of
 *             `sheetUnits(run.text)` from each line's first unit up to the next line's, in blocks whose heights
 *             are `sheetParts` and the stored line heights. Nothing is measured again.
 */
import { SHEET_LOGICAL_W, SHEET_MAX_H, SHEET_MIN_WORK, SHEET_VERSIONS } from './types.ts';
import type { SheetItem, SheetLayout, SheetLine, SheetNote } from './types.ts';

/* ───────────────────────────────────────────────────────────────────────────── constants ── */

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/**
 * Every number of layout version 1, in one place. The renderer, the measuring code, the pad's grid and the
 * room's checks read them from here; `tests/sheet*.test.ts` pin them.
 */
export const SHEET_V1 = deepFreeze({
  version: 1,
  /** One page of paper is 1000 × 600; a pad has at most 20 pages. */
  pageW: SHEET_LOGICAL_W,
  pageH: 600,
  maxPages: 20,
  /** A taller item gets no sheet; a new pad leaves at least this much room under the item. */
  maxH: SHEET_MAX_H,
  minWork: SHEET_MIN_WORK,
  /** Text is 36 px (Hangul and Latin); formulas are 1.1em. */
  textSize: 36,
  mathScale: 1.1,
  /** Line pitch: a stored line is at least 60 high (taller with a tall formula) and never taller than a page. */
  lineMin: 60,
  lineMax: 600,
  /** The gap between two words on a line. Fixed; never a space glyph. */
  wordGap: 11,
  /** A word stays on the line while `x + wordGap + width <= maxWidth + breakTolerance`. */
  breakTolerance: 0.5,
  /** A drawn line further than this from its stored width is fitted with scaleX. */
  fitTolerance: 2,
  /** The item sits in [0, h] from the top of page 1: 40 of top padding, 44 at each side, 912 of content. */
  topPad: 40,
  sideMargin: 44,
  contentW: 912,
  /** Heading: 26 px text in a 44-high line, a 3 px rule, 26 of gap. */
  head: { textSize: 26, h: 44, rule: 3, gap: 26 },
  /** Stem: its lines, then the gap. */
  stem: { textW: 912, gap: 20 },
  /**
   * Box of (가)(나)… conditions or of a <보 기>: 4 at each side, 2 of border, 30 of side padding; 20 of top
   * padding, or 30 with 34 above it for the 「<보 기>」 title; 18 of bottom padding; 24 of gap; marks in a
   * column of 78.
   */
  box: { sideMargin: 4, border: 2, sidePad: 30, topPad: 20, topPadTitled: 30, titleRoom: 34, bottomPad: 18, gap: 24, markW: 78, textW: 762 },
  /** Figure: scaled by min(1.6, 880 / sceneW, 960 / sceneH), centred, then the gap. */
  figure: { maxScale: 1.6, maxW: 880, maxH: 960, gap: 24 },
  /** Words for a figure that cannot be drawn: 2 of dashed border, padding 16 × 24, then the gap. */
  figureText: { border: 2, padY: 16, padX: 24, textW: 860, gap: 24 },
  /**
   * Choices: marks in a column of 50, 16 between columns, 4 between rows, 8 after. `textW` is the line width of
   * a choice's text by column count; `fitW` is the widest one-line choice that still gets that many columns.
   */
  choices: {
    markW: 50,
    colGap: 16,
    rowGap: 4,
    gap: 8,
    textW: { 5: 119.6, 3: 243.3, 2: 398, 1: 862 },
    fitW: { 5: 119, 3: 243, 2: 398 },
  },
  /** The 「풀이」 rule that closes the item: 18 above it, 40 high. */
  work: { above: 18, h: 40 },
  /**
   * Grid and ruled lines of a sheet pad, drawn only below the item: ruled lines every 60; grid lines on
   * multiples of the smallest of 30 / 60 / 120 that is at least 16 px on screen, every fourth one major.
   */
  grid: { ruledStep: 60, minorSteps: [30, 60, 120], minorMinPx: 16, majorEvery: 4 },
  /**
   * What a stored note may hold at most: lines per run, box entries, choices, and so runs (the stem, the box
   * entries, the figure words, the choices), and the width of a line. The sizes of the item's texts are far
   * above anything that fits a sheet of 4200: they keep junk out and never cut a real item.
   */
  limits: {
    linesPerRun: 120,
    boxItems: 12,
    choices: 12,
    runs: 26,
    lineW: SHEET_LOGICAL_W,
    headingChars: 200,
    numberChars: 12,
    textChars: 20_000,
    choiceIdChars: 64,
    figureJsonChars: 200_000,
  },
} as const);

const V = SHEET_V1;
type SheetCols = 1 | 2 | 3 | 5;

/* ───────────────────────────────────────────────────────────────────────────── tokenizer ── */

export type SheetUnit =
  | { kind: 'unit'; parts: Array<{ text: string } | { math: string }> }
  | { kind: 'display'; tex: string }
  | { kind: 'br' };

type MathSegment = { kind: 'text' | 'inline' | 'display'; content: string };

/** `$3000원 …$`: a price, not a formula (the rule every other screen uses for `$`, copied here and frozen). */
function looksLikeCurrencySpan(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return true;
  if (/^\s|\s$/.test(inner)) return true;
  return /^\d+(?:[.,]\d+)?\s*[가-힣]/.test(trimmed) && !/[=+\-*/^_\\<>]/.test(trimmed);
}

/**
 * Prose with `$…$` and `$$…$$` cut into text and formulas. `\$` is a dollar sign; a `$` that opens no formula
 * (no partner, a line break inside, a price) stays text.
 */
function mathSegments(src: string): MathSegment[] {
  if (!src.includes('$')) return src ? [{ kind: 'text', content: src }] : [];
  const out: MathSegment[] = [];
  let buffer = '';
  const flush = () => {
    if (buffer) out.push({ kind: 'text', content: buffer });
    buffer = '';
  };
  let i = 0;
  while (i < src.length) {
    if (src[i] === '\\' && src[i + 1] === '$') {
      buffer += '$';
      i += 2;
      continue;
    }
    if (src[i] === '$' && src[i + 1] === '$') {
      const end = src.indexOf('$$', i + 2);
      if (end > i + 2) {
        flush();
        out.push({ kind: 'display', content: src.slice(i + 2, end).trim() });
        i = end + 2;
        continue;
      }
    }
    if (src[i] === '$') {
      const end = src.indexOf('$', i + 1);
      if (end > i + 1) {
        const inner = src.slice(i + 1, end);
        if (!inner.includes('\n') && !looksLikeCurrencySpan(inner)) {
          flush();
          out.push({ kind: 'inline', content: inner.trim() });
          i = end + 1;
          continue;
        }
      }
    }
    buffer += src[i];
    i += 1;
  }
  flush();
  return out;
}

/**
 * Cuts a text run into the units the line breaker places.
 *
 * - `$…$` is one piece; pieces with no white space between them (`$x$축,`) form one unit that never breaks.
 * - `$$…$$` is a `display` unit: a line of its own.
 * - White space separates units and is never drawn (the gap between words is the fixed `wordGap`).
 * - A line break in the text (`\n`) is one `br`: a forced break. Blank lines are not kept, and a run never
 *   starts or ends with a `br`, so unit 0 of a run with any text is always printed.
 */
export function sheetUnits(text: string): SheetUnit[] {
  const out: SheetUnit[] = [];
  let parts: Array<{ text: string } | { math: string }> = [];
  const endUnit = () => {
    if (parts.length) out.push({ kind: 'unit', parts });
    parts = [];
  };
  for (const segment of mathSegments(typeof text === 'string' ? text : '')) {
    if (segment.kind === 'display') {
      endUnit();
      out.push({ kind: 'display', tex: segment.content });
      continue;
    }
    if (segment.kind === 'inline') {
      parts.push({ math: segment.content });
      continue;
    }
    for (const piece of segment.content.split(/(\s+)/)) {
      if (!piece) continue;
      if (!/^\s/.test(piece)) {
        parts.push({ text: piece });
        continue;
      }
      endUnit();
      if (piece.includes('\n') && out.length && out[out.length - 1].kind !== 'br') out.push({ kind: 'br' });
    }
  }
  endUnit();
  while (out.length && out[out.length - 1].kind === 'br') out.pop();
  return out;
}

/* ──────────────────────────────────────────────────────────────────────────────── lines ── */

/**
 * Chooses the lines of one run: greedy, with `wordGap` between units and `breakTolerance` of slack. Returns the
 * index of each line's first unit (ascending; `br` units start no line).
 *
 * `widths[i]` is the measured width of `units[i]` (ignored for `br`). A `display` unit is a line of its own; a
 * unit wider than the line stands alone on its line.
 */
export function breakSheetLines(units: readonly SheetUnit[], widths: readonly number[], maxWidth: number): number[] {
  const starts: number[] = [];
  const limit = maxWidth + V.breakTolerance;
  let x = 0;
  let open = false;
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (unit.kind === 'br') {
      open = false;
      continue;
    }
    if (unit.kind === 'display') {
      starts.push(i);
      open = false;
      continue;
    }
    const raw = widths[i];
    const width = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (open) {
      const end = x + V.wordGap + width;
      if (end <= limit) {
        x = end;
        continue;
      }
    }
    starts.push(i);
    x = width;
    open = true;
  }
  return starts;
}

/**
 * One stored line from what the proposer measured: the width rounded and never more than the run's width, the
 * height `min(600, max(60, ceil(measured)))`.
 */
export function toSheetLine(start: number, measuredWidth: number, measuredHeight: number, runWidth: number): SheetLine {
  const cap = Math.max(0, Math.min(V.limits.lineW, Math.floor(runWidth)));
  const width = Number.isFinite(measuredWidth) ? Math.max(0, Math.min(cap, Math.round(measuredWidth))) : 0;
  const height = Number.isFinite(measuredHeight) ? Math.min(V.lineMax, Math.max(V.lineMin, Math.ceil(measuredHeight))) : V.lineMin;
  return [start, width, height];
}

/** Columns of the choices, from the measured one-line width of the widest choice. */
export function sheetChoiceCols(widest: number): 1 | 2 | 3 | 5 {
  if (!(widest >= 0)) return 1;
  if (widest <= V.choices.fitW[5]) return 5;
  if (widest <= V.choices.fitW[3]) return 3;
  if (widest <= V.choices.fitW[2]) return 2;
  return 1;
}

/**
 * The box a figure is drawn in, from its scene size (`gateFigure(...).scene.width / height`): scaled by
 * `min(1.6, 880 / sceneW, 960 / sceneH)` and rounded. null when the scene has no size.
 */
export function sheetFigureBox(sceneW: number, sceneH: number): { w: number; h: number } | null {
  if (!(sceneW > 0) || !(sceneH > 0) || !Number.isFinite(sceneW) || !Number.isFinite(sceneH)) return null;
  const k = Math.min(V.figure.maxScale, V.figure.maxW / sceneW, V.figure.maxH / sceneH);
  return { w: Math.max(1, Math.round(sceneW * k)), h: Math.max(1, Math.round(sceneH * k)) };
}

/* ───────────────────────────────────────────────────────────────────────────────── runs ── */

/** id: 'stem' | 'box:0'… | 'figtext' | 'choice:0'…; width: the run's line width in units. */
export interface SheetRun { id: string; text: string; width: number }

const isCols = (value: unknown): value is SheetCols => value === 1 || value === 2 || value === 3 || value === 5;
const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

function boxTexts(item: SheetItem): string[] {
  const items = item?.box?.items;
  return Array.isArray(items) ? items.map(asText) : [];
}

function choiceTexts(item: SheetItem): string[] {
  const choices = item?.choices;
  return Array.isArray(choices) ? choices.map((choice) => asText(choice?.text)) : [];
}

/** Words for a figure are printed only when there is no figure. */
function figureWords(item: SheetItem): string {
  return item?.figure ? '' : asText(item?.figureText).trim();
}

/** The stem as it is printed: 「2.」 is its first word and 「[3점]」 its last, when the item has them. */
function stemText(item: SheetItem): string {
  const number = asText(item?.number).trim();
  const points = item?.points === 2 || item?.points === 3 || item?.points === 4 ? item.points : 0;
  return `${number ? `${number}. ` : ''}${asText(item?.stem)}${points ? ` [${points}점]` : ''}`;
}

/**
 * The text runs of an item in printing order: the stem, each box entry, the figure words (only without a
 * figure), each choice. `SheetLayout.runs` has one entry per run, in this order. `cols` only sets the line
 * width of the choices.
 */
export function sheetRuns(item: SheetItem, cols: 1 | 2 | 3 | 5): SheetRun[] {
  const runs: SheetRun[] = [{ id: 'stem', text: stemText(item), width: V.stem.textW }];
  boxTexts(item).forEach((text, i) => runs.push({ id: `box:${i}`, text, width: V.box.textW }));
  const words = figureWords(item);
  if (words) runs.push({ id: 'figtext', text: words, width: V.figureText.textW });
  const choiceW = V.choices.textW[isCols(cols) ? cols : 1];
  choiceTexts(item).forEach((text, i) => runs.push({ id: `choice:${i}`, text, width: choiceW }));
  return runs;
}

/* ─────────────────────────────────────────────────────────────────────────────── height ── */

/**
 * One block of the printed item, top to bottom (the names of `data-sheet-part`). Blocks touch: each one's
 * height includes its own padding and the gap under it, so the renderer needs no margins. `rows` are the
 * heights of a box's entries or of the choice grid's rows.
 */
export interface SheetPart {
  part: 'head' | 'stem' | 'box' | 'fig' | 'figtext' | 'choices' | 'work';
  top: number;
  height: number;
  rows?: number[];
}

function linesHeight(lines: unknown): number {
  if (!Array.isArray(lines)) return 0;
  let sum = 0;
  for (const line of lines) {
    const height = Array.isArray(line) ? line[2] : undefined;
    if (typeof height === 'number' && Number.isFinite(height)) sum += height;
  }
  return sum;
}

/**
 * Where each block of the item sits, from the stored line heights only:
 *
 *   head     40 + 44 + 3 + 26
 *   stem     Σ stem lines + 20
 *   box      (34 if 보기) + 2 + (30 if 보기, else 20) + Σ box lines + 18 + 2 + 24
 *   fig      fig.h + 24                       (when the layout has a figure box)
 *   figtext  2 + 16 + Σ lines + 16 + 2 + 24   (words, only when the item has no figure)
 *   choices  Σ over grid rows of the tallest cell + 4 × (rows − 1) + 8
 *   work     18 + 40
 */
export function sheetParts(item: SheetItem, layout: Omit<SheetLayout, 'h'>): SheetPart[] {
  const runs: unknown[] = Array.isArray(layout?.runs) ? layout.runs : [];
  let next = 0;
  const take = () => linesHeight(runs[next++]);
  const parts: SheetPart[] = [];
  let top = 0;
  const add = (part: SheetPart['part'], height: number, rows?: number[]) => {
    parts.push(rows ? { part, top, height, rows } : { part, top, height });
    top += height;
  };

  add('head', V.topPad + V.head.h + V.head.rule + V.head.gap);
  add('stem', take() + V.stem.gap);

  const boxRows = boxTexts(item).map(take);
  if (boxRows.length) {
    const titled = item.box?.kind === 'statements';
    const inner = boxRows.reduce((sum, h) => sum + h, 0);
    add(
      'box',
      (titled ? V.box.titleRoom : 0) + V.box.border + (titled ? V.box.topPadTitled : V.box.topPad) + inner + V.box.bottomPad + V.box.border + V.box.gap,
      boxRows,
    );
  }

  const figH = layout?.fig?.h;
  if (typeof figH === 'number' && Number.isFinite(figH)) add('fig', figH + V.figure.gap);
  if (figureWords(item)) {
    add('figtext', V.figureText.border + V.figureText.padY + take() + V.figureText.padY + V.figureText.border + V.figureText.gap);
  }

  const cells = choiceTexts(item).map(take);
  if (cells.length) {
    const cols = isCols(layout?.cols) ? layout.cols : 1;
    const rows: number[] = [];
    for (let i = 0; i < cells.length; i += cols) rows.push(Math.max(...cells.slice(i, i + cols)));
    add('choices', rows.reduce((sum, h) => sum + h, 0) + V.choices.rowGap * (rows.length - 1) + V.choices.gap, rows);
  }

  add('work', V.work.above + V.work.h);
  return parts;
}

/** Height of the whole printed block: the sum of `sheetParts`. An integer for every valid layout. */
export function sheetHeight(item: SheetItem, layout: Omit<SheetLayout, 'h'>): number {
  const parts = sheetParts(item, layout);
  const last = parts[parts.length - 1];
  return Math.round(last.top + last.height);
}

/** Pages of a new sheet pad: the item and at least 900 of working room under it, at most 20. */
export function sheetStartPages(h: number): number {
  const height = Number.isFinite(h) && h > 0 ? h : 0;
  return Math.min(V.maxPages, Math.max(1, Math.ceil((height + V.minWork) / V.pageH)));
}

/** Where the grid or the ruled lines may start: the first multiple of 60 at or after the item's end `h`. */
export function sheetGridTop(h: number): number {
  const height = Number.isFinite(h) && h > 0 ? h : 0;
  return Math.ceil(height / V.lineMin) * V.lineMin;
}

/* ─────────────────────────────────────────────────────────────────────────── sanitizers ── */

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);
const absent = (value: unknown): value is null | undefined => value === undefined || value === null;

const MAX_UNIT_INDEX = 100_000;

/**
 * A stored or received layout rebuilt from its known keys, or null when anything is out of range: `h` an
 * integer in 1..4200; 1..26 runs of at most 120 lines; every line three integers with starts ascending from 0,
 * width 0..1000 and height 60..600; a figure box within 880 × 960; columns one of 1 / 2 / 3 / 5.
 */
export function sanitizeSheetLayout(raw: unknown): SheetLayout | null {
  if (!isRecord(raw)) return null;
  const h = raw.h;
  if (!isInt(h) || h < 1 || h > V.maxH) return null;
  if (!Array.isArray(raw.runs) || raw.runs.length < 1 || raw.runs.length > V.limits.runs) return null;
  const runs: SheetLine[][] = [];
  for (const rawRun of raw.runs as unknown[]) {
    if (!Array.isArray(rawRun) || rawRun.length > V.limits.linesPerRun) return null;
    const lines: SheetLine[] = [];
    let previous = -1;
    for (const rawLine of rawRun as unknown[]) {
      if (!Array.isArray(rawLine) || rawLine.length !== 3) return null;
      const [start, width, height] = rawLine as unknown[];
      if (!isInt(start) || !isInt(width) || !isInt(height)) return null;
      if (lines.length === 0 ? start !== 0 : start <= previous) return null;
      if (start > MAX_UNIT_INDEX) return null;
      if (width < 0 || width > V.limits.lineW) return null;
      if (height < V.lineMin || height > V.lineMax) return null;
      previous = start;
      lines.push([start, width, height]);
    }
    runs.push(lines);
  }
  const layout: SheetLayout = { h, runs };
  if (!absent(raw.fig)) {
    const fig = raw.fig;
    if (!isRecord(fig) || !isInt(fig.w) || !isInt(fig.h)) return null;
    if (fig.w < 1 || fig.w > V.figure.maxW || fig.h < 1 || fig.h > V.figure.maxH) return null;
    layout.fig = { w: fig.w, h: fig.h };
  }
  if (!absent(raw.cols)) {
    if (!isCols(raw.cols)) return null;
    layout.cols = raw.cols;
  }
  return layout;
}

/** A JSON value copied through JSON (what storage and the wire do to it), or undefined when it is not one. */
function jsonCopy(value: unknown): unknown {
  try {
    const json = JSON.stringify(value);
    if (typeof json !== 'string' || json.length > V.limits.figureJsonChars) return undefined;
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/**
 * A printed item rebuilt from its known keys, or null when it is not one a note may hold (a known key of the
 * wrong type, more entries or longer texts than `limits`). Never altered: what it returns prints exactly what
 * it was given.
 */
function readSheetItem(raw: unknown): SheetItem | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.heading !== 'string' || raw.heading.length > V.limits.headingChars) return null;
  if (typeof raw.stem !== 'string' || !raw.stem.trim() || raw.stem.length > V.limits.textChars) return null;
  const item: SheetItem = { heading: raw.heading, stem: raw.stem };
  if (!absent(raw.number)) {
    if (typeof raw.number !== 'string' || raw.number.length > V.limits.numberChars) return null;
    if (raw.number) item.number = raw.number;
  }
  if (!absent(raw.points)) {
    if (raw.points !== 2 && raw.points !== 3 && raw.points !== 4) return null;
    item.points = raw.points;
  }
  if (!absent(raw.box)) {
    const box = raw.box;
    if (!isRecord(box) || (box.kind !== 'conditions' && box.kind !== 'statements')) return null;
    if (!Array.isArray(box.items) || box.items.length > V.limits.boxItems) return null;
    const items: string[] = [];
    for (const entry of box.items as unknown[]) {
      if (typeof entry !== 'string' || entry.length > V.limits.textChars) return null;
      items.push(entry);
    }
    if (items.length) item.box = { kind: box.kind, items };
  }
  if (!absent(raw.figure)) {
    const figure = jsonCopy(raw.figure);
    if (!isRecord(figure)) return null;
    item.figure = figure as unknown as SheetItem['figure'];
  }
  if (!absent(raw.figurePresentation)) {
    const presentation = jsonCopy(raw.figurePresentation);
    if (presentation === undefined) return null;
    if (presentation !== null) item.figurePresentation = presentation;
  }
  if (!absent(raw.figureText)) {
    if (typeof raw.figureText !== 'string' || raw.figureText.length > V.limits.textChars) return null;
    if (raw.figureText) item.figureText = raw.figureText;
  }
  if (!absent(raw.choices)) {
    if (!Array.isArray(raw.choices) || raw.choices.length > V.limits.choices) return null;
    const choices: Array<{ id: string; text: string }> = [];
    for (const entry of raw.choices as unknown[]) {
      if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.text !== 'string') return null;
      if (entry.id.length > V.limits.choiceIdChars || entry.text.length > V.limits.textChars) return null;
      choices.push({ id: entry.id, text: entry.text });
    }
    if (choices.length) item.choices = choices;
  }
  return item;
}

/**
 * A stored or received note rebuilt from its known keys only (`v`, `hash`, `item`, `layout`, and inside them
 * the keys of `SheetItem` and `SheetLayout`); everything else is dropped. null when it is not a note.
 *
 * For a version this build draws, the result is always drawable: the layout fits the item (`layoutFitsItem`)
 * and `layout.h` equals `sheetHeight(item, layout)`. The hash is not recomputed (it is the proposer's check
 * against the room, not a property of a stored note).
 *
 * A note of a version this build cannot draw is kept, so the screen can ask for a refresh instead of showing
 * blank paper: `v` and `hash` are real, `item` and `layout` are kept when they have this version's shape and
 * are empty otherwise. Never draw a note whose `v` is not in `SHEET_VERSIONS`.
 */
export function sanitizeSheetNote(raw: unknown): SheetNote | null {
  if (!isRecord(raw)) return null;
  const v = raw.v;
  if (!isInt(v) || v < 1 || v > 999) return null;
  if (typeof raw.hash !== 'string' || !/^[0-9a-f]{16}$/.test(raw.hash)) return null;
  const item = readSheetItem(raw.item);
  const layout = sanitizeSheetLayout(raw.layout);
  if (!SHEET_VERSIONS.includes(v)) {
    const rawH = isRecord(raw.layout) ? raw.layout.h : undefined;
    return {
      v,
      hash: raw.hash,
      item: item ?? { heading: '', stem: '' },
      layout: layout ?? { h: isInt(rawH) && rawH > 0 && rawH <= V.maxPages * V.pageH ? rawH : 0, runs: [] },
    };
  }
  if (!item || !layout) return null;
  if (!fits(item, layout) || sheetHeight(item, layout) !== layout.h) return null;
  return { v, hash: raw.hash, item, layout };
}

/**
 * Whether a layout can be the layout of this item (the bounds the room applies to a proposal): the layout is
 * within the ranges of `sanitizeSheetLayout`; it has as many runs as `sheetRuns` gives; in every run the line
 * starts ascend from 0 and stay below the run's unit count (no lines for a run without text); a figure box
 * only for an item with a figure; and columns (one of 1 / 2 / 3 / 5) whenever the item has choices. The item
 * itself must be one a note may hold (`limits`), so whatever passes here and has the right `h` is a note that
 * `sanitizeSheetNote` gives back on every device.
 *
 * The lines must also be lines `breakSheetLines` could have chosen: a line starts after every forced break
 * and on and after every display formula, never on a break itself, and no stored width is wider than its run
 * (`toSheetLine` never stores more). Any width a measurement can give stays possible; only the structure that
 * every viewer draws the same way is checked.
 *
 * It does not compare `layout.h` with `sheetHeight(item, layout)`: the room checks that next.
 */
export function layoutFitsItem(item: SheetItem, layout: SheetLayout): boolean {
  const printed = readSheetItem(item);
  const clean = sanitizeSheetLayout(layout);
  if (!printed || !clean) return false;
  return fits(printed, clean);
}

/** `layoutFitsItem` for an item and a layout that have both been read already. */
function fits(item: SheetItem, clean: SheetLayout): boolean {
  if (clean.fig && !item.figure) return false;
  const hasChoices = choiceTexts(item).length > 0;
  if (hasChoices && !clean.cols) return false;
  const runs = sheetRuns(item, clean.cols ?? 1);
  if (clean.runs.length !== runs.length) return false;
  for (let i = 0; i < runs.length; i += 1) {
    const units = sheetUnits(runs[i].text);
    const lines = clean.runs[i];
    if (units.length === 0) {
      if (lines.length) return false;
      continue;
    }
    if (!lines.length) return false;
    if (lines[lines.length - 1][0] >= units.length) return false;
    if (!linesHonourUnits(units, lines, runs[i].width)) return false;
  }
  return true;
}

/**
 * The structure `breakSheetLines` and `toSheetLine` always give: a forced break starts no line and the unit
 * after it starts one; a display formula starts a line and so does the unit after it; every width is at most
 * the run's width (rounded down, as `toSheetLine` stores it). Starts are known to ascend from 0.
 */
function linesHonourUnits(units: readonly SheetUnit[], lines: readonly SheetLine[], runWidth: number): boolean {
  const cap = Math.max(0, Math.min(V.limits.lineW, Math.floor(runWidth)));
  const starts = new Set<number>();
  for (const [start, width] of lines) {
    if (width > cap) return false;
    starts.add(start);
  }
  for (let u = 0; u < units.length; u += 1) {
    const kind = units[u].kind;
    if (kind === 'br') {
      if (starts.has(u)) return false;
      continue;
    }
    const before = u > 0 ? units[u - 1].kind : null;
    const mustStart = u === 0 || kind === 'display' || before === 'br' || before === 'display';
    if (mustStart && !starts.has(u)) return false;
  }
  return true;
}
