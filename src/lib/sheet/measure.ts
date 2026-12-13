/**
 * Lays an item out in the browser (contract 3.3): waits for the sheet font, measures every unit alone in an
 * off-screen box that is inside no transform, chooses the lines with `breakSheetLines`, and returns what a note
 * stores. Browser only. Results are kept by item hash for the life of the page.
 *
 * The markup measured is the markup drawn (src/components/sheet/sheetMarkup.ts), inside a `.xs1` root with the
 * v1 stylesheet, so a line's stored width and height are those of the line every viewer draws.
 */
import { gateFigure } from '../figure/gate.ts';
import {
  SHEET_FONT,
  isDisplayLine,
  sheetLineHtml,
  sheetLineUnits,
  sheetPrintedText,
  sheetUnitHtml,
} from '../../components/sheet/sheetMarkup.ts';
import { sheetItemHash } from './item.ts';
import { SHEET_LOGICAL_W, sheetVersionForItem, type SheetItem, type SheetLayout, type SheetLine } from './types.ts';
import {
  SHEET_V1,
  breakSheetLines,
  sheetChoiceCols,
  sheetFigureBox,
  sheetUnits,
  toSheetLine,
  type SheetUnit,
} from './v1.ts';
import { sheetHeightForVersion, sheetIllustrationBox, sheetRunsForVersion } from './v2.ts';

type Measured = { layout: SheetLayout; fontsOk: boolean };

/** Default wait for the fonts before measuring with what the page has (3.4). */
const FONT_WAIT_MS = 4000;

const results = new Map<string, Promise<Measured>>();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One animation frame, or 50 ms where frames do not run (a tab in the background). */
const frame = () =>
  new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish);
    setTimeout(finish, 50);
  });

/**
 * `document.fonts.ready`, two animation frames, `document.fonts.ready` again, at most `maxMs`; the faces that
 * cover `text` are asked for first. True when they settled in time and the sheet's face is loaded for `text`.
 */
async function settleFonts(text: string, maxMs: number): Promise<boolean> {
  const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
  if (!fonts) return false;
  let settled = false;
  const work = (async () => {
    try {
      await fonts.load(SHEET_FONT, text);
    } catch {
      /* measured with what the page has */
    }
    await fonts.ready;
    await frame();
    await frame();
    await fonts.ready;
    settled = true;
  })();
  await Promise.race([work, sleep(Math.max(0, maxMs))]);
  if (!settled) return false;
  try {
    return fonts.check(SHEET_FONT, text);
  } catch {
    return false;
  }
}

