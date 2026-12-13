import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { gateFigure } from '../src/lib/figure/gate.ts';
import { sheetItemFromSnapshot, sheetItemFromVariant, sheetItemHash, sheetItemsFromSnapshot } from '../src/lib/sheet/item.ts';
import {
  SHEET_FULLSCREEN_MAX_CSS_W,
  SHEET_LOGICAL_W,
  SHEET_MAX_CSS_W,
  SHEET_MAX_H,
  SHEET_MIN_WORK,
  SHEET_VERSION,
  SHEET_VERSIONS,
  type SheetItem,
  type SheetLayout,
  type SheetLine,
} from '../src/lib/sheet/types.ts';
import {
  SHEET_V1,
  breakSheetLines,
  layoutFitsItem,
  sanitizeSheetLayout,
  sanitizeSheetNote,
  sheetChoiceCols,
  sheetFigureBox,
  sheetGridTop,
  sheetHeight,
  sheetParts,
  sheetRuns,
  sheetStartPages,
  sheetUnits,
  toSheetLine,
  type SheetUnit,
} from '../src/lib/sheet/v1.ts';
import { pickStudentSafeSnapshot } from '../worker/routes/receipts.ts';

/**
 * The pure sheet modules (src/lib/sheet/{types,v1,item}.ts) and the sheet font stylesheet: layout version 1,
 * frozen once released. A failing test here means either a defect or a change that needs a new layout version.
 */

/* ───────────────────────────────────────────────────────────────────────────── fixtures ── */

const TRIANGLE = {
  schemaVersion: 'ati-figure/1',
  kind: 'geometry',
  caption: '직각삼각형 ABC',
  axes: { xMin: 0, xMax: 10, yMin: 0, yMax: 10, xStep: 0, yStep: 0, xName: 'x', yName: 'y', equal: true, grid: false },
  points: [
    { name: 'A', rule: 'xy', refs: [], values: [0, 0], mark: 'none', label: 'A' },
    { name: 'B', rule: 'xy', refs: [], values: [4, 0], mark: 'none', label: 'B' },
    { name: 'C', rule: 'xy', refs: [], values: [0, 3], mark: 'none', label: 'C' },
  ],
  functions: [],
  items: [
    { type: 'polygon', refs: ['A', 'B', 'C'], values: [], text: '', style: 'solid' },
    { type: 'right-angle', refs: ['B', 'A', 'C'], values: [], text: '', style: 'solid' },
  ],
  checks: [{ type: 'angle', refs: ['B', 'A', 'C'], values: [90] }],
} as const;
const FIGURE = TRIANGLE as unknown as NonNullable<SheetItem['figure']>;

const SECRET = 'SECRET-7f3a';
const FORBIDDEN_KEYS = ['answer', 'hint', 'explanation', 'solutionSteps', 'analysis', 'correct', 'why', 'note'];

/** A snapshot as a careless caller could hand it over: every teacher-only field filled with the secret. */
function dirtySnapshot() {
  return {
    serialNo: 'R-261211-001',
    stage: 'reflect',
    issuedAt: '2026-12-11',
    studentLabel: '7번',
    unitLabel: '중2 일차함수',
    title: '질문 영수증',
    badgeText: 'R',
    badgeColor: '#2674e0',
    totalCount: 1,
    totalLabel: '문항',
    problemText: '그림과 같은 직각삼각형 ABC에서 변 BC의 길이는?\n① 3 ② 4 ③ 5 ④ 6 ⑤ 7',
    problemFigure: TRIANGLE,
    problemFigureText: '직각삼각형 그림',
    answer: SECRET,
    analysis: SECRET,
    explanation: SECRET,
    solutionSteps: [SECRET],
    reconstructedItem: {
      title: '숫자만 바꾼 문제',
      difficultyLabel: '숫자만 바꾸기',
      originalProblem: '처음 문제',
      prompt: '일차함수 $y=2x+1$의 그래프가 $x$축과 만나는 점의 $x$좌표는?',
      responseKind: 'multiple-choice',
      points: 3,
      box: { kind: 'conditions', items: ['$a>0$이다.', '  ', '$b$는 정수이다.'] },
      figureText: '좌표평면 위의 직선',
      choices: [1, 2, 3, 4, 5].map((n) => ({ id: `c${n}`, text: `$-\\frac{${n}}{2}$`, correct: n === 1, why: SECRET, note: SECRET })),
      answer: { choiceId: 'c1', canonical: SECRET },
      hint: SECRET,
      explanation: SECRET,
      solutionSteps: [SECRET],
      analysis: { strategy: SECRET, commonMistake: SECRET },
    },
  };
}

const STEM_ONLY: SheetItem = { heading: '핵심 문제', stem: '다음을 계산하시오.' };
const FIVE = ['8', '10', '12', '14', '16'].map((text, i) => ({ id: String(i + 1), text }));
const FULL: SheetItem = {
  heading: '숫자만 바꾸기 · 재구성 문항',
  number: '2',
  stem: '그림과 같이 일차함수 $y=-\\frac{3}{2}x+6$의 그래프가 $x$축, $y$축과 만나는 점을 각각 A, B라 할 때, 삼각형 OAB의 넓이는?',
  points: 3,
  box: { kind: 'conditions', items: ['점 A는 $x$축 위의 점이다.', '점 B는 $y$축 위의 점이다.'] },
  figure: FIGURE,
  choices: FIVE,
};

const line = (start: number, height = 60, width = 100): SheetLine => [start, width, height];

/** A layout with the given line heights per run (one line of 60 where nothing is given) and its own `h`. */
function layoutOf(item: SheetItem, opts: { cols?: 1 | 2 | 3 | 5; fig?: { w: number; h: number }; heights?: Record<string, number[]> } = {}): SheetLayout {
  const runs = sheetRuns(item, opts.cols ?? 1).map((run) => (opts.heights?.[run.id] ?? [60]).map((h, i) => line(i, h)));
  const rest = { runs, ...(opts.fig ? { fig: opts.fig } : {}), ...(opts.cols ? { cols: opts.cols } : {}) };
  return { h: sheetHeight(item, rest), ...rest };
}

const HEAD = 40 + 44 + 3 + 26;
const WORK = 18 + 40;
const word = (text: string): SheetUnit => ({ kind: 'unit', parts: [{ text }] });
const kinds = (units: SheetUnit[]) => units.map((u) => (u.kind === 'unit' ? u.parts.map((p) => ('math' in p ? `$${p.math}$` : p.text)).join('') : u.kind === 'display' ? `$$${u.tex}$$` : '/'));

/* ──────────────────────────────────────────────────────────────────────────── constants ── */

describe('sheet constants (contract section 2)', () => {
  it('types.ts holds the public numbers', () => {
    expect([SHEET_VERSION, [...SHEET_VERSIONS], SHEET_LOGICAL_W, SHEET_MAX_H, SHEET_MIN_WORK, SHEET_MAX_CSS_W, SHEET_FULLSCREEN_MAX_CSS_W]).toEqual([
      1,
      [1, 2],
      1000,
      4200,
      900,
      560,
      1000,
    ]);
  });

  it('SHEET_V1 is every number of layout version 1, and nothing else', () => {
    expect(SHEET_V1).toEqual({
      version: 1,
      pageW: 1000,
      pageH: 600,
      maxPages: 20,
      maxH: 4200,
      minWork: 900,
      textSize: 36,
      mathScale: 1.1,
      lineMin: 60,
      lineMax: 600,
      wordGap: 11,
      breakTolerance: 0.5,
      fitTolerance: 2,
      topPad: 40,
      sideMargin: 44,
      contentW: 912,
      head: { textSize: 26, h: 44, rule: 3, gap: 26 },
      stem: { textW: 912, gap: 20 },
      box: { sideMargin: 4, border: 2, sidePad: 30, topPad: 20, topPadTitled: 30, titleRoom: 34, bottomPad: 18, gap: 24, markW: 78, textW: 762 },
      figure: { maxScale: 1.6, maxW: 880, maxH: 960, gap: 24 },
      figureText: { border: 2, padY: 16, padX: 24, textW: 860, gap: 24 },
      choices: { markW: 50, colGap: 16, rowGap: 4, gap: 8, textW: { 5: 119.6, 3: 243.3, 2: 398, 1: 862 }, fitW: { 5: 119, 3: 243, 2: 398 } },
      work: { above: 18, h: 40 },
      grid: { ruledStep: 60, minorSteps: [30, 60, 120], minorMinPx: 16, majorEvery: 4 },
      limits: { linesPerRun: 120, boxItems: 12, choices: 12, runs: 26, lineW: 1000, headingChars: 200, numberChars: 12, textChars: 20000, choiceIdChars: 64, figureJsonChars: 200000 },
    });
  });

  it('the widths of the text runs follow from the margins, borders and paddings', () => {
    const V = SHEET_V1;
    expect(V.contentW).toBe(V.pageW - 2 * V.sideMargin);
    expect(V.stem.textW).toBe(V.contentW);
    expect(V.box.textW).toBe(V.contentW - 2 * (V.box.sideMargin + V.box.border + V.box.sidePad) - V.box.markW);
    expect(V.figureText.textW).toBe(V.contentW - 2 * (V.figureText.border + V.figureText.padX));
    for (const cols of [5, 3, 2, 1] as const) {
      const exact = (V.contentW - V.choices.colGap * (cols - 1)) / cols - V.choices.markW;
      expect(Math.abs(V.choices.textW[cols] - exact)).toBeLessThan(0.05);
      // The grid never grows wider than the content: cells of mark + text, gaps between them.
      expect((V.choices.markW + V.choices.textW[cols]) * cols + V.choices.colGap * (cols - 1)).toBeLessThanOrEqual(V.contentW + 1e-9);
    }
    expect(V.limits.runs).toBe(1 + V.limits.boxItems + 1 + V.limits.choices);
    expect(V.figure.maxW).toBeLessThanOrEqual(V.contentW);
  });

  it('is frozen all the way down', () => {
    const frozen = (value: unknown): boolean => typeof value !== 'object' || value === null || (Object.isFrozen(value) && Object.values(value).every(frozen));
    expect(frozen(SHEET_V1)).toBe(true);
    expect(() => {
      (SHEET_V1 as { wordGap: number }).wordGap = 12;
    }).toThrow(TypeError);
    expect(SHEET_V1.wordGap).toBe(11);
  });
});

