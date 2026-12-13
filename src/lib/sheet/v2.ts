/**
 * Layout version 2 of the sheet: adds support for CSAT-style monochrome textbook illustrations while
 * keeping layout version 1 (`v1.ts`) 100% frozen and untouched.
 *
 * Pure: no DOM, no React, safe in both browser and Cloudflare Workers.
 * Every `v === 1` call delegates directly to `v1.ts` with zero behavior change.
 */
import { sanitizePublicIllustration, type PublicItemIllustration } from '../illustration/types.ts';
import {
  SHEET_LOGICAL_W,
  SHEET_VERSION_V2,
  SHEET_VERSIONS,
  type SheetItem,
  type SheetLayout,
  type SheetNote,
} from './types.ts';
import {
  SHEET_V1,
  layoutFitsItem,
  sanitizeSheetLayout,
  sanitizeSheetNote,
  sheetHeight,
  sheetParts,
  sheetRuns,
  sheetStartPages,
  type SheetPart,
  type SheetRun,
} from './v1.ts';

const V = SHEET_V1;
type SheetCols = 1 | 2 | 3 | 5;

export const SHEET_V2_ILLUS = Object.freeze({
  maxW: 620,
  maxH: 460,
  gap: 24,
});

export interface SheetIllustrationPart {
  part: 'illustration';
  kind: 'illustration';
  top: number;
  height: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type SheetPartAny = SheetPart | SheetIllustrationPart;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);
const absent = (value: unknown): value is null | undefined => value === undefined || value === null;
const isCols = (value: unknown): value is SheetCols => value === 1 || value === 2 || value === 3 || value === 5;
const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * Exact box in paper units for a v2 illustration, preserving its aspect ratio within 620 × 460.
 * Default 3:2 (e.g. 900×600 or 1536×1024) yields 620 × 413.
 */
export function sheetIllustrationBox(
  illustration: Pick<PublicItemIllustration, 'width' | 'height'> | null | undefined,
): { w: number; h: number } | null {
  if (!illustration || typeof illustration !== 'object') return null;
  const rawW = illustration.width;
  const rawH = illustration.height;
  const iw = typeof rawW === 'number' && Number.isFinite(rawW) && rawW > 0 ? rawW : 900;
  const ih = typeof rawH === 'number' && Number.isFinite(rawH) && rawH > 0 ? rawH : 600;
  const scale = Math.min(SHEET_V2_ILLUS.maxW / iw, SHEET_V2_ILLUS.maxH / ih);
  const w = Math.max(1, Math.min(SHEET_V2_ILLUS.maxW, Math.round(iw * scale)));
  const h = Math.max(1, Math.min(SHEET_V2_ILLUS.maxH, Math.round(ih * scale)));
  return { w, h };
}