/** The off-screen measuring box (3.3-3): fixed, 20000 px to the left, 1000 px wide, hidden, inside no transform. */
function measuringBox(): { host: HTMLElement; root: HTMLElement } {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('data-sheet-measure', '');
  host.style.cssText = `position:fixed;left:-20000px;top:0;width:${SHEET_LOGICAL_W}px;visibility:hidden;pointer-events:none;contain:layout style;`;
  const root = document.createElement('div');
  root.className = 'xs1';
  host.appendChild(root);
  document.body.appendChild(host);
  return { host, root };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Widths and lines of every text run of an item, measured in `root`. */
async function measureRuns(
  item: SheetItem,
  root: HTMLElement,
  fontWaitMs: number,
  version: 1 | 2,
): Promise<{ runs: SheetLine[][]; cols?: 1 | 2 | 3 | 5; fontsOk: boolean }> {
  // Every text the item can print, cut into units. A choice run keeps its text whatever the columns.
  const allRuns = sheetRunsForVersion(item, 1, version);
  const unitsByRun = allRuns.map((run) => sheetUnits(run.text));

  // 1. Every unit alone, one per row, so the browser has to lay the words out and ask for their faces.
  const cells: Array<Array<HTMLElement | null>> = unitsByRun.map((units) =>
    units.map((unit) => {
      if (unit.kind === 'br') return null;
      const row = document.createElement('div');
      row.className = 'xs1-mrow';
      row.innerHTML = sheetUnitHtml(unit);
      root.appendChild(row);
      return row.firstElementChild as HTMLElement;
    }),
  );
  void root.offsetHeight; // lay the words out now, so the faces they need start loading
  const fontsOk = await settleFonts(sheetPrintedText(item), fontWaitMs);
  const widths = cells.map((row) => row.map((el) => (el ? round3(el.getBoundingClientRect().width) : 0)));

  // 2. Columns of the choices, from the one-line width of the widest choice (3.3-5).
  const choiceIndexes = allRuns.map((run, i) => (run.id.startsWith('choice:') ? i : -1)).filter((i) => i >= 0);
  let cols: 1 | 2 | 3 | 5 | undefined;
  if (choiceIndexes.length) {
    const oneLine = (i: number) => {
      const drawn = unitsByRun[i].map((unit, u) => ({ unit, w: widths[i][u] })).filter((d) => d.unit.kind !== 'br');
      return drawn.reduce((sum, d) => sum + d.w, 0) + SHEET_V1.wordGap * Math.max(0, drawn.length - 1);
    };
    cols = sheetChoiceCols(Math.max(...choiceIndexes.map(oneLine)));
  }

  // 3. Lines by the pure rule, then each line drawn as a viewer draws it, for its width and height (3.3-6).
  const runs = sheetRunsForVersion(item, cols ?? 1, version);
  root.textContent = '';
  const drawn = runs.map((run, i) => {
    const units: SheetUnit[] = unitsByRun[i];
    const starts = breakSheetLines(units, widths[i], run.width);
    const box = document.createElement('div');
    box.className = 'xs1-run';
    box.style.width = `${run.width}px`;
    const stored: SheetLine[] = starts.map((start) => [start, 0, 0]);
    const lines = starts.map((_, k) => {
      const onLine = sheetLineUnits(units, stored, k);
      const line = document.createElement('div');
      line.className = isDisplayLine(onLine) ? 'xs1-ln is-display' : 'xs1-ln';
      const inner = document.createElement('span');
      inner.className = 'xs1-li';
      inner.innerHTML = sheetLineHtml(onLine);
      line.appendChild(inner);
      box.appendChild(line);
      return { line, inner };
    });
    root.appendChild(box);
    return { run, starts, lines };
  });
  const measuredRuns = drawn.map(({ run, starts, lines }) =>
    lines.map(({ line, inner }, k) =>
      // A hair under the measured height first, so a height of 60.0000001 stays 60 (lab, E3).
      toSheetLine(starts[k], inner.getBoundingClientRect().width, line.getBoundingClientRect().height - 0.01, run.width),
    ),
  );
  return { runs: measuredRuns, cols, fontsOk };
}

/** The figure's box from the scene the gate gives (section 2), or none when the figure does not pass. */
function figureBox(item: SheetItem): { w: number; h: number } | undefined {
  if (!item.figure) return undefined;
  try {
    const gated = gateFigure(item.figure);
    if (!gated.ok) return undefined;
    return sheetFigureBox(gated.scene.width, gated.scene.height) ?? undefined;
  } catch {
    return undefined;
  }
}

async function measureNow(item: SheetItem, fontWaitMs: number): Promise<Measured> {
  if (typeof document === 'undefined' || !document.body) throw new Error('measureSheet needs a browser');
  const { host, root } = measuringBox();
  try {
    const version = sheetVersionForItem(item);
    const { runs, cols, fontsOk } = await measureRuns(item, root, fontWaitMs, version);
    const fig = figureBox(item);
    const illus = !fig && item.illustration ? (sheetIllustrationBox(item.illustration) ?? undefined) : undefined;
    const rest: Omit<SheetLayout, 'h'> = {
      runs,
      ...(fig ? { fig } : {}),
      ...(illus ? { illus } : {}),
      ...(cols ? { cols } : {}),
    };
    return { layout: { h: sheetHeightForVersion(item, rest, version), ...rest }, fontsOk };
  } finally {
    host.remove();
  }
}

export function measureSheet(item: SheetItem, opts?: { fontWaitMs?: number }): Promise<{ layout: SheetLayout; fontsOk: boolean }> {
  const key = sheetItemHash(item);
  const known = results.get(key);
  if (known) return known;
  const wait = typeof opts?.fontWaitMs === 'number' && Number.isFinite(opts.fontWaitMs) ? opts.fontWaitMs : FONT_WAIT_MS;
  const pending = measureNow(item, wait).then(
    (measured) => {
      // Lines measured without the font are still the same for everyone, but a later call may do better.
      if (!measured.fontsOk) results.delete(key);
      return measured;
    },
    (error: unknown) => {
      results.delete(key);
      throw error;
    },
  );
  results.set(key, pending);
  return pending;
}