/* ──────────────────────────────────────────────────────────────────────────── tokenizer ── */

describe('sheetUnits (contract 3.3-2)', () => {
  it('cuts Korean prose at white space and keeps the words whole', () => {
    expect(kinds(sheetUnits('삼각형 ABC에서 변의 길이를 구하시오.'))).toEqual(['삼각형', 'ABC에서', '변의', '길이를', '구하시오.']);
    expect(sheetUnits('한글')).toEqual([{ kind: 'unit', parts: [{ text: '한글' }] }]);
  });

  it('keeps "$x$축," as one unit: a formula and the particle written against it never part', () => {
    const units = sheetUnits('그래프가 $x$축, $y$축과 만난다');
    expect(units[1]).toEqual({ kind: 'unit', parts: [{ math: 'x' }, { text: '축,' }] });
    expect(units[2]).toEqual({ kind: 'unit', parts: [{ math: 'y' }, { text: '축과' }] });
    expect(units).toHaveLength(4);
  });

  it('glues text, formula and text with no white space between them into one unit', () => {
    expect(sheetUnits('점$A$와')).toEqual([{ kind: 'unit', parts: [{ text: '점' }, { math: 'A' }, { text: '와' }] }]);
    expect(sheetUnits('$a$$b$')).toEqual([{ kind: 'unit', parts: [{ math: 'a' }, { math: 'b' }] }]);
  });

  it('never cuts inside a formula, whatever spaces it holds', () => {
    expect(sheetUnits('식 $a + b = c$ 에서')).toEqual([
      { kind: 'unit', parts: [{ text: '식' }] },
      { kind: 'unit', parts: [{ math: 'a + b = c' }] },
      { kind: 'unit', parts: [{ text: '에서' }] },
    ]);
  });

  it('treats consecutive spaces, tabs and wide spaces as one gap and draws none of them', () => {
    const nbsp = String.fromCharCode(0xa0);
    const wide = String.fromCharCode(0x3000);
    expect(kinds(sheetUnits(`가   나\t\t다${nbsp}라${wide}마 `))).toEqual(['가', '나', '다', '라', '마']);
    for (const unit of sheetUnits(`가  ${nbsp} 나`)) {
      if (unit.kind === 'unit') for (const part of unit.parts) expect('text' in part ? /\s/.test(part.text) : false).toBe(false);
    }
  });

  it('turns a line break into one forced break', () => {
    expect(kinds(sheetUnits('첫째 줄\n둘째 줄'))).toEqual(['첫째', '줄', '/', '둘째', '줄']);
    expect(kinds(sheetUnits('가\r\n나'))).toEqual(['가', '/', '나']);
    expect(kinds(sheetUnits('가 \n 나'))).toEqual(['가', '/', '나']);
    // Only \n breaks a line (as on every other screen); a lone carriage return is white space.
    expect(kinds(sheetUnits('가\r나'))).toEqual(['가', '나']);
  });

  it('keeps no blank lines and never starts or ends a run with a break', () => {
    expect(kinds(sheetUnits('가\n\n\n나'))).toEqual(['가', '/', '나']);
    expect(kinds(sheetUnits('\n\n가\n나\n\n'))).toEqual(['가', '/', '나']);
    expect(kinds(sheetUnits(' \n '))).toEqual([]);
  });

  it('puts $$…$$ on a line of its own, also when it spans lines', () => {
    expect(sheetUnits('앞 $$\\frac{1}{2}$$ 뒤')).toEqual([
      { kind: 'unit', parts: [{ text: '앞' }] },
      { kind: 'display', tex: '\\frac{1}{2}' },
      { kind: 'unit', parts: [{ text: '뒤' }] },
    ]);
    expect(sheetUnits('앞$$x$$뒤').map((u) => u.kind)).toEqual(['unit', 'display', 'unit']);
    expect(sheetUnits('$$ a \n = b $$')).toEqual([{ kind: 'display', tex: 'a \n = b' }]);
  });

  it('reads \\$ as a dollar sign, not as the start of a formula', () => {
    expect(sheetUnits('값은 \\$5 이고 \\$x\\$ 는 글자')).toEqual([
      { kind: 'unit', parts: [{ text: '값은' }] },
      { kind: 'unit', parts: [{ text: '$5' }] },
      { kind: 'unit', parts: [{ text: '이고' }] },
      { kind: 'unit', parts: [{ text: '$x$' }] },
      { kind: 'unit', parts: [{ text: '는' }] },
      { kind: 'unit', parts: [{ text: '글자' }] },
    ]);
  });

  it('leaves a $ that opens no formula as text: no partner, a price, a line break inside', () => {
    expect(kinds(sheetUnits('가격은 $5 입니다'))).toEqual(['가격은', '$5', '입니다']);
    expect(kinds(sheetUnits('공책은 $3000원이고 $연필은 싸다'))).toEqual(['공책은', '$3000원이고', '$연필은', '싸다']);
    expect(kinds(sheetUnits('$a\nb$'))).toEqual(['$a', '/', 'b$']);
    expect(kinds(sheetUnits('$$'))).toEqual(['$$']);
  });

  it('gives nothing for an empty text and survives a value that is not text', () => {
    expect(sheetUnits('')).toEqual([]);
    expect(sheetUnits('   \t ')).toEqual([]);
    expect(sheetUnits(undefined as unknown as string)).toEqual([]);
    expect(sheetUnits(42 as unknown as string)).toEqual([]);
  });

  it('has a unit for every word of a long stem, in order, and is repeatable', () => {
    const stem = FULL.stem;
    const units = sheetUnits(stem);
    expect(kinds(units)).toEqual([
      '그림과', '같이', '일차함수', '$y=-\\frac{3}{2}x+6$의', '그래프가', '$x$축,', '$y$축과', '만나는', '점을', '각각', 'A,', 'B라', '할', '때,', '삼각형', 'OAB의', '넓이는?',
    ]);
    expect(sheetUnits(stem)).toEqual(units);
    expect(kinds(units).join(' ')).toBe(stem);
  });
});

describe('tokenizer and line breaker on any text', () => {
  const ALPHABET = ['가', '나다', 'x', '12', ' ', '  ', '\n', '\t', '$', '$$', '\\$', '\\', '=', '+', ',', '3000원', '\\frac{1}{2}', '①', String.fromCharCode(0xa0)];

  it('keep their promises: no stray break, no empty unit, no white space drawn, lines that honour forced breaks', () => {
    let seed = 1211;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let round = 0; round < 4000; round += 1) {
      const text = Array.from({ length: 1 + random(30) }, () => ALPHABET[random(ALPHABET.length)]).join('');
      const units = sheetUnits(text);
      const where = JSON.stringify(text);
      if (units.length) {
        expect(units[0].kind, where).not.toBe('br');
        expect(units[units.length - 1].kind, where).not.toBe('br');
      } else {
        expect(text.replace(/\s/g, ''), where).toBe('');
      }
      units.forEach((unit, i) => {
        if (unit.kind === 'br') expect(units[i - 1]?.kind, where).not.toBe('br');
        if (unit.kind !== 'unit') return;
        expect(unit.parts.length, where).toBeGreaterThan(0);
        for (const part of unit.parts) {
          if ('text' in part) expect(part.text.length > 0 && !/\s/.test(part.text), where).toBe(true);
          else expect(typeof part.math, where).toBe('string');
        }
      });
      expect(JSON.parse(JSON.stringify(units)), where).toEqual(units);

      const widths = units.map(() => 40 + random(400));
      const starts = breakSheetLines(units, widths, 912);
      const startSet = new Set(starts);
      if (units.length) expect(starts[0], where).toBe(0);
      starts.forEach((start, k) => {
        expect(units[start].kind, where).not.toBe('br');
        if (k) expect(start, where).toBeGreaterThan(starts[k - 1]);
      });
      units.forEach((unit, i) => {
        if (unit.kind === 'display') expect(startSet.has(i), where).toBe(true);
        const before = units[i - 1]?.kind;
        if (unit.kind !== 'br' && (before === 'br' || before === 'display')) expect(startSet.has(i), where).toBe(true);
      });
    }
  });
});

/* ───────────────────────────────────────────────────────────────────────────────── runs ── */

