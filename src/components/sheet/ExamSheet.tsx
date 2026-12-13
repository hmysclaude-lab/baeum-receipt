import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type NamedExoticComponent, type ReactNode } from 'react';
import { gateFigure } from '../../lib/figure/gate.ts';
import { BaeumFigureView } from '../figure/BaeumFigureView.tsx';
import { IllustrationImage } from '../figure/IllustrationImage.tsx';
import { SHEET_LOGICAL_W, SHEET_VERSIONS, type SheetItem, type SheetLayout, type SheetNote } from '../../lib/sheet/types.ts';
import { SHEET_V1, sheetUnits } from '../../lib/sheet/v1.ts';
import { sheetPartsForVersion, sheetRunsForVersion, type SheetPartAny } from '../../lib/sheet/v2.ts';
import { SHEET_FONT, isDisplayLine, runLines, sheetLineHtml, sheetLineUnits, sheetPrintedText } from './sheetMarkup.ts';
import '../../styles/sheet-font-v1.css';
import '../../styles/exam-sheet-v1.css';
import '../../styles/exam-sheet-v2.css';

/**
 * The item of a sheet drawn from its stored lines, 1000 px wide (the pad scales it): every line a fixed block,
 * every height from the stored numbers (contract 3.3-7). Nothing is measured to place anything; the only
 * measurement is the check of each line's width, which fits a line that came out more than 2 px off its stored
 * width with `scaleX` (a viewer without the font, or a KaTeX change since the note was written).
 *
 * The one accessible copy of the item (5.9): a section named 「문제지: <heading>」, the stem as a paragraph, the
 * box as a group, the choices as a list, the figure's own alt text. Layout version 1 only: a note of another
 * version renders nothing (the screen asks for a refresh instead).
 */

const V = SHEET_V1;
const CONDITION_MARKS = ['(가)', '(나)', '(다)', '(라)', '(마)', '(바)'] as const;
const STATEMENT_MARKS = ['ㄱ.', 'ㄴ.', 'ㄷ.', 'ㄹ.', 'ㅁ.', 'ㅂ.'] as const;
const CHOICE_MARKS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'] as const;
/** How long the words stay hidden while the sheet's font loads (3.4). */
const FONT_WAIT_MS = 3000;

interface DrawnLine {
  height: number;
  width: number;
  display: boolean;
  html: string;
}
interface DrawnRun {
  id: string;
  width: number;
  lines: DrawnLine[];
  /** Σ of the stored line heights. */
  height: number;
}
interface SheetModel {
  version: number;
  item: SheetItem;
  layout: SheetLayout;
  parts: SheetPartAny[];
  runs: Map<string, DrawnRun>;
  cols: 1 | 2 | 3 | 5;
  /** The figure passes the gate today and is drawn in its stored box. */
  figureOk: boolean;
  /** Every printed word, for loading the faces that cover them. */
  text: string;
}

function sheetModel(sheet: SheetNote | null | undefined): SheetModel | null {
  if (!sheet || !SHEET_VERSIONS.includes(sheet.v) || !sheet.item || !sheet.layout) return null;
  const { v, item, layout } = sheet;
  const cols = layout.cols ?? 1;
  const runs = new Map<string, DrawnRun>();
  sheetRunsForVersion(item, cols, v).forEach((run, index) => {
    const units = sheetUnits(run.text);
    const stored = runLines(layout, index);
    const lines = stored.map((line, k) => {
      const drawn = sheetLineUnits(units, stored, k);
      return { height: line[2], width: line[1], display: isDisplayLine(drawn), html: sheetLineHtml(drawn) };
    });
    runs.set(run.id, { id: run.id, width: run.width, lines, height: lines.reduce((sum, line) => sum + line.height, 0) });
  });
  let figureOk = false;
  if (layout.fig && item.figure) {
    try {
      figureOk = gateFigure(item.figure).ok;
    } catch {
      figureOk = false;
    }
  }
  return {
    version: v,
    item,
    layout,
    parts: sheetPartsForVersion(item, layout, v),
    runs,
    cols,
    figureOk,
    text: sheetPrintedText(item),
  };
}

