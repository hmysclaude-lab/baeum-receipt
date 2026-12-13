/**
 * The sheet: an exam item printed on a pad's paper, with the ink written directly on it.
 *
 * A *unit* is 1/1000 of the paper width (strokes are stored in units: x 0..1000, y 0..600 per page). The item is
 * laid out once at a logical width of 1000 px (one px per unit); the result is stored with the note as a
 * `SheetNote` and never changes, so every viewer draws the same lines under the same ink.
 *
 * Data only: imported by the Worker, so nothing here (or in `v1.ts`, `item.ts`) touches React or the DOM.
 * The layout rules of version 1 are in `v1.ts`; what goes into a `SheetItem` is decided in `item.ts`.
 */
import type { ExamBox, ExamPoints, PublicItemIllustration } from '../../types/domain.ts';
import type { FigureSpec } from '../figure/spec.ts';

export const SHEET_VERSION = 1;
export const SHEET_VERSION_V2 = 2;
/** Layout versions this build can draw. */
export const SHEET_VERSIONS: readonly number[] = [1, 2];
/** CSS width the item is laid out at before the pad scales it: one px per paper unit. */
export const SHEET_LOGICAL_W = 1000;
export const SHEET_MAX_H = 4200;
export const SHEET_MIN_WORK = 900;
/** Widest paper at 100 % zoom in CSS px: inline, and in fullscreen. */
export const SHEET_MAX_CSS_W = 560;
export const SHEET_FULLSCREEN_MAX_CSS_W = 1000;

/** What is printed. Never an answer, a hint or an explanation. */
export interface SheetItem {
  heading: string;
  /** "2" prints 「2.」 before the stem (R practice pad). */
  number?: string;
  /** The stem without choices that were written inside it. */
  stem: string;
  points?: ExamPoints;
  box?: ExamBox;
  figure?: FigureSpec;
  figurePresentation?: unknown;
  /** Generated CSAT-style monochrome illustration; printed only when there is no figure. */
  illustration?: PublicItemIllustration;
  /** Words for a figure that cannot be drawn; printed only when there is no figure or illustration. */
  figureText?: string;
  choices?: Array<{ id: string; text: string }>;
}
/** One printed line: index of its first unit, width and height in units (integers). */
export type SheetLine = [start: number, width: number, height: number];
export interface SheetLayout {
  /** Height of the whole printed block; equals sheetHeight(item, layout). */
  h: number;
  /** One entry per text run, in the order of sheetRuns(item, cols). */
  runs: SheetLine[][];
  fig?: { w: number; h: number };
  illus?: { w: number; h: number };
  cols?: 1 | 2 | 3 | 5;
}
export interface SheetNote { v: number; hash: string; item: SheetItem; layout: SheetLayout }
export interface SheetProposal { v: number; hash: string; layout: SheetLayout }
export type SheetRefusal = 'closed' | 'mismatch' | 'unavailable' | 'version';

/** Layout version for an item: v2 when printing an illustration (without a figure), else frozen v1. */
export function sheetVersionForItem(item: SheetItem): 1 | 2 {
  return !item.figure && Boolean(item.illustration) ? 2 : 1;
}