describe('sheetRuns (contract 2 and 6.2)', () => {
  it('gives a stem-only item one run of the content width', () => {
    expect(sheetRuns(STEM_ONLY, 1)).toEqual([{ id: 'stem', text: '다음을 계산하시오.', width: 912 }]);
  });

  it('makes the number the first word of the stem and [n점] the last', () => {
    const [stem] = sheetRuns({ ...STEM_ONLY, number: '17', points: 4 }, 1);
    expect(stem.text).toBe('17. 다음을 계산하시오. [4점]');
    const words = kinds(sheetUnits(stem.text));
    expect([words[0], words[words.length - 1]]).toEqual(['17.', '[4점]']);
  });

  it('prints no 배점 for an item without one, and none for a value that is not 2, 3 or 4', () => {
    expect(sheetRuns({ ...STEM_ONLY, number: '1' }, 1)[0].text).toBe('1. 다음을 계산하시오.');
    expect(sheetRuns({ ...STEM_ONLY, points: 5 as unknown as 4 }, 1)[0].text).toBe('다음을 계산하시오.');
    expect(sheetRuns({ ...STEM_ONLY, points: undefined }, 1)[0].text).toBe('다음을 계산하시오.');
  });

  it('lists stem, box entries, figure words and choices in printing order with their line widths', () => {
    const item: SheetItem = { ...FULL, figure: undefined, figureText: '좌표평면 위의 직선' };
    expect(sheetRuns(item, 5).map((run) => [run.id, run.width])).toEqual([
      ['stem', 912],
      ['box:0', 762],
      ['box:1', 762],
      ['figtext', 860],
      ['choice:0', 119.6],
      ['choice:1', 119.6],
      ['choice:2', 119.6],
      ['choice:3', 119.6],
      ['choice:4', 119.6],
    ]);
    expect(sheetRuns(item, 5)[1].text).toBe('점 A는 $x$축 위의 점이다.');
    expect(sheetRuns(item, 5)[5].text).toBe('10');
  });

  it('sets the line width of the choices by the column count: 119.6 / 243.3 / 398 / 862', () => {
    const widthAt = (cols: 1 | 2 | 3 | 5) => sheetRuns(FULL, cols).find((run) => run.id === 'choice:0')?.width;
    expect([widthAt(5), widthAt(3), widthAt(2), widthAt(1)]).toEqual([119.6, 243.3, 398, 862]);
    expect(sheetRuns(FULL, 4 as unknown as 5).find((run) => run.id === 'choice:0')?.width).toBe(862);
  });

  it('prints figure words only when there is no figure', () => {
    expect(sheetRuns({ ...FULL, figureText: '말로 쓴 그림' }, 5).some((run) => run.id === 'figtext')).toBe(false);
    expect(sheetRuns({ ...STEM_ONLY, figureText: '말로 쓴 그림' }, 1).map((run) => run.id)).toEqual(['stem', 'figtext']);
    expect(sheetRuns({ ...STEM_ONLY, figureText: '   ' }, 1).map((run) => run.id)).toEqual(['stem']);
  });
});

/* ──────────────────────────────────────────────────────────────────────────────── lines ── */

describe('breakSheetLines (contract 3.3-4)', () => {
  const words = (n: number) => Array.from({ length: n }, (_, i) => word(`w${i}`));

  it('keeps units on the line while x + 11 + width fits, and returns the first unit of each line', () => {
    expect(breakSheetLines(words(4), [300, 300, 300, 300], 922)).toEqual([0, 3]);
    expect(breakSheetLines(words(4), [300, 300, 300, 300], 921)).toEqual([0, 2]);
    expect(breakSheetLines(words(3), [100, 100, 100], 912)).toEqual([0]);
  });

  it('lets a unit stay that fits exactly, and one that is over by no more than 0.5', () => {
    expect(breakSheetLines(words(2), [450, 451], 912)).toEqual([0]);
    expect(breakSheetLines(words(2), [450, 451.5], 912)).toEqual([0]);
    expect(breakSheetLines(words(2), [450, 451.51], 912)).toEqual([0, 1]);
    expect(breakSheetLines(words(2), [450, 452], 912)).toEqual([0, 1]);
  });

  it('counts the 11-unit gap between every two units of a line', () => {
    // 10 units of 82.2: 10 × 82.2 + 9 × 11 = 921 fits 921; an eleventh never does.
    expect(breakSheetLines(words(11), Array(11).fill(82.2), 921)).toEqual([0, 10]);
    expect(breakSheetLines(words(10), Array(10).fill(82.2), 920.4)).toEqual([0, 9]);
  });

  it('starts a new line after a forced break', () => {
    const units = sheetUnits('가 나\n다 라');
    expect(breakSheetLines(units, units.map(() => 50), 912)).toEqual([0, 3]);
  });

  it('gives a display formula a line of its own', () => {
    const units = sheetUnits('앞 말 $$x^2$$ 뒤 말');
    expect(breakSheetLines(units, units.map(() => 50), 912)).toEqual([0, 2, 3]);
    const only = sheetUnits('$$x$$');
    expect(breakSheetLines(only, [400], 912)).toEqual([0]);
  });

  it('lets a unit wider than the line stand alone', () => {
    expect(breakSheetLines(words(3), [100, 2000, 100], 912)).toEqual([0, 1, 2]);
    expect(breakSheetLines(words(1), [5000], 912)).toEqual([0]);
  });

  it('returns no line for no units, and counts a missing or broken width as nothing', () => {
    expect(breakSheetLines([], [], 912)).toEqual([]);
    expect(breakSheetLines(words(3), [880, Number.NaN], 912)).toEqual([0]);
    expect(breakSheetLines(words(3), [900, Number.NaN], 912)).toEqual([0, 2]);
    expect(breakSheetLines(words(2), [-50, 912], 912)).toEqual([0, 1]);
  });

  it('is greedy on any paragraph: every line is full, and no line could have taken the next unit', () => {
    let seed = 20261211;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (const maxWidth of [912, 762, 398, 243.3, 119.6]) {
      const units = words(160);
      const widths = units.map(() => Math.round((20 + random() * 260) * 1000) / 1000);
      const starts = breakSheetLines(units, widths, maxWidth);
      expect(starts[0]).toBe(0);
      const lineWidth = (from: number, to: number) => widths.slice(from, to).reduce((sum, w) => sum + w, 0) + 11 * (to - from - 1);
      starts.forEach((start, k) => {
        const end = k + 1 < starts.length ? starts[k + 1] : units.length;
        expect(end).toBeGreaterThan(start);
        if (end - start > 1) expect(lineWidth(start, end)).toBeLessThanOrEqual(maxWidth + 0.5 + 1e-9);
        if (end < units.length) expect(lineWidth(start, end + 1)).toBeGreaterThan(maxWidth + 0.5 - 1e-9);
      });
    }
  });
});