/** The faces for these words are loaded already (or there is no way to know: show the words). */
function fontsSettledNow(text: string): boolean {
  if (typeof document === 'undefined' || !document.fonts) return true;
  try {
    return document.fonts.check(SHEET_FONT, text);
  } catch {
    return true;
  }
}

/**
 * Fits every line whose drawn width (`offsetWidth`, which the pad's scale does not change) is more than 2 off
 * its stored width, and writes the count on the root. Display formulas and lines stored 0 wide are left alone.
 */
function fitLines(root: HTMLElement): number {
  let fitted = 0;
  root.querySelectorAll<HTMLElement>('.xs1-ln[data-sheet-w]').forEach((line) => {
    const inner = line.firstElementChild as HTMLElement | null;
    if (!inner) return;
    inner.style.transform = '';
    line.removeAttribute('data-sheet-fitted');
    if (line.classList.contains('is-display')) return;
    const stored = Number(line.getAttribute('data-sheet-w'));
    const actual = inner.offsetWidth;
    if (!(stored > 0) || !(actual > 0) || Math.abs(actual - stored) <= V.fitTolerance) return;
    inner.style.transform = `scaleX(${stored / actual})`;
    line.setAttribute('data-sheet-fitted', '');
    fitted += 1;
  });
  root.setAttribute('data-sheet-fit-count', String(fitted));
  return fitted;
}

function Run({ run }: { run: DrawnRun | undefined }) {
  if (!run) return null;
  return (
    <span className="xs1-run" style={{ width: run.width }}>
      {run.lines.map((line, k) => (
        <span
          key={k}
          className={line.display ? 'xs1-ln is-display' : 'xs1-ln'}
          data-sheet-line={`${run.id}:${k}`}
          data-sheet-w={line.width}
          style={{ height: line.height }}
        >
          <span className="xs1-li" dangerouslySetInnerHTML={{ __html: line.html }} />
        </span>
      ))}
    </span>
  );
}

function Part({ model, part }: { model: SheetModel; part: SheetPartAny }): ReactNode {
  const { item, layout, runs } = model;
  const style = { height: part.height };
  switch (part.part) {
    case 'head':
      return (
        <div className="xs1-part xs1-head" data-sheet-part="head" style={style}>
          <span className="xs1-head-text">{item.heading}</span>
        </div>
      );
    case 'stem':
      return (
        <p className="xs1-part xs1-stem" data-sheet-part="stem" style={style}>
          <Run run={runs.get('stem')} />
        </p>
      );
    case 'box': {
      const titled = item.box?.kind === 'statements';
      const marks = titled ? STATEMENT_MARKS : CONDITION_MARKS;
      const rows = part.rows ?? [];
      return (
        <div className={titled ? 'xs1-part xs1-box-part is-titled' : 'xs1-part xs1-box-part'} data-sheet-part="box" style={style}>
          <div className="xs1-box" role="group" aria-label={titled ? '보기' : '조건'}>
            {titled && (
              <span className="xs1-box-title" aria-hidden="true">
                &lt;보 기&gt;
              </span>
            )}
            <ol className="xs1-box-rows">
              {rows.map((height, i) => (
                <li key={i} className="xs1-row" style={{ height }}>
                  <span className="xs1-mark xs1-box-mark">{marks[i] ?? `${i + 1}.`}</span>
                  <Run run={runs.get(`box:${i}`)} />
                </li>
              ))}
            </ol>
          </div>
        </div>
      );
    }
    case 'fig': {
      const fig = layout.fig;
      if (!fig) return null;
      return (
        <div className="xs1-part xs1-fig" data-sheet-part="fig" style={style}>
          <div className="xs1-fig-box" style={{ width: fig.w, height: fig.h, marginLeft: (SHEET_LOGICAL_W - fig.w) / 2 }}>
            {model.figureOk && <BaeumFigureView figure={item.figure} presentation={item.figurePresentation} fallbackUrl="" caption="" />}
          </div>
        </div>
      );
    }
    case 'illustration': {
      const illus = layout.illus;
      if (!illus) return null;
      return (
        <div className="xs1-part xs2-illus" data-sheet-part="illustration" style={style}>
          <div className="xs2-illus-box" style={{ width: part.w, height: part.h, marginLeft: part.x }}>
            {item.illustration && <IllustrationImage illustration={item.illustration} />}
          </div>
        </div>
      );
    }
    case 'figtext':
      return (
        <div className="xs1-part xs1-figtext" data-sheet-part="figtext" style={style}>
          <p className="xs1-figtext-box">
            <Run run={runs.get('figtext')} />
          </p>
        </div>
      );
    case 'choices': {
      const choices = item.choices ?? [];
      const cols = model.cols;
      const cellW = V.choices.markW + V.choices.textW[cols];
      const rowTops: number[] = [];
      let top = 0;
      for (const height of part.rows ?? []) {
        rowTops.push(top);
        top += height + V.choices.rowGap;
      }
      return (
        <ol className="xs1-part xs1-choices" data-sheet-part="choices" aria-label="선택지" style={style}>
          {choices.map((choice, i) => {
            const run = runs.get(`choice:${i}`);
            return (
              <li
                key={`${i}:${choice.id}`}
                className="xs1-choice"
                data-sheet-choice={i}
                style={{
                  left: V.sideMargin + (i % cols) * (cellW + V.choices.colGap),
                  top: rowTops[Math.floor(i / cols)] ?? 0,
                  width: cellW,
                  height: run?.height ?? 0,
                }}
              >
                <span className="xs1-mark xs1-choice-mark">{CHOICE_MARKS[i] ?? `(${i + 1})`}</span>
                <Run run={run} />
              </li>
            );
          })}
        </ol>
      );
    }
    case 'work':
      return (
        <div className="xs1-part xs1-work" data-sheet-part="work" aria-hidden="true" style={style}>
          <span className="xs1-work-rule">풀이</span>
        </div>
      );
    default:
      return null;
  }
}