/** Text runs in printing order for v1 or v2. In v2, an illustration suppresses `figtext` just like a figure. */
export function sheetRunsForVersion(item: SheetItem, cols: 1 | 2 | 3 | 5, v: number): SheetRun[] {
  if (v === 1) return sheetRuns(item, cols);
  if (!item.figure && item.illustration) {
    return sheetRuns({ ...item, figureText: undefined }, cols);
  }
  return sheetRuns(item, cols);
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

function boxTexts(item: SheetItem): string[] {
  const items = item?.box?.items;
  return Array.isArray(items) ? items.map(asText) : [];
}

function choiceTexts(item: SheetItem): string[] {
  const choices = item?.choices;
  return Array.isArray(choices) ? choices.map((choice) => asText(choice?.text)) : [];
}

function figureWordsV2(item: SheetItem): string {
  return item?.figure || item?.illustration ? '' : asText(item?.figureText).trim();
}

/**
 * Block list top-to-bottom for v1 or v2.
 * For v === 1, delegates 100% to `v1.ts`'s `sheetParts`.
 * For v === 2, includes `{ part: 'illustration', kind: 'illustration', top, height, x, y, w, h }` when `layout.illus` is set.
 */
export function sheetPartsForVersion(item: SheetItem, layout: Omit<SheetLayout, 'h'>, v: number): SheetPartAny[] {
  if (v === 1) return sheetParts(item, layout);

  const runs: unknown[] = Array.isArray(layout?.runs) ? layout.runs : [];
  let next = 0;
  const take = () => linesHeight(runs[next++]);
  const parts: SheetPartAny[] = [];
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
      (titled ? V.box.titleRoom : 0) +
        V.box.border +
        (titled ? V.box.topPadTitled : V.box.topPad) +
        inner +
        V.box.bottomPad +
        V.box.border +
        V.box.gap,
      boxRows,
    );
  }

  const figH = layout?.fig?.h;
  const illus = layout?.illus;
  if (typeof figH === 'number' && Number.isFinite(figH)) {
    add('fig', figH + V.figure.gap);
  } else if (
    !item.figure &&
    illus &&
    typeof illus.w === 'number' &&
    Number.isFinite(illus.w) &&
    typeof illus.h === 'number' &&
    Number.isFinite(illus.h)
  ) {
    const height = illus.h + SHEET_V2_ILLUS.gap;
    const x = Math.round((SHEET_LOGICAL_W - illus.w) / 2);
    parts.push({
      part: 'illustration',
      kind: 'illustration',
      top,
      height,
      x,
      y: top,
      w: illus.w,
      h: illus.h,
    });
    top += height;
  }

  if (figureWordsV2(item)) {
    add(
      'figtext',
      V.figureText.border + V.figureText.padY + take() + V.figureText.padY + V.figureText.border + V.figureText.gap,
    );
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

/** Total printed block height for v1 or v2. Delegates 100% to `v1.ts` for v === 1. */
export function sheetHeightForVersion(item: SheetItem, layout: Omit<SheetLayout, 'h'>, v: number): number {
  if (v === 1) return sheetHeight(item, layout);
  const parts = sheetPartsForVersion(item, layout, v);
  const last = parts[parts.length - 1];
  return Math.round(last.top + last.height);
}

/** Starting page count for v1 or v2 (accepts either a layout object or height `h`). */
export function sheetStartPagesForVersion(layout: Pick<SheetLayout, 'h'> | number, _v: number): number {
  const h = typeof layout === 'number' ? layout : layout?.h;
  return sheetStartPages(h);
}

/** Sanitizes a SheetLayout for version 1 or 2. Delegates 100% to `v1.ts` for v === 1. */
export function sanitizeSheetLayoutForVersion(raw: unknown, v: number): SheetLayout | null {
  if (v === 1) return sanitizeSheetLayout(raw);
  if (!isRecord(raw)) return null;
  const base = sanitizeSheetLayout(raw);
  if (!base) return null;
  if (!absent(raw.illus)) {
    if (base.fig) return null;
    const illus = raw.illus;
    if (!isRecord(illus) || !isInt(illus.w) || !isInt(illus.h)) return null;
    if (illus.w < 1 || illus.w > SHEET_V2_ILLUS.maxW || illus.h < 1 || illus.h > SHEET_V2_ILLUS.maxH) return null;
    return { ...base, illus: { w: illus.w, h: illus.h } };
  }
  return base;
}

function jsonCopy(value: unknown): unknown {
  try {
    const json = JSON.stringify(value);
    if (typeof json !== 'string' || json.length > V.limits.figureJsonChars) return undefined;
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** Reads and validates a SheetItem for v2 (same limits as v1 plus student-safe `illustration`). */
function readSheetItemV2(raw: unknown): SheetItem | null {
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
  if (!absent(raw.illustration)) {
    const illustration = sanitizePublicIllustration(raw.illustration);
    if (!illustration) return null;
    if (item.figure) return null;
    item.illustration = illustration;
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
 * Verifies whether `layout` fits `item` under layout version `v`.
 * For v === 1, delegates 100% to `v1.ts`'s `layoutFitsItem`.
 * For v === 2, verifies `illustration` and requires `layout.illus` to match `sheetIllustrationBox(item.illustration)`
 * whenever `!item.figure && item.illustration` is present (and forbids `layout.illus` otherwise), then reuses
 * v1's text-run/line/cols/fig bounds.
 */
export function layoutFitsItemForVersion(item: SheetItem, layout: SheetLayout, v: number): boolean {
  if (v === 1) return layoutFitsItem(item, layout);
  if (v !== SHEET_VERSION_V2) return false;

  const printed = readSheetItemV2(item);
  const clean = sanitizeSheetLayoutForVersion(layout, 2);
  if (!printed || !clean) return false;

  if (printed.figure && clean.illus) return false;
  if (!printed.figure && printed.illustration) {
    const expected = sheetIllustrationBox(printed.illustration);
    if (!expected || !clean.illus || clean.illus.w !== expected.w || clean.illus.h !== expected.h) return false;
  } else if (clean.illus) {
    return false;
  }

  // Reuse v1's exact item/run/line/cols/fig structural validation (suppressing figureText when illustration is printed).
  const { illustration: _illus, ...v1Rest } = printed;
  const v1Item: SheetItem = printed.illustration ? { ...v1Rest, figureText: undefined } : v1Rest;
  const { illus: _layoutIllus, ...v1Layout } = clean;
  return layoutFitsItem(v1Item, v1Layout);
}

/**
 * Sanitizes any versioned SheetNote (`v: 1`, `v: 2`, or an unknown future version preserved for the reload prompt).
 * Delegates v === 1 directly to frozen `v1.ts`.
 */
export function sanitizeSheetNoteAny(raw: unknown): SheetNote | null {
  if (!isRecord(raw)) return null;
  const v = raw.v;
  if (!isInt(v) || v < 1 || v > 999) return null;
  if (typeof raw.hash !== 'string' || !/^[0-9a-f]{16}$/.test(raw.hash)) return null;

  if (v === 1) return sanitizeSheetNote(raw);

  if (v === SHEET_VERSION_V2) {
    const item = readSheetItemV2(raw.item);
    const layout = sanitizeSheetLayoutForVersion(raw.layout, 2);
    if (!item || !layout) return null;
    if (!layoutFitsItemForVersion(item, layout, 2) || sheetHeightForVersion(item, layout, 2) !== layout.h) {
      return null;
    }
    return { v: SHEET_VERSION_V2, hash: raw.hash, item, layout };
  }

  if (!SHEET_VERSIONS.includes(v)) {
    const item = readSheetItemV2(raw.item);
    const layout = sanitizeSheetLayoutForVersion(raw.layout, 2);
    const rawH = isRecord(raw.layout) ? raw.layout.h : undefined;
    return {
      v,
      hash: raw.hash,
      item: item ?? { heading: '', stem: '' },
      layout: layout ?? { h: isInt(rawH) && rawH > 0 && rawH <= V.maxPages * V.pageH ? rawH : 0, runs: [] },
    };
  }

  return null;
}