describe('what the proposer stores (contract 3.3-5, 3.3-6, figure box of section 2)', () => {
  it('stores a line with its width rounded, never more than the run, and its height between 60 and 600', () => {
    expect(toSheetLine(0, 411.4, 60, 912)).toEqual([0, 411, 60]);
    expect(toSheetLine(7, 411.5, 60.01, 912)).toEqual([7, 412, 61]);
    expect(toSheetLine(0, 912.4, 47.2, 912)).toEqual([0, 912, 60]);
    expect(toSheetLine(0, 2000, 900, 912)).toEqual([0, 912, 600]);
    expect(toSheetLine(0, 119.58, 82.3, 119.6)).toEqual([0, 119, 83]);
    expect(toSheetLine(3, Number.NaN, Number.NaN, 862)).toEqual([3, 0, 60]);
  });

  it('chooses the columns of the choices from the widest one-line choice: 119 / 243 / 398', () => {
    expect([0, 119, 119.01, 243, 243.5, 398, 398.01, 5000].map(sheetChoiceCols)).toEqual([5, 5, 3, 3, 2, 2, 1, 1]);
    expect(sheetChoiceCols(Number.NaN)).toBe(1);
  });

  it('scales a figure by min(1.6, 880 / w, 960 / h) and rounds its box', () => {
    expect(sheetFigureBox(360, 320)).toEqual({ w: 576, h: 512 });
    expect(sheetFigureBox(451, 223)).toEqual({ w: 722, h: 357 });
    expect(sheetFigureBox(1000, 200)).toEqual({ w: 880, h: 176 });
    expect(sheetFigureBox(300, 1200)).toEqual({ w: 240, h: 960 });
    expect(sheetFigureBox(0, 100)).toBeNull();
    expect(sheetFigureBox(100, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

/* ─────────────────────────────────────────────────────────────────────────────── height ── */

describe('sheetHeight (the formula of contract section 2)', () => {
  it('is 40 + (44 + 3 + 26) + Σ stem + 20 + 18 + 40 for a stem-only item', () => {
    expect(sheetHeight(STEM_ONLY, { runs: [[line(0)]] })).toBe(251);
    expect(sheetHeight(STEM_ONLY, { runs: [[line(0), line(3), line(7)]] })).toBe(HEAD + 180 + 20 + WORK);
  });

  it('adds exactly the stored height of every stem line', () => {
    const base = sheetHeight(STEM_ONLY, { runs: [[line(0)]] });
    expect(sheetHeight(STEM_ONLY, { runs: [[line(0), line(1, 75)]] }) - base).toBe(75);
    expect(sheetHeight(STEM_ONLY, { runs: [[line(0, 143)]] }) - base).toBe(83);
  });

  it('adds 2 + 20 + Σ + 18 + 2 + 24 for a box of conditions', () => {
    const item: SheetItem = { ...STEM_ONLY, box: { kind: 'conditions', items: ['가', '나'] } };
    const h = sheetHeight(item, { runs: [[line(0)], [line(0)], [line(0), line(1, 70)]] });
    expect(h).toBe(251 + 2 + 20 + (60 + 130) + 18 + 2 + 24);
  });

  it('adds 34 + 2 + 30 + Σ + 18 + 2 + 24 for a <보기>', () => {
    const item: SheetItem = { ...STEM_ONLY, box: { kind: 'statements', items: ['ㄱ', 'ㄴ', 'ㄷ'] } };
    const layout = { runs: [[line(0)], [line(0)], [line(0, 90)], [line(0)]] };
    expect(sheetHeight(item, layout)).toBe(251 + 34 + 2 + 30 + 210 + 18 + 2 + 24);
    expect(sheetParts(item, layout).find((p) => p.part === 'box')).toEqual({ part: 'box', top: 193, height: 320, rows: [60, 90, 60] });
  });

  it('adds the stored figure height and 24', () => {
    const item: SheetItem = { ...STEM_ONLY, figure: FIGURE };
    expect(sheetHeight(item, { runs: [[line(0)]], fig: { w: 576, h: 512 } })).toBe(251 + 512 + 24);
    // A figure the proposer could not draw has no box: nothing is added, and its words are not printed either.
    expect(sheetHeight({ ...item, figureText: '그림 설명' }, { runs: [[line(0)]] })).toBe(251);
  });

  it('adds 2 + 16 + Σ + 16 + 2 + 24 for figure words', () => {
    const item: SheetItem = { ...STEM_ONLY, figureText: '밑면이 정사각형인 사각뿔' };
    const layout = { runs: [[line(0)], [line(0), line(2)]] };
    expect(sheetHeight(item, layout)).toBe(251 + 2 + 16 + 120 + 16 + 2 + 24);
    expect(sheetParts(item, layout).map((p) => p.part)).toEqual(['head', 'stem', 'figtext', 'work']);
  });

  it('adds the one row of five columns: its tallest cell and 8', () => {
    const item: SheetItem = { ...STEM_ONLY, choices: FIVE };
    const runs = [[line(0)], [line(0)], [line(0)], [line(0, 96)], [line(0)], [line(0)]];
    expect(sheetHeight(item, { runs, cols: 5 })).toBe(251 + 96 + 8);
  });

  it('adds two rows of three columns: the tallest cell of each, 4 between, 8 after', () => {
    const item: SheetItem = { ...STEM_ONLY, choices: FIVE };
    const runs = [[line(0)], [line(0)], [line(0, 80)], [line(0)], [line(0)], [line(0, 70)]];
    expect(sheetHeight(item, { runs, cols: 3 })).toBe(251 + 80 + 4 + 70 + 8);
  });

  it('adds three rows of two columns', () => {
    const item: SheetItem = { ...STEM_ONLY, choices: FIVE };
    const runs = [[line(0)], [line(0)], [line(0, 80)], [line(0)], [line(0)], [line(0, 70)]];
    expect(sheetHeight(item, { runs, cols: 2 })).toBe(251 + 80 + 4 + 60 + 4 + 70 + 8);
  });

  it('adds one row per choice in a single column, where a choice may wrap', () => {
    const item: SheetItem = { ...STEM_ONLY, choices: FIVE };
    const runs = [[line(0)], [line(0)], [line(0), line(4)], [line(0)], [line(0)], [line(0, 70)]];
    expect(sheetHeight(item, { runs, cols: 1 })).toBe(251 + (60 + 120 + 60 + 60 + 70) + 4 * 4 + 8);
  });

  it('sums an item with number, 배점, box, figure and five choices, block by block', () => {
    const layout = layoutOf(FULL, { cols: 5, fig: { w: 576, h: 512 }, heights: { stem: [60, 75], 'box:1': [60, 60] } });
    expect(layout.h).toBe(1176);
    const parts = sheetParts(FULL, layout);
    expect(parts.map((p) => [p.part, p.top, p.height])).toEqual([
      ['head', 0, 113],
      ['stem', 113, 155],
      ['box', 268, 246],
      ['fig', 514, 536],
      ['choices', 1050, 68],
      ['work', 1118, 58],
    ]);
    expect(parts.find((p) => p.part === 'box')?.rows).toEqual([60, 120]);
    expect(parts.find((p) => p.part === 'choices')?.rows).toEqual([60]);
    expect(sheetStartPages(layout.h)).toBe(4);
  });

  it('is an integer that depends on the stored heights only, not on widths or line starts', () => {
    const a = sheetHeight(FULL, layoutOf(FULL, { cols: 3, heights: { stem: [61, 97, 60] } }));
    const runs = sheetRuns(FULL, 3).map((run) => (run.id === 'stem' ? [[0, 5, 61], [9, 900, 97], [12, 1, 60]] : [[0, 999, 60]]) as SheetLine[]);
    expect(Number.isInteger(a)).toBe(true);
    expect(sheetHeight(FULL, { runs, cols: 3 })).toBe(a);
  });

  it('does not throw on a layout that is not one', () => {
    expect(sheetHeight(STEM_ONLY, {} as unknown as SheetLayout)).toBe(HEAD + 20 + WORK);
    expect(sheetHeight(FULL, { runs: [null, 'x'] } as unknown as SheetLayout)).toBeGreaterThan(0);
  });
});

describe('sheetStartPages and sheetGridTop (contract section 2)', () => {
  it('gives the contract its examples: 752 → 3 pages, 1455 → 4, never above 20', () => {
    expect([752, 1455, 251, 300, 301, 4200].map(sheetStartPages)).toEqual([3, 4, 2, 2, 3, 9]);
    expect(sheetStartPages(100_000)).toBe(20);
    expect(sheetStartPages(Number.NaN)).toBeGreaterThanOrEqual(1);
  });

  it('leaves between 900 and 1499 of working room under every item that can have a sheet', () => {
    for (let h = 1; h <= SHEET_MAX_H; h += 1) {
      const room = sheetStartPages(h) * 600 - h;
      if (room < 900 || room > 1499) throw new Error(`h=${h} leaves ${room}`);
    }
  });

  it('starts the grid at the first multiple of 60 at or after the item', () => {
    expect([752, 600, 601, 780, 0].map(sheetGridTop)).toEqual([780, 600, 660, 780, 0]);
    for (let h = 1; h <= SHEET_MAX_H; h += 7) {
      const top = sheetGridTop(h);
      expect(top % 60).toBe(0);
      expect(top).toBeGreaterThanOrEqual(h);
      expect(top - h).toBeLessThan(60);
    }
  });
});

/* ─────────────────────────────────────────────────────────────────────────── sanitizers ── */

describe('sanitizeSheetLayout', () => {
  const valid = (): SheetLayout => ({ h: 1176, runs: [[[0, 880, 60], [9, 412, 75]], [[0, 300, 60]], []], fig: { w: 576, h: 512 }, cols: 5 });

  it('returns a valid layout rebuilt from its known keys', () => {
    const raw = { ...valid(), extra: SECRET, runs: valid().runs.map((run) => run.map((l) => [...l])) };
    const clean = sanitizeSheetLayout(raw);
    expect(clean).toEqual(valid());
    expect(JSON.stringify(clean)).not.toContain(SECRET);
    expect(clean?.runs).not.toBe(raw.runs);
    expect(sanitizeSheetLayout({ h: 251, runs: [[[0, 100, 60]]] })).toEqual({ h: 251, runs: [[[0, 100, 60]]] });
    expect(sanitizeSheetLayout({ h: 251, runs: [[[0, 100, 60]]], fig: null, cols: null })).toEqual({ h: 251, runs: [[[0, 100, 60]]] });
  });

  it('refuses junk', () => {
    for (const junk of [null, undefined, 'layout', 7, [], { h: 'x' }, { h: 251 }, { h: 251, runs: 'no' }, { h: 251, runs: [] }, { runs: [[[0, 1, 60]]] }]) {
      expect(sanitizeSheetLayout(junk)).toBeNull();
    }
  });

  it('refuses a height that is not an integer in 1..4200', () => {
    for (const h of [0, -5, 4201, 251.5, Number.NaN, '251']) expect(sanitizeSheetLayout({ ...valid(), h })).toBeNull();
    expect(sanitizeSheetLayout({ ...valid(), h: 4200 })).not.toBeNull();
  });

  it('refuses line starts that do not ascend from 0', () => {
    const withRun = (run: unknown) => sanitizeSheetLayout({ h: 500, runs: [run] });
    expect(withRun([[1, 10, 60]])).toBeNull();
    expect(withRun([[0, 10, 60], [0, 10, 60]])).toBeNull();
    expect(withRun([[0, 10, 60], [5, 10, 60], [4, 10, 60]])).toBeNull();
    expect(withRun([[0, 10, 60], [-1, 10, 60]])).toBeNull();
    expect(withRun([[0, 10, 60], [1.5, 10, 60]])).toBeNull();
    expect(withRun([[0, 10, 60], [5, 10, 60], [6, 10, 60]])).not.toBeNull();
  });

  it('refuses widths outside 0..1000 and heights outside 60..600', () => {
    const withLine = (l: unknown) => sanitizeSheetLayout({ h: 500, runs: [[l]] });
    for (const bad of [[0, -1, 60], [0, 1001, 60], [0, 10.5, 60], [0, 10, 59], [0, 10, 601], [0, 10, 60.5], [0, '10', 60], [0, 10], [0, 10, 60, 1], 'line', null]) {
      expect(withLine(bad)).toBeNull();
    }
    expect(withLine([0, 0, 60])).not.toBeNull();
    expect(withLine([0, 1000, 600])).not.toBeNull();
  });

  it('refuses too many runs and too many lines in a run', () => {
    const run = [[0, 10, 60]];
    expect(sanitizeSheetLayout({ h: 500, runs: Array(26).fill(run) })).not.toBeNull();
    expect(sanitizeSheetLayout({ h: 500, runs: Array(27).fill(run) })).toBeNull();
    const lines = (n: number) => Array.from({ length: n }, (_, i) => [i, 10, 60]);
    expect(sanitizeSheetLayout({ h: 500, runs: [lines(120)] })).not.toBeNull();
    expect(sanitizeSheetLayout({ h: 500, runs: [lines(121)] })).toBeNull();
  });

  it('refuses a figure box beyond 880 × 960 and columns other than 1, 2, 3, 5', () => {
    for (const fig of [{ w: 881, h: 100 }, { w: 100, h: 961 }, { w: 0, h: 100 }, { w: 100.5, h: 100 }, { w: 100 }, 'fig', []]) {
      expect(sanitizeSheetLayout({ ...valid(), fig })).toBeNull();
    }
    expect(sanitizeSheetLayout({ ...valid(), fig: { w: 880, h: 960, extra: 1 } })?.fig).toEqual({ w: 880, h: 960 });
    for (const cols of [0, 4, 6, '5', 2.5]) expect(sanitizeSheetLayout({ ...valid(), cols })).toBeNull();
    for (const cols of [1, 2, 3, 5]) expect(sanitizeSheetLayout({ ...valid(), cols })?.cols).toBe(cols);
  });
});

describe('layoutFitsItem (the bounds of contract 4.2-3)', () => {
  const fits = (patch: (layout: SheetLayout) => unknown, item: SheetItem = FULL) => {
    const layout = layoutOf(item, { cols: 5, fig: item.figure ? { w: 576, h: 512 } : undefined });
    return layoutFitsItem(item, (patch(layout) ?? layout) as SheetLayout);
  };

  it('accepts the layout of its own item', () => {
    expect(fits(() => undefined)).toBe(true);
    expect(layoutFitsItem(STEM_ONLY, layoutOf(STEM_ONLY))).toBe(true);
    const wrapped = layoutOf(FULL, { cols: 1, fig: { w: 576, h: 512 }, heights: { stem: [60, 60, 60], 'box:1': [60, 60] } });
    expect(layoutFitsItem(FULL, wrapped)).toBe(true);
  });

  it('refuses a layout with more or fewer runs than the item has', () => {
    expect(fits((l) => ({ ...l, runs: l.runs.slice(1) }))).toBe(false);
    expect(fits((l) => ({ ...l, runs: [...l.runs, [line(0)]] }))).toBe(false);
    expect(fits((l) => ({ ...l, runs: [] }))).toBe(false);
  });

  it('refuses a layout made for another item', () => {
    const other: SheetItem = { ...FULL, box: { kind: 'conditions', items: ['하나'] } };
    expect(layoutFitsItem(other, layoutOf(FULL, { cols: 5, fig: { w: 576, h: 512 } }))).toBe(false);
    expect(layoutFitsItem(STEM_ONLY, layoutOf(FULL, { cols: 5, fig: { w: 576, h: 512 } }))).toBe(false);
    expect(layoutFitsItem(FULL, layoutOf(STEM_ONLY))).toBe(false);
  });

  it('refuses line starts that do not ascend from 0 or reach past the last unit', () => {
    const units = sheetUnits(sheetRuns(FULL, 5)[0].text).length;
    const stem = (lines: SheetLine[]) => fits((l) => ({ ...l, runs: [lines, ...l.runs.slice(1)] }));
    expect(stem([line(0), line(units - 1)])).toBe(true);
    expect(stem([line(0), line(units)])).toBe(false);
    expect(stem([line(1)])).toBe(false);
    expect(stem([line(0), line(4), line(4)])).toBe(false);
    // "8" is one unit: a second line cannot start anywhere.
    expect(fits((l) => ({ ...l, runs: [...l.runs.slice(0, -1), [line(0), line(1)]] }))).toBe(false);
  });

  it('refuses a run without lines when the run has text, and lines for a run without text', () => {
    expect(fits((l) => ({ ...l, runs: [[], ...l.runs.slice(1)] }))).toBe(false);
    const blank: SheetItem = { ...STEM_ONLY, box: { kind: 'conditions', items: ['조건', '   '] } };
    expect(layoutFitsItem(blank, { h: 400, runs: [[line(0)], [line(0)], []] })).toBe(true);
    expect(layoutFitsItem(blank, { h: 400, runs: [[line(0)], [line(0)], [line(0)]] })).toBe(false);
  });

  it('refuses widths above 1000 and heights outside 60..600', () => {
    const every = (l: SheetLayout, lineOf: SheetLine) => ({ ...l, runs: l.runs.map(() => [lineOf]) });
    // 119 is the widest line a choice of five columns may store (119.6 rounded down); the stem may store 912.
    expect(fits((l) => every(l, [0, 119, 600]))).toBe(true);
    // No stored width is wider than its run (leaf 1.2.1, coordination decision ①; tests/sheet.test.ts).
    expect(fits((l) => every(l, [0, 1000, 600]))).toBe(false);
    expect(fits((l) => every(l, [0, 1001, 60]))).toBe(false);
    expect(fits((l) => every(l, [0, 5000, 60]))).toBe(false);
    expect(fits((l) => every(l, [0, -1, 60]))).toBe(false);
    expect(fits((l) => every(l, [0, 100, 10]))).toBe(false);
    expect(fits((l) => every(l, [0, 100, 59]))).toBe(false);
    expect(fits((l) => every(l, [0, 100, 601]))).toBe(false);
  });

  it('refuses more than 120 lines in a run', () => {
    const long: SheetItem = { heading: '핵심 문제', stem: Array.from({ length: 200 }, (_, i) => `낱말${i}`).join(' ') };
    const lines = (n: number) => Array.from({ length: n }, (_, i) => line(i));
    expect(layoutFitsItem(long, { h: 4000, runs: [lines(120)] })).toBe(true);
    expect(layoutFitsItem(long, { h: 4000, runs: [lines(121)] })).toBe(false);
  });

  it('refuses a figure box beyond 880 × 960, and a figure box for an item without a figure', () => {
    expect(fits((l) => ({ ...l, fig: { w: 880, h: 960 } }))).toBe(true);
    expect(fits((l) => ({ ...l, fig: { w: 881, h: 512 } }))).toBe(false);
    expect(fits((l) => ({ ...l, fig: { w: 576, h: 961 } }))).toBe(false);
    expect(layoutFitsItem(STEM_ONLY, { ...layoutOf(STEM_ONLY), fig: { w: 100, h: 100 } })).toBe(false);
    // The proposer could not draw the figure: no box, and the stored layout says so.
    expect(fits((l) => ({ h: l.h, runs: l.runs, cols: l.cols }))).toBe(true);
  });

  it('refuses columns other than 1, 2, 3, 5 and needs them whenever the item has choices', () => {
    for (const cols of [1, 2, 3, 5]) expect(fits((l) => ({ ...l, cols }))).toBe(true);
    for (const cols of [0, 4, 6, 10]) expect(fits((l) => ({ ...l, cols }))).toBe(false);
    expect(fits((l) => ({ h: l.h, runs: l.runs, fig: l.fig }))).toBe(false);
    expect(layoutFitsItem(STEM_ONLY, { ...layoutOf(STEM_ONLY), cols: 3 })).toBe(true);
  });

  it('refuses an item that no note may hold, so the room never stores what a viewer would refuse', () => {
    const many = (n: number): SheetItem => ({ ...STEM_ONLY, choices: Array.from({ length: n }, (_, i) => ({ id: String(i + 1), text: String(i) })) });
    const noteOf = (item: SheetItem) => ({ v: 1, hash: sheetItemHash(item), item, layout: layoutOf(item, { cols: item.choices?.length ? 5 : undefined }) });
    const cases: Array<[SheetItem, boolean]> = [
      [many(12), true],
      [many(13), false],
      [{ ...STEM_ONLY, box: { kind: 'conditions', items: Array(12).fill('조건') } }, true],
      [{ ...STEM_ONLY, box: { kind: 'conditions', items: Array(13).fill('조건') } }, false],
      [{ ...STEM_ONLY, heading: '가'.repeat(201) }, false],
      [{ ...STEM_ONLY, number: '1234567890123' }, false],
      [{ ...STEM_ONLY, points: 5 as unknown as 4 }, false],
      [{ ...STEM_ONLY, stem: '   ' }, false],
      [{ ...STEM_ONLY, choices: [{ id: 'x'.repeat(65), text: '1' }] }, false],
      [{ ...STEM_ONLY, choices: [{ text: '1' } as unknown as { id: string; text: string }] }, false],
      [{ ...STEM_ONLY, figure: (() => 0) as unknown as SheetItem['figure'] }, false],
      [{ ...STEM_ONLY, number: '', figureText: '', choices: [], box: { kind: 'statements', items: [] } }, true],
    ];
    for (const [item, ok] of cases) {
      const note = noteOf(item);
      const where = JSON.stringify(item).slice(0, 60);
      expect(layoutFitsItem(item, note.layout), where).toBe(ok);
      // The same answer from the room's check and from every viewer's.
      expect(sanitizeSheetNote(note) !== null, where).toBe(ok && sheetHeight(item, note.layout) === note.layout.h);
    }
  });

  it('leaves the comparison of h with sheetHeight to the room, and refuses what is not a layout', () => {
    expect(fits((l) => ({ ...l, h: l.h + 1 }))).toBe(true);
    expect(fits((l) => ({ ...l, h: 0 }))).toBe(false);
    expect(layoutFitsItem(FULL, null as unknown as SheetLayout)).toBe(false);
    expect(layoutFitsItem(null as unknown as SheetItem, layoutOf(STEM_ONLY))).toBe(false);
  });
});

describe('a layout made the way the contract says always passes', () => {
  /** A stand-in for the browser's measuring: widths from the text, lines by breakSheetLines, stored by toSheetLine. */
  function propose(item: SheetItem): SheetLayout {
    const widthOf = (unit: SheetUnit): number =>
      unit.kind === 'display' ? 310.25 : unit.kind === 'br' ? 0 : unit.parts.reduce((w, p) => w + ('math' in p ? 17.3 * p.math.length : 31.7 * p.text.length), 0);
    const tall = (unit: SheetUnit) => unit.kind === 'display' || (unit.kind === 'unit' && unit.parts.some((p) => 'math' in p && p.math.includes('frac')));
    const lineWidth = (units: SheetUnit[]) => units.reduce((w, u) => w + widthOf(u), 0) + 11 * Math.max(0, units.length - 1);
    const oneLine = (text: string) => lineWidth(sheetUnits(text).filter((u) => u.kind !== 'br'));
    const cols = item.choices?.length ? sheetChoiceCols(Math.max(...item.choices.map((c) => oneLine(c.text)))) : undefined;
    const runs = sheetRuns(item, cols ?? 1).map((run) => {
      const units = sheetUnits(run.text);
      const starts = breakSheetLines(units, units.map(widthOf), run.width);
      return starts.map((start, k) => {
        const drawn = units.slice(start, starts[k + 1] ?? units.length).filter((u) => u.kind !== 'br');
        return toSheetLine(start, lineWidth(drawn), drawn.some(tall) ? 84.2 : 57.6, run.width);
      });
    });
    const fig = item.figure ? sheetFigureBox(451, 223) : null;
    const rest = { runs, ...(fig ? { fig } : {}), ...(cols ? { cols } : {}) };
    return { h: sheetHeight(item, rest), ...rest };
  }

  const dirty = dirtySnapshot();
  const items: SheetItem[] = [
    STEM_ONLY,
    FULL,
    sheetItemFromSnapshot(dirty as never, 'problem')!,
    sheetItemFromSnapshot(dirty as never, 'reconstructed')!,
    sheetItemFromSnapshot(pickStudentSafeSnapshot(dirty), 'problem')!,
    { heading: '심화 · 재구성 문항', stem: '이차방정식 $x^2-6x+k=0$이 서로 다른 두 실근을 갖도록 하는 자연수 $k$의 개수를 구하시오.\n(단, $k$는 $10$ 이하의 자연수이다.) $$D=b^2-4ac$$ 를 이용한다.', points: 4, box: { kind: 'statements', items: ['$k=9$이면 중근을 갖는다.', '$k<9$이면 서로 다른 두 실근을 갖는다.', '$k>9$이면 실근이 없다.'] }, choices: ['ㄱ', 'ㄴ', 'ㄱ, ㄴ', 'ㄴ, ㄷ', 'ㄱ, ㄴ, ㄷ'].map((text, i) => ({ id: String(i + 1), text })) },
    { heading: '핵심 문제', stem: '어느 가게에서 공책 3권과 연필 5자루를 사면 7400원이고, 공책 2권과 연필 4자루를 사면 5200원이다. 공책 1권의 가격을 $x$원, 연필 1자루의 가격을 $y$원이라 할 때, $x+y$의 값을 구하시오.', figureText: '공책과 연필의 가격표\n공책 3권, 연필 5자루: 7400원', choices: ['공책이 연필보다 800원 더 비싸다', '연필 한 자루는 400원이다', '공책 한 권은 1600원이다', '$x+y=2000$이다', '공책 두 권은 연필 여덟 자루와 값이 같다'].map((text, i) => ({ id: String(i + 1), text })) },
    { heading: '재구성 문항', number: '12', stem: `${'띄어쓰기없이아주길게이어쓴낱말'.repeat(8)} 뒤따르는 말`, choices: ['$\\frac{1}{2}$, $3$', '$2$, $\\frac{7}{2}$', '$3$, $5$', '$4$, $\\frac{9}{2}$'].map((text, i) => ({ id: String(i + 1), text })) },
  ];

  it('fits its item, survives both sanitizers unchanged, and stays inside every bound', () => {
    expect(items.every(Boolean)).toBe(true);
    const seenCols = new Set<number | undefined>();
    for (const item of items) {
      const layout = propose(item);
      const where = item.stem.slice(0, 24);
      seenCols.add(layout.cols);
      expect(layoutFitsItem(item, layout), where).toBe(true);
      expect(sanitizeSheetLayout(layout), where).toEqual(layout);
      expect(layout.h, where).toBe(sheetHeight(item, layout));
      expect(layout.h, where).toBeLessThanOrEqual(SHEET_MAX_H);
      const note = { v: SHEET_VERSION, hash: sheetItemHash(item), item, layout };
      expect(sanitizeSheetNote(JSON.parse(JSON.stringify(note))), where).toEqual(note);
      sheetRuns(item, layout.cols ?? 1).forEach((run, i) => {
        for (const [, width, height] of layout.runs[i]) {
          expect(width, `${where} ${run.id}`).toBeLessThanOrEqual(run.width);
          expect(height === 60 || height === 85, `${where} ${run.id}`).toBe(true);
        }
      });
      const parts = sheetParts(item, layout);
      parts.forEach((part, i) => expect(part.top, where).toBe(i ? parts[i - 1].top + parts[i - 1].height : 0));
      expect(parts[parts.length - 1].top + parts[parts.length - 1].height, where).toBe(layout.h);
    }
    // The examples cover a pad without choices and more than one column count.
    expect(seenCols.has(undefined)).toBe(true);
    expect(seenCols.size).toBeGreaterThanOrEqual(3);
  });

  it('squeezes a word wider than the line into the line instead of letting it stick out', () => {
    const item = items[items.length - 1];
    const layout = propose(item);
    expect(layout.runs[0][1]).toEqual([1, 912, 60]);
    expect(layout.runs[0].map((l) => l[0])).toEqual([0, 1, 2]);
  });
});

describe('sanitizeSheetNote', () => {
  const note = (item: SheetItem = FULL, layout: SheetLayout = layoutOf(item, { cols: 5, fig: item.figure ? { w: 576, h: 512 } : undefined })) => ({
    v: 1,
    hash: sheetItemHash(item),
    item,
    layout,
  });

  it('returns a valid note with the same content and none of the input objects', () => {
    const raw = note();
    const clean = sanitizeSheetNote(JSON.parse(JSON.stringify(raw)));
    expect(clean).toEqual(raw);
    const again = sanitizeSheetNote(raw);
    expect(again).toEqual(raw);
    expect(again?.item).not.toBe(raw.item);
    expect(again?.item.figure).not.toBe(raw.item.figure);
    expect(again?.layout.runs[0]).not.toBe(raw.layout.runs[0]);
    expect(sheetItemHash(again!.item)).toBe(raw.hash);
  });

  it('keeps known keys only, at every level', () => {
    const raw = note();
    const stuffed = {
      ...raw,
      extra: SECRET,
      item: {
        ...raw.item,
        answer: SECRET,
        hint: SECRET,
        explanation: SECRET,
        solutionSteps: [SECRET],
        analysis: { strategy: SECRET },
        box: { ...raw.item.box, note: SECRET },
        choices: raw.item.choices?.map((c, i) => ({ ...c, correct: i === 2, why: SECRET })),
      },
      layout: { ...raw.layout, answer: SECRET, fig: { ...raw.layout.fig, secret: SECRET } },
    };
    const clean = sanitizeSheetNote(stuffed);
    expect(clean).toEqual(raw);
    expect(JSON.stringify(clean)).not.toContain(SECRET);
    expect(JSON.stringify(clean)).not.toContain('"correct"');
  });

  it('refuses junk', () => {
    const good = note();
    for (const junk of [null, 'note', [], {}, { v: 1 }, { ...good, v: 0 }, { ...good, v: '1' }, { ...good, v: 1.5 }, { ...good, hash: 'xyz' }, { ...good, hash: good.hash.toUpperCase() + 'G' }]) {
      expect(sanitizeSheetNote(junk)).toBeNull();
    }
    expect(sanitizeSheetNote({ ...good, item: undefined })).toBeNull();
    expect(sanitizeSheetNote({ ...good, item: { ...good.item, stem: '  ' } })).toBeNull();
    expect(sanitizeSheetNote({ ...good, layout: { ...good.layout, runs: 'no' } })).toBeNull();
  });

  it('refuses an item whose known key holds something else, instead of printing it differently', () => {
    const good = note();
    const withItem = (patch: Record<string, unknown>) => sanitizeSheetNote({ ...good, item: { ...good.item, ...patch } });
    expect(withItem({ points: 7 })).toBeNull();
    expect(withItem({ number: 2 })).toBeNull();
    expect(withItem({ heading: null })).toBeNull();
    expect(withItem({ box: { kind: 'table', items: ['가'] } })).toBeNull();
    expect(withItem({ box: { kind: 'conditions', items: ['가', 3] } })).toBeNull();
    expect(withItem({ figure: 'triangle' })).toBeNull();
    expect(withItem({ choices: [{ id: 1, text: '8' }] })).toBeNull();
    expect(withItem({ choices: 'none' })).toBeNull();
  });

  it('refuses a layout that does not fit the item, and a height that is not the height of its lines', () => {
    const good = note();
    expect(sanitizeSheetNote({ ...good, layout: { ...good.layout, runs: good.layout.runs.slice(1) } })).toBeNull();
    expect(sanitizeSheetNote({ ...good, layout: { ...good.layout, h: good.layout.h + 60 } })).toBeNull();
    expect(sanitizeSheetNote({ ...good, layout: { ...good.layout, cols: 4 } })).toBeNull();
    expect(sanitizeSheetNote({ ...good, item: STEM_ONLY })).toBeNull();
  });

  it('keeps a note of a version this build cannot draw, so the screen can ask for a refresh', () => {
    const good = note();
    const newer = sanitizeSheetNote({ ...good, v: 2, extra: SECRET });
    expect(newer).toMatchObject({ v: 2, hash: good.hash });
    expect(JSON.stringify(newer)).not.toContain(SECRET);
    // Whatever a later version stores, this build still learns that there is a sheet and which version it is.
    const strange = sanitizeSheetNote({ v: 3, hash: good.hash, item: { blocks: [] }, layout: { h: 900, rows: [] } });
    expect(strange).toEqual({ v: 3, hash: good.hash, item: { heading: '', stem: '' }, layout: { h: 900, runs: [] } });
    expect(SHEET_VERSIONS.includes(strange!.v)).toBe(false);
  });
});

/* ──────────────────────────────────────────────────────────────────── item constructors ── */

describe('sheetItemFromSnapshot (contract 4.1)', () => {
  it('builds the core problem: heading, stem, and the choices written inside a photo-read stem', () => {
    const item = sheetItemFromSnapshot({ problemText: '삼각형 ABC에서 변의 길이를 구하시오. ① 1 ② 2 ③ 3 ④ 4 ⑤ 5' }, 'problem');
    expect(item).toEqual({
      heading: '핵심 문제',
      stem: '삼각형 ABC에서 변의 길이를 구하시오.',
      choices: [1, 2, 3, 4, 5].map((n) => ({ id: String(n), text: String(n) })),
    });
  });

  it('splits choices off only by the strict rule: four marks in order, one short line each, not inside $…$', () => {
    const stemOf = (problemText: string) => sheetItemFromSnapshot({ problemText }, 'problem');
    expect(stemOf('다음 중 옳은 것은?\n① $x=1$\n② $x=2$\n③ $x=3$\n④ $x=4$')?.choices?.map((c) => c.text)).toEqual(['$x=1$', '$x=2$', '$x=3$', '$x=4$']);
    for (const whole of [
      '①과 ②를 비교하여 설명하시오.',
      '보기 ① 가 ② 나 ③ 다 중에서 고르시오.',
      '값을 구하면 $a=①$ ② 2 ③ 3 ④ 4 ⑤ 5',
      '고르시오. ① 1 ③ 3 ② 2 ④ 4 ⑤ 5',
      '고르시오. ① 첫째\n줄바꿈 ② 2 ③ 3 ④ 4',
      `고르시오. ① ${'긴'.repeat(81)} ② 2 ③ 3 ④ 4`,
      '① 1 ② 2 ③ 3 ④ 4 ⑤ 5',
    ]) {
      const item = stemOf(whole);
      expect(item?.choices).toBeUndefined();
      expect(item?.stem).toBe(whole.trim());
    }
  });

  it('takes the problem figure with its presentation, and figure words only when there is no figure', () => {
    const presentation = { labelOffsets: { A: [1, 2] }, annotations: [], lockedLabels: [], hiddenLabels: [] };
    const withFigure = sheetItemFromSnapshot({ problemText: '넓이는?', problemFigure: FIGURE, problemFigurePresentation: presentation, problemFigureText: '말로 쓴 그림' }, 'problem');
    expect(withFigure).toEqual({ heading: '핵심 문제', stem: '넓이는?', figure: TRIANGLE, figurePresentation: presentation });
    const withWords = sheetItemFromSnapshot({ problemText: '넓이는?', problemFigure: null, problemFigurePresentation: presentation, problemFigureText: ' 말로 쓴 그림 ' }, 'problem');
    expect(withWords).toEqual({ heading: '핵심 문제', stem: '넓이는?', figureText: '말로 쓴 그림' });
  });

  it('builds the reconstructed item: heading from the label, prompt, box, 배점, figure words, choices', () => {
    const item = sheetItemFromSnapshot(dirtySnapshot() as never, 'reconstructed');
    expect(item).toEqual({
      heading: '숫자만 바꾸기 · 재구성 문항',
      stem: '일차함수 $y=2x+1$의 그래프가 $x$축과 만나는 점의 $x$좌표는?',
      points: 3,
      box: { kind: 'conditions', items: ['$a>0$이다.', '$b$는 정수이다.'] },
      figureText: '좌표평면 위의 직선',
      choices: [1, 2, 3, 4, 5].map((n) => ({ id: `c${n}`, text: `$-\\frac{${n}}{2}$` })),
    });
    expect(sheetItemFromSnapshot({ reconstructedItem: { title: 't', difficultyLabel: '  ', prompt: '값은?' } }, 'reconstructed')?.heading).toBe('재구성 문항');
  });

  it('gives an item without 배점 none', () => {
    const snapshot = dirtySnapshot();
    const without = { ...snapshot, reconstructedItem: { ...snapshot.reconstructedItem, points: undefined } };
    const item = sheetItemFromSnapshot(without as never, 'reconstructed');
    expect(item && 'points' in item).toBe(false);
    for (const points of [0, 1, 5, '3', null]) {
      const odd = sheetItemFromSnapshot({ reconstructedItem: { ...snapshot.reconstructedItem, points } } as never, 'reconstructed');
      expect(odd && 'points' in odd).toBe(false);
    }
    expect(sheetItemFromSnapshot(snapshot as never, 'problem')?.points).toBeUndefined();
  });

  it('returns null when the receipt has no such item', () => {
    expect(sheetItemFromSnapshot({}, 'reconstructed')).toBeNull();
    expect(sheetItemFromSnapshot({}, 'problem')).toBeNull();
    expect(sheetItemFromSnapshot(null, 'problem')).toBeNull();
    expect(sheetItemFromSnapshot(undefined, 'reconstructed')).toBeNull();
    expect(sheetItemFromSnapshot({ problemText: '   ' }, 'problem')).toBeNull();
    expect(sheetItemFromSnapshot({ reconstructedItem: { title: 't', difficultyLabel: 'd', prompt: ' \n ' } }, 'reconstructed')).toBeNull();
    expect(sheetItemFromSnapshot('snapshot' as never, 'problem')).toBeNull();
    expect(sheetItemFromSnapshot(dirtySnapshot() as never, 'other' as never)).toBeNull();
  });

  it('never carries an answer, a hint, an explanation or a choice flag, whatever the snapshot holds', () => {
    const dirty = dirtySnapshot();
    const items = [sheetItemFromSnapshot(dirty as never, 'problem'), sheetItemFromSnapshot(dirty as never, 'reconstructed'), sheetItemsFromSnapshot(dirty as never)];
    const json = JSON.stringify(items);
    expect(items[0]).not.toBeNull();
    expect(items[1]).not.toBeNull();
    expect(json).not.toContain(SECRET);
    for (const key of FORBIDDEN_KEYS) expect(json).not.toContain(`"${key}"`);
  });

  it('prints the same through the student whitelist, and nothing more', () => {
    const dirty = dirtySnapshot();
    expect(gateFigure(TRIANGLE).ok).toBe(true);
    const safe = pickStudentSafeSnapshot(dirty);
    expect(safe).not.toBeNull();
    const viaWhitelist = sheetItemsFromSnapshot(safe);
    expect(JSON.stringify(viaWhitelist)).not.toContain(SECRET);
    // (The whitelist may keep the hint, which the student reads above the pad; the sheet never prints it.)
    expect(viaWhitelist.reconstructed).toEqual(sheetItemFromSnapshot(dirty as never, 'reconstructed'));
    expect(viaWhitelist.problem?.stem).toBe('그림과 같은 직각삼각형 ABC에서 변 BC의 길이는?');
    expect(viaWhitelist.problem?.choices?.map((c) => c.text)).toEqual(['3', '4', '5', '6', '7']);
    expect(viaWhitelist.problem?.figure).toBeTruthy();
    expect(viaWhitelist.problem?.figureText).toBeUndefined();
    // What the room builds (in memory) and what a browser builds (after JSON) are the same item.
    const overTheWire = sheetItemsFromSnapshot(JSON.parse(JSON.stringify(safe)));
    expect(overTheWire).toEqual(viaWhitelist);
    expect(sheetItemHash(overTheWire.problem!)).toBe(sheetItemHash(viaWhitelist.problem!));
    expect(sheetItemHash(overTheWire.reconstructed!)).toBe(sheetItemHash(viaWhitelist.reconstructed!));
  });

  it('does not even read a teacher-only field', () => {
    const read = new Set<string>();
    const watch = <T extends object>(target: T, path: string): T =>
      new Proxy(target, {
        get(obj, key, receiver) {
          if (typeof key === 'string') read.add(key);
          const value = Reflect.get(obj, key, receiver);
          return value && typeof value === 'object' && typeof key === 'string' ? watch(value as object, `${path}.${key}`) : value;
        },
        ownKeys(obj) {
          // Only a figure may be copied whole; everything else is read field by field.
          if (!/figure$/i.test(path)) throw new Error(`enumerated ${path || 'the snapshot'}`);
          return Reflect.ownKeys(obj);
        },
      });
    const dirty = dirtySnapshot();
    const watched = watch(dirty, '');
    expect(sheetItemFromSnapshot(watched as never, 'problem')).not.toBeNull();
    expect(sheetItemFromSnapshot(watched as never, 'reconstructed')).not.toBeNull();
    expect(sheetItemFromVariant(watched.reconstructedItem as never, { heading: '재구성 문항', number: 1 })).not.toBeNull();
    expect(read.has('prompt')).toBe(true);
    for (const key of FORBIDDEN_KEYS) expect(read.has(key)).toBe(false);
  });

  it('lists the items of the slots a receipt has', () => {
    const dirty = dirtySnapshot();
    expect(Object.keys(sheetItemsFromSnapshot(dirty as never))).toEqual(['problem', 'reconstructed']);
    expect(Object.keys(sheetItemsFromSnapshot({ problemText: '문제' }))).toEqual(['problem']);
    expect(Object.keys(sheetItemsFromSnapshot({ reconstructedItem: dirty.reconstructedItem } as never))).toEqual(['reconstructed']);
    expect(sheetItemsFromSnapshot(null)).toEqual({});
  });

  it('copies the figure: a later change of the snapshot does not reach the item', () => {
    const snapshot = { problemText: '넓이는?', problemFigure: JSON.parse(JSON.stringify(TRIANGLE)) };
    const item = sheetItemFromSnapshot(snapshot, 'problem');
    snapshot.problemFigure.caption = '바뀐 그림';
    expect(item?.figure).toEqual(TRIANGLE);
  });
});

describe('sheetItemFromVariant (the R practice pad)', () => {
  const variant = {
    prompt: '  $x$의 값을 구하시오.  ',
    box: { kind: 'statements' as const, items: ['ㄱ은 참이다.', '', 'ㄴ은 거짓이다.'] },
    points: 4 as const,
    figure: null,
    figurePresentation: { labelOffsets: {} },
    figureText: '수직선',
    choices: [
      { id: 'a', text: '1' },
      { id: 'b', text: '2' },
      { id: 'c', text: '  ' },
      { id: 'd', text: '4' },
    ],
    responseKind: 'multiple-choice' as const,
  };

  it('takes the printed fields, with heading and number from the caller', () => {
    expect(sheetItemFromVariant(variant, { heading: '같은 난이도 · 재구성 문항', number: 2 })).toEqual({
      heading: '같은 난이도 · 재구성 문항',
      number: '2',
      stem: '$x$의 값을 구하시오.',
      points: 4,
      box: { kind: 'statements', items: ['ㄱ은 참이다.', 'ㄴ은 거짓이다.'] },
      figureText: '수직선',
      choices: [
        { id: 'a', text: '1' },
        { id: 'b', text: '2' },
        { id: 'd', text: '4' },
      ],
    });
    expect(sheetItemFromVariant(variant, { heading: '재구성 문항', number: '17' })?.number).toBe('17');
    expect(sheetItemFromVariant(variant, { heading: '  ' })).toMatchObject({ heading: '재구성 문항' });
    expect(sheetItemFromVariant(variant, { heading: '재구성 문항' })).not.toHaveProperty('number');
  });

  it('prints choices only for a multiple-choice item', () => {
    for (const responseKind of ['math-input', 'text-input', 'essay', 'numeric'] as const) {
      const item = sheetItemFromVariant({ ...variant, responseKind: responseKind as 'essay' }, { heading: '재구성 문항', number: 2 });
      expect(item).not.toBeNull();
      expect(item).not.toHaveProperty('choices');
    }
  });

  it('never copies answer, hint or explanation, and is null without a prompt', () => {
    const full = {
      ...variant,
      id: 'v1',
      title: '문항',
      answer: { choiceId: 'b', canonical: SECRET },
      hint: SECRET,
      explanation: SECRET,
      solutionSteps: [SECRET],
      analysis: { strategy: SECRET, commonMistake: SECRET },
      choices: variant.choices.map((c) => ({ ...c, correct: c.id === 'b', note: SECRET })),
    };
    const json = JSON.stringify(sheetItemFromVariant(full, { heading: '재구성 문항', number: 1 }));
    expect(json).not.toContain(SECRET);
    for (const key of FORBIDDEN_KEYS) expect(json).not.toContain(`"${key}"`);
    expect(sheetItemFromVariant({ ...variant, prompt: ' ' }, { heading: '재구성 문항' })).toBeNull();
    expect(sheetItemFromVariant(null as never, { heading: '재구성 문항' })).toBeNull();
  });

  it('keeps the figure and its presentation together, and drops a presentation without a figure', () => {
    const presentation = { labelOffsets: { A: [3, 4] } };
    const drawn = sheetItemFromVariant({ ...variant, figure: FIGURE, figurePresentation: presentation }, { heading: '재구성 문항' });
    expect(drawn?.figure).toEqual(TRIANGLE);
    expect(drawn?.figurePresentation).toEqual(presentation);
    expect(drawn).not.toHaveProperty('figureText');
    expect(sheetItemFromVariant(variant, { heading: '재구성 문항' })).not.toHaveProperty('figurePresentation');
  });
});

/* ──────────────────────────────────────────────────────────────────────────────── hash ── */

describe('sheetItemHash', () => {
  const reorder = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(reorder)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reorder(v)]))
        : value;

  it('is 16 hex characters, the same every time', () => {
    const hash = sheetItemHash(FULL);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(sheetItemHash(JSON.parse(JSON.stringify(FULL)))).toBe(hash);
    expect(sheetItemHash(STEM_ONLY)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('is pinned: a different value here means every stored note would look edited', () => {
    expect(sheetItemHash(STEM_ONLY)).toBe('f95f03a429f619c3');
    expect(sheetItemHash(FULL)).toBe('3e9620a19adf341c');
  });

  it('does not depend on key order, at any depth', () => {
    const reversed = reorder(FULL) as SheetItem;
    expect(Object.keys(reversed)[0]).toBe('choices');
    expect(sheetItemHash(reversed)).toBe(sheetItemHash(FULL));
  });

  it('changes with every printed field', () => {
    const base = sheetItemHash(FULL);
    const changed: Record<string, SheetItem> = {
      heading: { ...FULL, heading: '같은 난이도 · 재구성 문항' },
      number: { ...FULL, number: '3' },
      'no number': { ...FULL, number: undefined },
      stem: { ...FULL, stem: `${FULL.stem} ` },
      'stem word': { ...FULL, stem: FULL.stem.replace('넓이', '둘레') },
      points: { ...FULL, points: 4 },
      'no points': { ...FULL, points: undefined },
      'box kind': { ...FULL, box: { kind: 'statements', items: FULL.box!.items } },
      'box entry': { ...FULL, box: { kind: 'conditions', items: [FULL.box!.items[0], '점 B는 원점이다.'] } },
      'box order': { ...FULL, box: { kind: 'conditions', items: [...FULL.box!.items].reverse() } },
      'no box': { ...FULL, box: undefined },
      figure: { ...FULL, figure: { ...FIGURE, caption: '다른 그림' } },
      'figure point': { ...FULL, figure: JSON.parse(JSON.stringify(TRIANGLE).replace('[4,0]', '[5,0]')) },
      'no figure': { ...FULL, figure: undefined },
      'figure presentation': { ...FULL, figurePresentation: { labelOffsets: { A: [1, 1] } } },
      'figure words': { ...FULL, figureText: '그림 설명' },
      'choice text': { ...FULL, choices: FIVE.map((c, i) => (i === 2 ? { ...c, text: '13' } : c)) },
      'choice id': { ...FULL, choices: FIVE.map((c, i) => (i === 2 ? { ...c, id: 'x' } : c)) },
      'choice order': { ...FULL, choices: [...FIVE].reverse() },
      'fewer choices': { ...FULL, choices: FIVE.slice(0, 4) },
      'no choices': { ...FULL, choices: undefined },
    };
    const seen = new Map<string, string>([[base, 'the item itself']]);
    for (const [name, item] of Object.entries(changed)) {
      const hash = sheetItemHash(item);
      if (seen.has(hash)) throw new Error(`"${name}" hashes like "${seen.get(hash)}"`);
      seen.set(hash, name);
    }
    expect(seen.size).toBe(Object.keys(changed).length + 1);
  });

  it('treats an absent field, null and an empty one alike, and ignores what is not printed', () => {
    const base = sheetItemHash(STEM_ONLY);
    const same = [
      { ...STEM_ONLY, number: undefined, points: undefined, box: undefined, figure: undefined, figurePresentation: undefined, figureText: undefined, choices: undefined },
      { ...STEM_ONLY, number: '', figureText: '', choices: [], box: { kind: 'conditions', items: [] } },
      { ...STEM_ONLY, number: null, points: null, box: null, figure: null, figurePresentation: null, figureText: null, choices: null },
      { ...STEM_ONLY, answer: SECRET, hint: SECRET, layout: { h: 1 } },
    ];
    for (const item of same) expect(sheetItemHash(item as unknown as SheetItem)).toBe(base);
    const marked = FIVE.map((c, i) => ({ ...c, correct: i === 2 }));
    expect(sheetItemHash({ ...FULL, choices: marked })).toBe(sheetItemHash(FULL));
  });
});

/* ──────────────────────────────────────────────────────────────── purity and the font ── */

describe('the pure modules stay pure', () => {
  const source = (file: string) => readFileSync(`src/lib/sheet/${file}`, 'utf8');
  const code = (file: string) =>
    source(file)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const imports = (file: string) => [...source(file).matchAll(/^import\s+(type\s+)?[^;]*?from\s+'([^']+)';/gm)].map((m) => ({ typeOnly: Boolean(m[1]), from: m[2] }));

  it('types.ts, v1.ts and item.ts import no component, no React, and only types from outside the sheet', () => {
    expect(imports('types.ts')).toEqual([
      { typeOnly: true, from: '../../types/domain.ts' },
      { typeOnly: true, from: '../figure/spec.ts' },
    ]);
    expect(imports('v1.ts')).toEqual([
      { typeOnly: false, from: './types.ts' },
      { typeOnly: true, from: './types.ts' },
    ]);
    expect(imports('item.ts').every((entry) => entry.typeOnly)).toBe(true);
    for (const file of ['types.ts', 'v1.ts', 'item.ts']) {
      expect(code(file)).not.toMatch(/\b(document|window|navigator|HTMLElement|react|components)\b/);
      expect(source(file)).not.toMatch(/splitMathSegments\s*\(|from\s+'[^']*(math|ExamItem)[^']*'/);
    }
  });

  it('item.ts names no teacher-only field in its code', () => {
    expect(code('item.ts')).not.toMatch(/\b(answer|hint|explanation|solutionSteps|analysis|correct|why)\b/);
  });
});

describe('the sheet font stylesheet (contract 3.3-1)', () => {
  const css = readFileSync('src/styles/sheet-font-v1.css', 'utf8');
  const faces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];

  it('has the 124 faces under the private family name: weight 400, woff2 only, font-display swap', () => {
    expect(faces).toHaveLength(124);
    for (const face of faces) {
      expect(face).toContain("font-family: 'BaeumSheetSerif1';");
      expect(face).toContain('font-style: normal;');
      expect(face).toContain('font-weight: 400;');
      expect(face).toContain('font-display: swap;');
      expect(face.match(/url\(/g)).toHaveLength(1);
      expect(face).toMatch(/src: url\(\.\.\/\.\.\/node_modules\/@fontsource\/noto-serif-kr\/files\/noto-serif-kr-[a-z0-9-]+-400-normal\.woff2\) format\('woff2'\);/);
      expect(face).toMatch(/unicode-range: U\+[0-9a-fA-F]/);
    }
    expect(css).not.toContain('Noto Serif KR\'');
    expect(css).not.toMatch(/\.woff\)|format\('woff'\)|https?:\/\//);
  });

  it('points every face at a different file of the pinned package, with the package\'s own unicode ranges', () => {
    const pkg = JSON.parse(readFileSync('node_modules/@fontsource/noto-serif-kr/package.json', 'utf8'));
    expect(pkg.version).toBe('5.3.2');
    expect(JSON.parse(readFileSync('package.json', 'utf8')).dependencies['@fontsource/noto-serif-kr']).toBe('5.3.2');
    const files = faces.map((face) => face.match(/files\/([^)]+)\)/)?.[1] ?? '');
    expect(new Set(files).size).toBe(124);
    for (const file of files) expect(existsSync(`node_modules/@fontsource/noto-serif-kr/files/${file}`)).toBe(true);
    const ranges = (text: string) => [...text.matchAll(/unicode-range:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(ranges(css)).toEqual(ranges(readFileSync('node_modules/@fontsource/noto-serif-kr/400.css', 'utf8')));
    // Hangul syllables, Latin letters and digits are all covered by some face.
    const covered = (code: number) =>
      ranges(css).some((list) =>
        list.split(',').some((range) => {
          const [from, to] = range.trim().replace(/^U\+/i, '').split('-').map((hex) => parseInt(hex, 16));
          return code >= from && code <= (Number.isNaN(to ?? Number.NaN) ? from : (to ?? from));
        }),
      );
    for (const ch of '가힣문제풀이ABCxyz0189①⑤().,?') expect(covered(ch.codePointAt(0)!), ch).toBe(true);
  });

  it('is exactly what the generator writes', () => {
    const run = spawnSync(process.execPath, ['scripts/gen-sheet-font-css.mjs', '--check'], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('124 faces');
  });
});