export const ExamSheet: NamedExoticComponent<{ sheet: SheetNote }> = memo(function ExamSheet({ sheet }: { sheet: SheetNote }) {
  const model = useMemo(() => sheetModel(sheet), [sheet]);
  const rootRef = useRef<HTMLElement | null>(null);
  const [fontsReady, setFontsReady] = useState(() => (model ? fontsSettledNow(model.text) : true));

  // The stored lines are placed already; check their widths before the first paint.
  useLayoutEffect(() => {
    if (rootRef.current) fitLines(rootRef.current);
  }, [model]);

  // Show the words once the font has settled (at most 3 s), and check the widths again whenever fonts arrive.
  useEffect(() => {
    if (!model) return undefined;
    let alive = true;
    const refit = () => {
      if (alive && rootRef.current) fitLines(rootRef.current);
    };
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    const settle = () => {
      if (!alive) return;
      refit();
      setFontsReady(true);
    };
    if (!fonts) {
      settle();
      return () => {
        alive = false;
      };
    }
    const timer = setTimeout(settle, FONT_WAIT_MS);
    void (async () => {
      try {
        await fonts.load(SHEET_FONT, model.text);
        await fonts.ready;
      } catch {
        /* the timer shows the words anyway */
      }
    })().then(() => {
      clearTimeout(timer);
      settle();
    });
    fonts.addEventListener?.('loadingdone', refit);
    return () => {
      alive = false;
      clearTimeout(timer);
      fonts.removeEventListener?.('loadingdone', refit);
    };
  }, [model]);

  if (!model) return null;
  const heading = model.item.heading.trim();
  return (
    <section
      ref={rootRef}
      className={model.version === 2 ? 'xs1 xs2' : 'xs1'}
      aria-label={heading ? `문제지: ${heading}` : '문제지'}
      data-sheet-fit-count={0}
      data-sheet-fonts={fontsReady ? 'ok' : 'wait'}
      style={{ height: model.layout.h }}
    >
      {model.parts.map((part) => (
        <Part key={part.part} model={model} part={part} />
      ))}
    </section>
  );
});
