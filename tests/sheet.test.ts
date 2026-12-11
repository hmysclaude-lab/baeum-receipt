import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ExamChoices, MARKS_ONLY_HELP } from '../src/components/exam/ExamItem.tsx';
import { VariantScratchpadCanvas } from '../src/components/hsteps/VariantScratchpadCanvas.tsx';
import { ExamSheet } from '../src/components/sheet/ExamSheet.tsx';
import { sheetLineHtml, sheetLineUnits, sheetPrintedText } from '../src/components/sheet/sheetMarkup.ts';
import { gateFigure } from '../src/lib/figure/gate.ts';
import type { LiveSolutionApi } from '../src/lib/live/useLiveSolution.ts';
import { lowestInk, sheetPngSize } from '../src/lib/sheet/exportPng.ts';
import { HTML2CANVAS_PROBE_SELECTOR, withHtml2canvasBaseline } from '../src/lib/sheet/html2canvasBaseline.ts';
import { sheetItemFromSnapshot, sheetItemHash } from '../src/lib/sheet/item.ts';
import { SHEET_VERSION, type SheetItem, type SheetLayout, type SheetLine, type SheetNote } from '../src/lib/sheet/types.ts';
import {
  resolveLivePadPaper,
  resolvePracticePaper,
  useLivePadSheet,
  usePracticeSheet,
  type LivePadInput,
  type PadPaper,
  type PracticePaper,
} from '../src/lib/sheet/usePadSheet.ts';
import {
  SHEET_V1,
  breakSheetLines,
  layoutFitsItem,
  sanitizeSheetNote,
  sheetChoiceCols,
  sheetFigureBox,
  sheetHeight,
  sheetParts,
  sheetRuns,
  sheetStartPages,
  sheetUnits,
  toSheetLine,
  type SheetUnit,
} from '../src/lib/sheet/v1.ts';
import type { VariantStroke } from '../src/types/domain.ts';

/**
 * Leaf 1.2.1, the sheet on screen (SHEET-CONTRACT sections 1–3, 4.5, 4.6, 5.5, 5.8, 6.2): the renderer that draws
 * a note from its stored lines, the pad that carries it, the hooks the screens call, the marks-only answer
 * control, the picture, and the pins that freeze layout version 1. The pure layout and item modules have their
 * own suite (tests/sheetLayout.test.ts).
 */

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const noop = () => undefined;
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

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
};
/** The same triangle with a corner moved: its own check (a right angle at A) fails, so the gate refuses it. */
const BROKEN = { ...TRIANGLE, points: TRIANGLE.points.map((p) => (p.name === 'C' ? { ...p, values: [1, 3] } : p)) };
const FIGURE = TRIANGLE as unknown as NonNullable<SheetItem['figure']>;

const FIVE = ['8', '10', '12', '14', '16'].map((text, i) => ({ id: `c${i + 1}`, text }));
const FULL: SheetItem = {
  heading: '숫자만 바꾸기 · 재구성 문항',
  number: '2',
  stem: '그림과 같이 일차함수 $y=-\\frac{3}{2}x+6$의 그래프가 $x$축, $y$축과 만나는 점을 각각 A, B라 할 때, 삼각형 OAB의 넓이는?',
  points: 3,
  box: { kind: 'conditions', items: ['점 A는 $x$축 위의 점이다.', '점 B는 $y$축 위의 점이다.'] },
  figure: FIGURE,
  choices: FIVE,
};
const STATEMENTS: SheetItem = {
  heading: '심화 · 재구성 문항',
  stem: '이차방정식 $x^2-6x+k=0$에 대하여 옳은 것만을 <보기>에서 있는 대로 고른 것은?\n(단, $k$는 자연수이다.) $$D=b^2-4ac$$ 를 이용한다.',
  box: { kind: 'statements', items: ['$k=9$이면 중근을 갖는다.', '$k<9$이면 서로 다른 두 실근을 갖는다.', '$k>9$이면 실근이 없다.'] },
  choices: ['ㄱ', 'ㄴ', 'ㄱ, ㄴ', 'ㄴ, ㄷ', 'ㄱ, ㄴ, ㄷ'].map((text, i) => ({ id: String(i + 1), text })),
};
const WORDS: SheetItem = {
  heading: '핵심 문제',
  stem: '어느 가게에서 공책 3권과 연필 5자루를 사면 7400원이다. 공책 1권의 가격을 구하시오.',
  figureText: '공책과 연필의 가격표\n공책 3권, 연필 5자루: 7400원',
};
/** Only words: no formula, so its markup does not depend on KaTeX or the math typography rule. */
const PLAIN: SheetItem = {
  heading: '핵심 문제',
  number: '1',
  stem: '다음 중 가장 큰 수를 고르시오.\n(단, 모두 자연수이다.)',
  points: 2,
  box: { kind: 'conditions', items: ['첫째 조건', '둘째 조건'] },
  figureText: '그림 없이 말로 쓴 설명',
  choices: ['하나', '둘', '셋', '넷', '다섯'].map((text, i) => ({ id: String(i + 1), text })),
};

/** A stand-in for the browser's measuring: widths from the text, lines by breakSheetLines, stored by toSheetLine. */
function propose(item: SheetItem, opts: { cols?: 1 | 2 | 3 | 5; fig?: { w: number; h: number } | null } = {}): SheetLayout {
  const widthOf = (unit: SheetUnit): number =>
    unit.kind === 'display' ? 310.25 : unit.kind === 'br' ? 0 : unit.parts.reduce((w, p) => w + ('math' in p ? 17.3 * p.math.length : 31.7 * p.text.length), 0);
  const tall = (unit: SheetUnit) => unit.kind === 'display' || (unit.kind === 'unit' && unit.parts.some((p) => 'math' in p && p.math.includes('frac')));
  const lineWidth = (units: SheetUnit[]) => units.reduce((w, u) => w + widthOf(u), 0) + 11 * Math.max(0, units.length - 1);
  const oneLine = (text: string) => lineWidth(sheetUnits(text).filter((u) => u.kind !== 'br'));
  const cols = item.choices?.length ? opts.cols ?? sheetChoiceCols(Math.max(...item.choices.map((c) => oneLine(c.text)))) : undefined;
  const runs = sheetRuns(item, cols ?? 1).map((run) => {
    const units = sheetUnits(run.text);
    const starts = breakSheetLines(units, units.map(widthOf), run.width);
    return starts.map((start, k) => {
      const drawn = units.slice(start, starts[k + 1] ?? units.length).filter((u) => u.kind !== 'br');
      return toSheetLine(start, lineWidth(drawn), drawn.some(tall) ? 84.2 : 57.6, run.width);
    });
  });
  const fig = opts.fig === null ? null : opts.fig ?? (item.figure ? sheetFigureBox(451, 223) : null);
  const rest = { runs, ...(fig ? { fig } : {}), ...(cols ? { cols } : {}) };
  return { h: sheetHeight(item, rest), ...rest };
}

function noteOf(item: SheetItem, layout: SheetLayout = propose(item)): SheetNote {
  const note = sanitizeSheetNote({ v: SHEET_VERSION, hash: sheetItemHash(item), item, layout });
  if (!note) throw new Error('fixture is not a note');
  return note;
}

const sheetMarkup = (note: SheetNote) => renderToStaticMarkup(createElement(ExamSheet, { sheet: note }));
const attr = (html: string, name: string) => [...html.matchAll(new RegExp(`${name}="([^"]*)"`, 'g'))].map((m) => m[1]);

/** The text properties the root sets and every printed element takes from it again (exam-sheet-v1.css). */
const ISOLATED = [
  'color',
  'font-family',
  'font-size',
  'line-height',
  'font-weight',
  'font-style',
  'font-variant',
  'font-stretch',
  'font-kerning',
  'font-feature-settings',
  'font-variation-settings',
  'font-optical-sizing',
  'font-size-adjust',
  'font-synthesis',
  'letter-spacing',
  'word-spacing',
  'text-align',
  'text-indent',
  'text-transform',
  'text-shadow',
  'text-rendering',
  '-webkit-font-smoothing',
  '-webkit-text-size-adjust',
  'text-size-adjust',
];
/** Inherited properties that change how text is set. */
const TEXT_PROPERTY =
  /^(?:color|font|font-[a-z-]+|line-height|letter-spacing|word-spacing|text-(?:align|indent|transform|shadow|rendering|size-adjust)|-webkit-text-size-adjust|-webkit-font-smoothing)$/;

/** The style rules of a stylesheet (no nesting), with whether an @layer or @keyframes encloses them. */
function styleRules(css: string): Array<{ selector: string; body: string; layered: boolean; inKeyframes: boolean }> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: Array<{ selector: string; body: string; layered: boolean; inKeyframes: boolean }> = [];
  const atRules: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') {
      const prelude = text.slice(start, i).trim();
      start = i + 1;
      if (prelude.startsWith('@')) {
        atRules.push(prelude);
        continue;
      }
      const end = text.indexOf('}', i);
      rules.push({
        selector: prelude,
        body: text.slice(i + 1, end),
        layered: atRules.some((at) => at.startsWith('@layer')),
        inKeyframes: atRules.some((at) => /^@(?:-webkit-)?keyframes\b/.test(at)),
      });
      i = end;
      start = end + 1;
    } else if (ch === '}') {
      atRules.pop();
      start = i + 1;
    } else if (ch === ';' && text.slice(start, i).trim().startsWith('@')) {
      start = i + 1; // a statement such as `@layer reset, astryx-base;`
    }
  }
  return rules;
}

/** `property → value` of a rule body (the last one wins, as in CSS). */
function declarations(body: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const declaration of body.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon > 0) map.set(declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim());
  }
  return map;
}

/** The tags a selector matches by name alone (`:where(p)`, `h1, h2`, `input::placeholder`), or null when it needs more. */
function tagsOf(selector: string): string[] | null {
  const flat = selector.replace(/:(?:where|is)\(/g, '').replace(/\)/g, '').replace(/::?[a-z-]+/gi, '');
  const tags = flat.split(',').map((tag) => tag.trim());
  return tags.every((tag) => /^(?:[a-z][a-z0-9]*|\*)$/.test(tag)) ? tags : null;
}

/** Markup with the elements `drop` picks taken out, children included (balanced by tag name). */
function withoutElements(html: string, drop: (tag: string, attrs: string) => boolean): string {
  const open = /<([a-z][a-z0-9]*)([^>]*)>/g;
  let out = '';
  let from = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    if (!drop(m[1], m[2])) continue;
    let depth = 0;
    const tagRe = new RegExp(`<(/?)${m[1]}\\b[^>]*>`, 'g');
    tagRe.lastIndex = m.index;
    let end = html.length;
    for (let t = tagRe.exec(html); t; t = tagRe.exec(html)) {
      depth += t[1] ? -1 : t[0].endsWith('/>') ? 0 : 1;
      if (depth === 0) {
        end = t.index + t[0].length;
        break;
      }
    }
    out += html.slice(from, m.index);
    from = end;
    open.lastIndex = end;
  }
  return out + html.slice(from);
}

/* ─────────────────────────────────────────────────────────────────── freezing version 1 ── */

describe('layout version 1 is frozen (contract 4.6)', () => {
  it('pins the v1 stylesheet: an edit means a new version (.xs2), not a change to notes already written', () => {
    // Re-pinned once, before any release, when the rule that gives every printed element the root's type again
    // was added (the app theme's `:where(p)` had drawn the stem in the app's sans). Version 1 is frozen from its
    // first deploy on: from then on a failing pin means a new version, never a new hash here.
    expect(sha(readFileSync('src/styles/exam-sheet-v1.css'))).toBe('df7b4ba46b18ee09c355768e7113aa6c8f89a6194f552fb6772475690b77d7b7');
  });

  it('pins the sheet font stylesheet', () => {
    expect(sha(readFileSync('src/styles/sheet-font-v1.css'))).toBe('c92494778c2be2584a7ae0e2afb9fcdffa0e775612aa41b68364024c1dbcf70c');
  });

  it('pins every number of version 1', () => {
    expect(SHEET_VERSION).toBe(1);
    expect(sha(JSON.stringify(SHEET_V1))).toBe('2afeb9dc023f8d502b760383855ae4838f68ec62b4c25f8fd4b1f1c80c25a1cf');
  });

  it('pins the exact versions of the font package and of KaTeX', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(pkg.dependencies['@fontsource/noto-serif-kr']).toBe('5.3.2');
    expect(pkg.dependencies.katex).toBe('0.16.47');
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    expect(lock.packages['node_modules/@fontsource/noto-serif-kr'].version).toBe('5.3.2');
    expect(lock.packages['node_modules/katex'].version).toBe('0.16.47');
  });

  it('pins the markup the renderer writes for a note, words only', () => {
    expect(sha(sheetMarkup(noteOf(PLAIN)))).toBe('99c5436e3dcd4083bb31e99b5e063939df0416e7156c1ac0c0bf91c469b2f66e');
  });

  it('keeps every rule of the v1 stylesheet under .xs1, with px only (no rem, no media query, em only for KaTeX)', () => {
    const css = readFileSync('src/styles/exam-sheet-v1.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/@media|@import|@font-face|\brem\b|\dvw|\dvh/);
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(30);
    for (const [, selectors, body] of rules) {
      for (const selector of selectors.split(',')) expect(selector.trim(), selector).toMatch(/^\.xs1(?![\w-])/);
      if (/\d(?:\.\d+)?em\b/.test(body)) expect(selectors.trim()).toBe('.xs1 .katex');
    }
    expect(css).toMatch(/\.xs1\s*\{[^}]*font-family:\s*"BaeumSheetSerif1"/);
    expect(css).toMatch(/\.xs1 \.katex\s*\{[^}]*font-size:\s*1\.1em/);
  });

  it('sets every inherited text property on the root, so nothing comes from the page', () => {
    const root = readFileSync('src/styles/exam-sheet-v1.css', 'utf8').match(/\n\.xs1 \{([^}]*)\}/)?.[1] ?? '';
    for (const declaration of [
      'font-size: 36px',
      'line-height: 60px',
      'font-weight: 400',
      'font-style: normal',
      'letter-spacing: 0',
      'word-spacing: 0',
      'font-kerning: none',
      'font-variant-ligatures: none',
      'font-synthesis: none',
      'text-rendering: geometricPrecision',
      '-webkit-text-size-adjust: none',
      'text-size-adjust: none',
      'text-align: left',
      'color: #111',
    ]) {
      expect(root, declaration).toContain(declaration);
    }
  });

  it('gives every element the sheet prints the root type again, in the first rule after the root', () => {
    const rules = styleRules(readFileSync('src/styles/exam-sheet-v1.css', 'utf8'));
    expect(rules[0].selector).toBe('.xs1');
    expect(rules[1].selector.split(',').map((s) => s.trim())).toEqual(['.xs1 [class^="xs1-"]', '.xs1 [class*=" xs1-"]']);
    expect(rules.every((rule) => !rule.layered)).toBe(true);
    const inherited = declarations(rules[1].body);
    for (const property of ISOLATED) expect(inherited.get(property), property).toBe('inherit');
  });

  it('covers every text property the Astryx reset and the app theme set by tag, and those rules are all in a layer', () => {
    // The sheet's rules are in no layer, so they beat a layered rule whatever its specificity. A theme rebuilt by
    // `astryx theme build`, or a newer reset, that styles another tag or property fails here, not on a phone.
    const require = createRequire(import.meta.url);
    const sheets = [require.resolve('@astryxdesign/core/reset.css'), require.resolve('@astryxdesign/core/astryx.css'), 'src/themes/baeum/baeum.css'];
    const isolated = declarations(styleRules(readFileSync('src/styles/exam-sheet-v1.css', 'utf8'))[1].body);
    const seen = new Set<string>();
    for (const file of sheets) {
      for (const rule of styleRules(readFileSync(file, 'utf8'))) {
        expect(rule.layered, `${file}: ${rule.selector}`).toBe(true);
        const tags = tagsOf(rule.selector);
        // html and body are above the sheet: the root rule sets every inherited property itself.
        if (rule.inKeyframes || !tags || tags.every((tag) => tag === 'html' || tag === 'body')) continue;
        for (const [property] of declarations(rule.body)) {
          if (!TEXT_PROPERTY.test(property)) continue;
          seen.add(`${tags.join(',')} ${property}`);
          const covered = property === 'font' ? ['font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'font-variant', 'font-stretch'] : [property];
          for (const longhand of covered) expect(isolated.get(longhand), `${file}: ${rule.selector} sets ${property}`).toBe('inherit');
        }
      }
    }
    // The rule that drew the stem in the app's sans is among those checked.
    expect(seen).toContain('p font-family');
    expect(seen).toContain('p font-size');
    expect(seen).toContain('p line-height');
  });

  it('marks every element it prints, other than KaTeX and the figure picture, with an xs1- class', () => {
    for (const item of [FULL, STATEMENTS, WORDS, PLAIN]) {
      const html = withoutElements(sheetMarkup(noteOf(item)), (tag, attrs) => (tag === 'span' && /class="katex/.test(attrs)) || tag === 'figure');
      const tags = [...html.matchAll(/<([a-z][a-z0-9]*)([^>]*)>/g)];
      expect(tags[0][1] + tags[0][2]).toMatch(/^section class="xs1"/);
      for (const [, tag, attrs] of tags.slice(1)) expect(attrs, `<${tag}${attrs}>`).toMatch(/class="(?:[^"]* )?xs1-/);
    }
    // The tags the page styles by name are among them: the stem and the figure words are paragraphs, the box rows
    // and the choices are lists.
    const plain = sheetMarkup(noteOf(PLAIN));
    for (const tag of ['p', 'ol', 'li', 'span', 'div']) expect(plain, tag).toMatch(new RegExp(`<${tag} class="[^"]*xs1-`));
  });
});

/* ───────────────────────────────────────────────── coordination decisions in the pure modules ── */

describe('layoutFitsItem accepts only lines the line breaker could have chosen (decision ①)', () => {
  const stemOf = (text: string): SheetItem => ({ heading: '핵심 문제', stem: text });
  const fitsStem = (text: string, lines: SheetLine[]) => {
    const item = stemOf(text);
    const rest = { runs: [lines] };
    return layoutFitsItem(item, { h: sheetHeight(item, rest), ...rest });
  };

  it('refuses a layout that ignores a forced break', () => {
    // 하나 / br / 둘 셋: unit 2 must start a line, unit 1 (the break) never does.
    expect(sheetUnits('하나\n둘 셋').map((u) => u.kind)).toEqual(['unit', 'br', 'unit', 'unit']);
    expect(fitsStem('하나\n둘 셋', [[0, 100, 60], [2, 100, 60]])).toBe(true);
    expect(fitsStem('하나\n둘 셋', [[0, 100, 60], [2, 50, 60], [3, 50, 60]])).toBe(true);
    expect(fitsStem('하나\n둘 셋', [[0, 300, 60]])).toBe(false);
    expect(fitsStem('하나\n둘 셋', [[0, 100, 60], [1, 100, 60]])).toBe(false);
    expect(fitsStem('하나\n둘 셋', [[0, 100, 60], [3, 100, 60]])).toBe(false);
  });

  it('refuses a layout that puts a display formula on a line with anything else', () => {
    const text = '앞 $$x^2$$ 뒤';
    expect(sheetUnits(text).map((u) => u.kind)).toEqual(['unit', 'display', 'unit']);
    expect(fitsStem(text, [[0, 50, 60], [1, 300, 90], [2, 50, 60]])).toBe(true);
    expect(fitsStem(text, [[0, 400, 90], [2, 50, 60]])).toBe(false);
    expect(fitsStem(text, [[0, 50, 60], [1, 400, 90]])).toBe(false);
  });

  it('refuses a stored width wider than its run, for every kind of run', () => {
    const item = FULL;
    const base = propose(item, { cols: 5 });
    const widen = (runIndex: number, width: number) => ({ ...base, runs: base.runs.map((r, i) => (i === runIndex ? [[0, width, 60] as SheetLine, ...r.slice(1)] : r)) });
    const runs = sheetRuns(item, 5);
    const stem = runs.findIndex((r) => r.id === 'stem');
    const box = runs.findIndex((r) => r.id === 'box:0');
    const choice = runs.findIndex((r) => r.id === 'choice:0');
    expect(layoutFitsItem(item, widen(stem, 912))).toBe(true);
    expect(layoutFitsItem(item, widen(stem, 913))).toBe(false);
    expect(layoutFitsItem(item, widen(box, 762))).toBe(true);
    expect(layoutFitsItem(item, widen(box, 763))).toBe(false);
    expect(layoutFitsItem(item, widen(choice, 119))).toBe(true);
    expect(layoutFitsItem(item, widen(choice, 120))).toBe(false);
  });

  it('still accepts every layout made by breakSheetLines and toSheetLine, and a viewer reads it back', () => {
    for (const item of [FULL, STATEMENTS, WORDS, PLAIN]) {
      const layout = propose(item);
      expect(layoutFitsItem(item, layout), item.stem.slice(0, 20)).toBe(true);
      expect(sanitizeSheetNote({ v: 1, hash: sheetItemHash(item), item, layout }), item.stem.slice(0, 20)).not.toBeNull();
    }
    // The viewer's sanitizer applies the same rule: a note whose lines ignore a forced break is not drawn.
    const item = { heading: '핵심 문제', stem: '하나\n둘' };
    const rest = { runs: [[[0, 300, 60]]] as SheetLine[][] };
    const bad: SheetLayout = { h: sheetHeight(item, rest), ...rest };
    expect(sanitizeSheetNote({ v: 1, hash: sheetItemHash(item), item, layout: bad })).toBeNull();
  });
});

describe('a reconstructed prompt with ①~⑤ written inside it (decision ②)', () => {
  const snapshotWith = (reconstructedItem: Record<string, unknown>) => ({ reconstructedItem: { title: 't', difficultyLabel: '숫자만 바꾸기', ...reconstructedItem } }) as never;

  it('prints them as choices when the item has none of its own, as the exam item does', () => {
    const item = sheetItemFromSnapshot(snapshotWith({ prompt: '다음 중 옳은 것은?\n① $x=1$ ② $x=2$ ③ $x=3$ ④ $x=4$ ⑤ $x=5$' }), 'reconstructed');
    expect(item?.stem).toBe('다음 중 옳은 것은?');
    expect(item?.choices).toEqual([1, 2, 3, 4, 5].map((n) => ({ id: String(n), text: `$x=${n}$` })));
    // Choices without text count as none.
    const empty = sheetItemFromSnapshot(snapshotWith({ prompt: '고르시오. ① 1 ② 2 ③ 3 ④ 4', choices: [{ id: 'a', text: ' ' }] }), 'reconstructed');
    expect(empty?.choices?.map((c) => c.text)).toEqual(['1', '2', '3', '4']);
  });

  it('keeps the prompt whole when the item has choices, or when the marks are not plainly a list of choices', () => {
    const own = sheetItemFromSnapshot(snapshotWith({ prompt: '① 과 ② 를 비교하시오. ① 1 ② 2 ③ 3 ④ 4', choices: FIVE }), 'reconstructed');
    expect(own?.stem).toBe('① 과 ② 를 비교하시오. ① 1 ② 2 ③ 3 ④ 4');
    expect(own?.choices).toEqual(FIVE);
    for (const prompt of ['①과 ②를 비교하여 설명하시오.', '고르시오. ① 1 ③ 3 ② 2 ④ 4', '값은 $a=①$ ② 2 ③ 3 ④ 4']) {
      const whole = sheetItemFromSnapshot(snapshotWith({ prompt }), 'reconstructed');
      expect(whole?.stem).toBe(prompt);
      expect(whole?.choices).toBeUndefined();
    }
  });
});

/* ────────────────────────────────────────────────────────────────────── the renderer ── */

describe('ExamSheet draws a note from its stored lines (contract 3.3-7, 5.9, 6.2)', () => {
  it('is one accessible section named after its heading, as tall as the stored h, never aria-hidden', () => {
    const note = noteOf(FULL);
    const html = sheetMarkup(note);
    expect(html.startsWith('<section class="xs1" aria-label="문제지: 숫자만 바꾸기 · 재구성 문항"')).toBe(true);
    expect(html).toContain(`style="height:${note.layout.h}px"`);
    expect(html).toContain('data-sheet-fit-count="0"');
    expect(html.slice(0, html.indexOf('>'))).not.toContain('aria-hidden');
  });

  it('draws every stored line once, with its stored height, and nothing else as a line', () => {
    for (const item of [FULL, STATEMENTS, WORDS, PLAIN]) {
      const note = noteOf(item);
      const html = sheetMarkup(note);
      const runs = sheetRuns(item, note.layout.cols ?? 1);
      const expected = runs.flatMap((run, i) => note.layout.runs[i].map((_, k) => `${run.id}:${k}`));
      expect(attr(html, 'data-sheet-line')).toEqual(expected);
      const heights = [...html.matchAll(/data-sheet-line="[^"]*" data-sheet-w="(\d+)" style="height:(\d+)px"/g)].map((m) => [Number(m[1]), Number(m[2])]);
      expect(heights).toEqual(note.layout.runs.flatMap((lines) => lines.map(([, w, h]) => [w, h])));
    }
  });

  it('gives every block its height from the stored numbers, top to bottom, adding up to h', () => {
    const note = noteOf(FULL);
    const html = sheetMarkup(note);
    const parts = sheetParts(note.item, note.layout);
    expect(attr(html, 'data-sheet-part')).toEqual(['head', 'stem', 'box', 'fig', 'choices', 'work']);
    expect(parts.map((p) => p.part)).toEqual(['head', 'stem', 'box', 'fig', 'choices', 'work']);
    for (const part of parts) expect(html).toMatch(new RegExp(`data-sheet-part="${part.part}"[^>]* style="height:${part.height}px"`));
    expect(parts.reduce((sum, p) => sum + p.height, 0)).toBe(note.layout.h);
  });

  it('prints the item once: every word of the stem appears exactly once', () => {
    const html = sheetMarkup(noteOf(WORDS));
    for (const word of ['어느', '가게에서', '7400원이다.', '가격을', '구하시오.']) expect(count(html, word), word).toBe(1);
    expect(count(html, '공책과')).toBe(1);
  });

  it('prints the number first and the 배점 last, and nothing for an item without them', () => {
    const html = sheetMarkup(noteOf(PLAIN));
    const stem = html.slice(html.indexOf('data-sheet-part="stem"'), html.indexOf('data-sheet-part="box"'));
    expect(stem.indexOf('>1.<')).toBeGreaterThan(0);
    expect(stem.indexOf('>1.<')).toBeLessThan(stem.indexOf('다음'));
    expect(stem.indexOf('[2점]')).toBeGreaterThan(stem.indexOf('자연수이다.)'));
    expect(sheetMarkup(noteOf(WORDS))).not.toMatch(/\d점\]/);
  });

  it('keeps words apart with a gap of 11 that is never a space glyph, and starts a new line at a forced break', () => {
    const html = sheetLineHtml(sheetUnits('다음 중 가장 큰 수'));
    expect(html).toBe(
      '<span class="xs1-u">다음</span><span class="xs1-g"> </span><span class="xs1-u">중</span><span class="xs1-g"> </span><span class="xs1-u">가장</span><span class="xs1-g"> </span><span class="xs1-u">큰</span><span class="xs1-g"> </span><span class="xs1-u">수</span>',
    );
    const css = readFileSync('src/styles/exam-sheet-v1.css', 'utf8');
    expect(css).toMatch(/\.xs1 \.xs1-g \{\s*font-size: 0;\s*line-height: 0;\s*\}/);
    expect(css).toMatch(/\.xs1 \.xs1-g \+ \.xs1-u \{\s*margin-left: 11px;\s*\}/);
    // PLAIN's stem has a forced break: its second line starts with 「(단,」.
    const note = noteOf(PLAIN);
    const stemUnits = sheetUnits(sheetRuns(PLAIN, note.layout.cols ?? 1)[0].text);
    const second = sheetLineUnits(stemUnits, note.layout.runs[0], 1);
    expect(second[0]).toEqual({ kind: 'unit', parts: [{ text: '(단,' }] });
    expect(sheetMarkup(note)).toContain('data-sheet-line="stem:1"');
  });

  it('puts a display formula on a line of its own, centred and never fitted', () => {
    const html = sheetMarkup(noteOf(STATEMENTS));
    expect(count(html, 'class="xs1-ln is-display"')).toBe(1);
    expect(html).toMatch(/class="xs1-ln is-display" data-sheet-line="stem:\d+"/);
    expect(html).toContain('class="xs1-u is-display"');
  });

  it('draws a <보기> box as a group with ㄱ. ㄴ. ㄷ. and the title hidden from screen readers; conditions with (가) (나)', () => {
    const statements = sheetMarkup(noteOf(STATEMENTS));
    expect(statements).toContain('class="xs1-part xs1-box-part is-titled" data-sheet-part="box"');
    expect(statements).toContain('role="group" aria-label="보기"');
    expect(statements).toContain('<span class="xs1-box-title" aria-hidden="true">&lt;보 기&gt;</span>');
    for (const mark of ['ㄱ.', 'ㄴ.', 'ㄷ.']) expect(statements).toContain(`<span class="xs1-mark xs1-box-mark">${mark}</span>`);
    const conditions = sheetMarkup(noteOf(FULL));
    expect(conditions).toContain('role="group" aria-label="조건"');
    expect(conditions).not.toContain('xs1-box-title');
    for (const mark of ['(가)', '(나)']) expect(conditions).toContain(`<span class="xs1-mark xs1-box-mark">${mark}</span>`);
  });

  it('places the choices by the stored column count: 5 / 3 / 2 / 1', () => {
    const cellW = (cols: 1 | 2 | 3 | 5) => SHEET_V1.choices.markW + SHEET_V1.choices.textW[cols];
    for (const cols of [5, 3, 2, 1] as const) {
      const note = noteOf(FULL, propose(FULL, { cols }));
      const html = sheetMarkup(note);
      expect(html).toContain('<ol class="xs1-part xs1-choices" data-sheet-part="choices" aria-label="선택지"');
      expect(attr(html, 'data-sheet-choice')).toEqual(['0', '1', '2', '3', '4']);
      const rows = sheetParts(FULL, note.layout).find((p) => p.part === 'choices')!.rows!;
      expect(rows.length).toBe(Math.ceil(5 / cols));
      const cells = [...html.matchAll(/data-sheet-choice="(\d)" style="left:([\d.]+)px;top:([\d.]+)(?:px)?;width:([\d.]+)px/g)];
      expect(cells.length).toBe(5);
      for (const [, index, left, top, width] of cells) {
        const i = Number(index);
        const row = Math.floor(i / cols);
        expect(Number(left), `${cols} cols, choice ${i}`).toBeCloseTo(SHEET_V1.sideMargin + (i % cols) * (cellW(cols) + SHEET_V1.choices.colGap), 6);
        expect(Number(top)).toBe(rows.slice(0, row).reduce((sum, h) => sum + h + SHEET_V1.choices.rowGap, 0));
        expect(Number(width)).toBeCloseTo(cellW(cols), 6);
      }
      expect(html).toContain('<span class="xs1-mark xs1-choice-mark">③</span>');
    }
  });

  it('draws the figure in its stored box, centred; keeps the box empty when the gate refuses the spec', () => {
    const fig = { w: 576, h: 512 };
    const ok = sheetMarkup(noteOf(FULL, propose(FULL, { fig })));
    expect(ok).toContain('<div class="xs1-fig-box" style="width:576px;height:512px;margin-left:212px">');
    expect(ok).toMatch(/<div class="xs1-fig-box"[^>]*><figure class="ac-media ac-figure"><img src="data:image\/svg\+xml/);
    expect(gateFigure(BROKEN).ok).toBe(false);
    const broken = { ...FULL, figure: BROKEN as unknown as SheetItem['figure'] };
    const empty = sheetMarkup(noteOf(broken, propose(broken, { fig })));
    expect(empty).toContain('<div class="xs1-fig-box" style="width:576px;height:512px;margin-left:212px"></div>');
    expect(empty).not.toContain('role="alert"');
    // The proposer could not draw it: no box, nothing moves.
    expect(attr(sheetMarkup(noteOf(FULL, propose(FULL, { fig: null }))), 'data-sheet-part')).not.toContain('fig');
  });

  it('prints figure words in a dashed box only when there is no figure', () => {
    const html = sheetMarkup(noteOf(WORDS));
    expect(attr(html, 'data-sheet-part')).toEqual(['head', 'stem', 'figtext', 'work']);
    expect(html).toContain('<p class="xs1-figtext-box">');
    expect(attr(html, 'data-sheet-line').filter((id) => id.startsWith('figtext:'))).toEqual(['figtext:0', 'figtext:1']);
  });

  it('closes the item with the 「풀이」 rule, hidden from screen readers', () => {
    const html = sheetMarkup(noteOf(PLAIN));
    expect(html).toMatch(/data-sheet-part="work" aria-hidden="true" style="height:58px"><span class="xs1-work-rule">풀이<\/span>/);
  });

  it('draws nothing for a note of a version this build does not know', () => {
    expect(sheetMarkup({ ...noteOf(PLAIN), v: 2 })).toBe('');
  });

  it('asks the browser for the faces of every printed word and of the marks it prints itself', () => {
    const text = sheetPrintedText(FULL);
    for (const word of ['숫자만', '삼각형', '[3점]', '①', '(가)', '풀이', '<보 기>']) expect(text).toContain(word);
    expect(text).not.toContain('\\frac');
  });
});

/* ─────────────────────────────────────────────────────────────── marks-only answer control ── */

describe('ExamChoices marksOnly (contract 5.5)', () => {
  const choices = [1, 2, 3, 4, 5].map((n) => ({ id: `c${n}`, text: `${n * 2}개` }));

  it('renders round marks named 「1번」… and none of the choice texts, under the label, with the helper line', () => {
    const html = renderToStaticMarkup(createElement(ExamChoices, { choices, selectedId: 'c2', onSelect: noop, marksOnly: true }));
    for (let n = 1; n <= 5; n += 1) expect(html).toContain(`aria-label="${n}번"`);
    for (const c of choices) expect(html).not.toContain(c.text);
    expect(attr(html, 'data-choice-id')).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    expect(count(html, 'role="radio"')).toBe(5);
    expect(html).toContain('>답 고르기</p>');
    expect(MARKS_ONLY_HELP).toBe('답은 여기서 골라 주세요. 문제지 위에 표시한 것은 필기로만 남아요.');
    const [labelId] = attr(html, 'aria-labelledby');
    const [helpId] = attr(html, 'aria-describedby');
    expect(html).toContain(`id="${labelId}">답 고르기</p>`);
    expect(html).toContain(`id="${helpId}">${MARKS_ONLY_HELP}</p>`);
    expect(html).toMatch(/aria-checked="true" aria-label="2번" data-choice-id="c2" class="exam-mark is-picked"/);
    expect(html).toContain('<span aria-hidden="true">③</span>');
  });

  it('shows the result on the marks and is read-only without a handler', () => {
    const graded = renderToStaticMarkup(createElement(ExamChoices, { choices, selectedId: 'c2', onSelect: noop, correctId: 'c3', wrongId: 'c2', marksOnly: true }));
    expect(graded).toContain('class="exam-mark is-picked is-wrong"');
    expect(graded).toContain('class="exam-mark is-correct"');
    const readOnly = renderToStaticMarkup(createElement(ExamChoices, { choices, marksOnly: true }));
    expect(count(readOnly, 'disabled=""')).toBe(5);
  });

  it('leaves the full-text choices of a blank pad exactly as they were', () => {
    // Hashes of the markup before the sheet (commit d9b16ce).
    expect(sha(renderToStaticMarkup(createElement(ExamChoices, { choices, selectedId: 'c2', onSelect: noop, correctId: 'c3', wrongId: 'c2' })))).toBe(
      '1ab97deb5c169fd1e2431763c0d748164ab710452978d35e1401bf50e44afd35',
    );
    expect(sha(renderToStaticMarkup(createElement(ExamChoices, { choices, disabled: true, label: '답' })))).toBe(
      '6ba179d4f90dbc1e92aea3c69548972d0dba04f1938b1cec857127bbce8a0977',
    );
  });
});

/* ───────────────────────────────────────────────────────────────────────────── the pad ── */

describe('VariantScratchpadCanvas with and without a sheet (contract 1.3–1.5)', () => {
  const STROKE: VariantStroke = { id: 's1', tool: 'pen', color: '#1d56b8', width: 3, points: [{ x: 10, y: 10 }, { x: 40, y: 30 }] };
  const pad = (props: Record<string, unknown>) =>
    renderToStaticMarkup(createElement(VariantScratchpadCanvas, { strokes: [], onChange: noop, ...props } as never));

  it('renders a pad without a sheet byte for byte as before the sheet', () => {
    // Hashes of the markup before the sheet (commit d9b16ce), for four kinds of blank pad.
    expect(sha(pad({}))).toBe('db204975ad962a6f752925eddab17566de33a3ac78ee5f2ef250239f2dc103f7');
    expect(sha(pad({ strokes: [STROKE], readOnly: true, pages: 2 }))).toBe('5a9bc492c2acea2a5b5cf6a322e2827827b17764badd2bd6b808cce62e84000c');
    expect(sha(pad({ strokes: [STROKE], disabled: true, pages: 3, onAddPage: noop, remoteCursors: [{ from: 'a', by: 'teacher', x: 10, y: 20 }] }))).toBe(
      '5b709b38d7533fcbc369fac71c7ea78bbc1b5cb525852f91b42338602b8fb464',
    );
    expect(sha(pad({ strokes: [STROKE], liveMode: true, height: 420, ariaLabel: '라벨', sheet: null }))).toBe(
      'ca9aca93b55d2d098fa02b139268aa3e3557715546d72f1879b1874fa3d7103a',
    );
  });

  it('puts the item under a transparent canvas, in a layer with the view transform and one scale (cssW / 1000)', () => {
    const note = noteOf(FULL);
    const html = pad({ sheet: note, pages: 1, onAddPage: noop, exportName: '7번 재구성 문항 풀이' });
    const pages = sheetStartPages(note.layout.h);
    // 560 px wide on the 640-px stage of a first render, pages of 336 px: true 5:3.
    const cssH = 336 * pages;
    expect(html).toContain('class="atx-pad" data-multipage="true" data-pen-only="false" data-sheet="1"');
    expect(html).toContain(`<div class="atx-pad-surface" style="width:560px;height:${cssH}px"><div class="atx-pad-sheet" style="width:560px;height:${cssH}px">`);
    expect(html).toContain(`<div class="atx-pad-sheet-paper" style="width:560px;height:${cssH}px;transform:translate(0px, 0px) scale(1)">`);
    expect(html).toContain('<div class="atx-pad-sheet-content" style="width:1000px;transform:scale(0.56)"><section class="xs1"');
    expect(html.indexOf('class="atx-pad-sheet"')).toBeLessThan(html.indexOf('<canvas'));
    expect(html).toMatch(new RegExp(`<canvas[^>]* data-zoom="100" data-unit-px="0.56" data-pan-x="0" data-pan-y="0" data-pages="${pages}" style="width:560px;height:${cssH}px"`));
    expect(html).toContain(`<span class="atx-pad-page-info">종이 ${pages}쪽</span>`);
  });

  it('keeps the tools in a top strip above the paper and adds 「그림으로 저장」 after fullscreen', () => {
    const html = pad({ sheet: noteOf(FULL), onAddPage: noop });
    expect(html).toContain('<div class="atx-pad-stage"><div class="atx-pad-top"><div class="atx-pad-toolbar"');
    expect(html.indexOf('atx-pad-top')).toBeLessThan(html.indexOf('atx-pad-scroll'));
    expect(count(html, 'class="atx-pad-toolbar"')).toBe(1);
    const fullscreen = html.indexOf('aria-label="전체 화면"');
    const save = html.indexOf('aria-label="문제와 풀이를 그림으로 저장" title="그림으로 저장"');
    expect(fullscreen).toBeGreaterThan(0);
    expect(save).toBeGreaterThan(fullscreen);
    expect(pad({})).not.toContain('그림으로 저장');
  });

  it('keeps sheet, zoom, paper, fullscreen and the picture in a read-only pad, without the pen tools', () => {
    const html = pad({ sheet: noteOf(FULL), readOnly: true, strokes: [STROKE] });
    expect(html).toContain('<div class="atx-pad-top"></div>');
    expect(html).not.toContain('atx-pad-toolbar');
    expect(html).toContain('그림으로 저장');
    expect(html).toContain('aria-label="확대/축소"');
    expect(html).toContain('section class="xs1"');
  });

  it('ignores the height prop and starts on blank paper whatever was remembered', () => {
    const html = pad({ sheet: noteOf(PLAIN), height: 200 });
    expect(html).not.toContain('height:200px');
    expect(html).toMatch(/aria-checked="true" aria-label="백지"/);
    expect(html).toMatch(/aria-checked="false" aria-label="모눈"/);
  });

  it('gives the pad at least the pages its item and working room need, and never more than 20', () => {
    const note = noteOf(FULL);
    const start = sheetStartPages(note.layout.h);
    expect(attr(pad({ sheet: note, pages: 1 }), 'data-pages')).toEqual([String(start)]);
    expect(attr(pad({ sheet: note, pages: start + 2 }), 'data-pages')).toEqual([String(start + 2)]);
    expect(attr(pad({ sheet: note, pages: 40 }), 'data-pages')).toEqual(['20']);
  });
});

/* ──────────────────────────────────────────────────────────────────── the R practice pad ── */

describe('usePracticeSheet (contract 4.5)', () => {
  const PEN: VariantStroke = { id: 'p1', tool: 'pen', color: '#111', width: 3, points: [{ x: 100, y: 900 }] };
  const item = PLAIN;
  const hash = sheetItemHash(item);
  const draft = noteOf(item);
  const start = sheetStartPages(draft.layout.h);
  const practice = (patch: Partial<Parameters<typeof resolvePracticePaper>[0]> = {}): PracticePaper =>
    resolvePracticePaper({ sourceHash: hash, frozen: null, hasInk: false, pages: undefined, draft, ...patch });

  it('freezes the draft with the first stroke, in one update with its pages', () => {
    const paper = practice();
    expect(paper).toMatchObject({ mode: 'sheet', sheet: draft, canWrite: true, changed: false, pages: start });
    expect(paper.commit([PEN])).toEqual({ strokes: [PEN], sheet: draft, pages: start });
    expect(paper.commit([])).toEqual({ strokes: [] });
  });

  it('keeps a frozen record; emptied, the record is dropped and the pad is a draft again', () => {
    const paper = practice({ frozen: draft, hasInk: true, pages: start + 1, draft: undefined });
    expect(paper).toMatchObject({ mode: 'sheet', sheet: draft, canWrite: true, pages: start + 1, changed: false });
    expect(paper.commit([PEN])).toEqual({ strokes: [PEN] });
    const emptied = paper.commit([]);
    expect(emptied).toEqual({ strokes: [], sheet: undefined, pages: undefined });
    expect(Object.keys(emptied).sort()).toEqual(['pages', 'sheet', 'strokes']);
  });

  it('leaves ink written before the release on blank paper: no record, no pages, no 「종이 추가」', () => {
    const paper = practice({ hasInk: true });
    expect(paper).toMatchObject({ mode: 'blank', sheet: null, canWrite: true, pages: undefined });
    expect(paper.commit([PEN])).toEqual({ strokes: [PEN] });
    expect(paper.addPage()).toEqual({});
  });

  it('says the item changed after freezing, and 「새 종이로 바꾸기」 clears the strokes and the record', () => {
    const paper = practice({ frozen: draft, hasInk: true, sourceHash: sheetItemHash({ ...item, stem: `${item.stem} 고침` }) });
    expect(paper.changed).toBe(true);
    expect(paper.sheet).toBe(draft);
    expect(paper.reset()).toEqual({ strokes: [], sheet: undefined, pages: undefined });
  });

  it('waits while the draft is measured, and gives blank paper to an item that cannot have a sheet', () => {
    expect(practice({ draft: undefined })).toMatchObject({ mode: 'preparing', sheet: null, canWrite: false });
    expect(practice({ draft: null })).toMatchObject({ mode: 'blank', sheet: null, canWrite: true, pages: undefined });
    expect(practice({ sourceHash: null, draft: undefined })).toMatchObject({ mode: 'blank', canWrite: true });
  });

  it('adds pages one at a time up to 20, and keeps pages added before the first stroke', () => {
    expect(practice({ frozen: draft, hasInk: true, pages: 19 }).addPage()).toEqual({ pages: 20 });
    expect(practice({ frozen: draft, hasInk: true, pages: 20 }).addPage()).toEqual({ pages: 20 });
    const added = practice({ pages: start + 2 });
    expect(added.pages).toBe(start + 2);
    expect(added.commit([PEN])).toEqual({ strokes: [PEN], sheet: draft, pages: start + 2 });
    expect(practice({ pages: 'junk' }).pages).toBe(start);
  });

  it('asks for a refresh on a record of a version this build cannot draw', () => {
    const paper = practice({ frozen: { ...draft, v: 2 }, hasInk: true });
    expect(paper).toMatchObject({ mode: 'reload', sheet: null, canWrite: false, pages: undefined });
  });

  it('reads the attempt in a component: frozen record, old ink, and a draft still to be measured', () => {
    let seen: PracticePaper | null = null;
    const Probe = (props: { attempt: Parameters<typeof usePracticeSheet>[1] }) => {
      seen = usePracticeSheet(item, props.attempt);
      return null;
    };
    renderToStaticMarkup(createElement(Probe, { attempt: { strokes: [PEN], sheet: JSON.parse(JSON.stringify(draft)), pages: undefined } }));
    expect(seen).toMatchObject({ mode: 'sheet', canWrite: true, pages: start });
    expect(seen!.sheet).toEqual(draft);
    renderToStaticMarkup(createElement(Probe, { attempt: { strokes: [PEN] } }));
    expect(seen).toMatchObject({ mode: 'blank', pages: undefined });
    renderToStaticMarkup(createElement(Probe, { attempt: { strokes: [] } }));
    expect(seen).toMatchObject({ mode: 'preparing', canWrite: false });
    // A record that is not a note is not drawn: with ink it is blank paper.
    renderToStaticMarkup(createElement(Probe, { attempt: { strokes: [PEN], sheet: { v: 1, hash: 'nope' } as never } }));
    expect(seen).toMatchObject({ mode: 'blank' });
  });
});

/* ──────────────────────────────────────────────────────────────────────────── live pads ── */

describe('useLivePadSheet (contract 4.2–4.4, 6.2)', () => {
  const note = noteOf(FULL);
  const live = (patch: Partial<LivePadInput> = {}): PadPaper =>
    resolveLivePadPaper({
      hasState: true,
      status: 'live',
      fromFallback: false,
      roomSheet: null,
      unreadable: false,
      sheetState: 'blank',
      refusal: null,
      sourceHash: note.hash,
      draft: undefined,
      ...patch,
    });

  it("shows the placeholder before the first hello, and today's pad without ink when the connection ended first", () => {
    expect(live({ hasState: false, status: 'connecting', sheetState: 'unknown' })).toEqual({ mode: 'loading', sheet: null, canWrite: false, changed: false });
    expect(live({ hasState: false, status: 'closed', sheetState: 'unknown' })).toEqual({ mode: 'blank', sheet: null, canWrite: false, changed: false });
  });

  it("draws the room's sheet and writes on it while the socket has state and the receipt is open", () => {
    expect(live({ roomSheet: note, sheetState: 'sheet' })).toEqual({ mode: 'sheet', sheet: note, canWrite: true, changed: false });
    expect(live({ roomSheet: note, sheetState: 'sheet', status: 'reconnecting' }).canWrite).toBe(true);
    expect(live({ roomSheet: note, sheetState: 'sheet', status: 'closed' }).canWrite).toBe(false);
    expect(live({ roomSheet: note, sheetState: 'sheet', sourceHash: 'ffffffffffffffff' }).changed).toBe(true);
    expect(live({ roomSheet: note, sheetState: 'sheet', sourceHash: undefined }).changed).toBe(false);
  });

  it('asks for a refresh for a sheet of another version, or one that did not arrive readable', () => {
    const reload = { mode: 'reload', sheet: null, canWrite: false, changed: false };
    expect(live({ roomSheet: { ...note, v: 2 }, sheetState: 'sheet' })).toEqual(reload);
    expect(live({ unreadable: true, sheetState: 'sheet' })).toEqual(reload);
    expect(live({ sheetState: 'sheet' })).toEqual(reload);
  });

  it("keeps today's pad for a note that is blank paper, or after the room refused", () => {
    expect(live({ sheetState: 'blank' })).toEqual({ mode: 'blank', sheet: null, canWrite: true, changed: false });
    expect(live({ sheetState: 'open', refusal: 'mismatch' })).toMatchObject({ mode: 'blank', canWrite: true });
    expect(live({ sheetState: 'blank', status: 'closed' })).toMatchObject({ mode: 'blank', canWrite: false });
  });

  it('prepares an open note: no ink until the room answers, the draft once it is measured', () => {
    expect(live({ sheetState: 'open', draft: undefined })).toEqual({ mode: 'preparing', sheet: null, canWrite: false, changed: false });
    expect(live({ sheetState: 'open', draft: note })).toEqual({ mode: 'preparing', sheet: note, canWrite: false, changed: false });
    expect(live({ sheetState: 'open', sourceHash: undefined })).toMatchObject({ mode: 'preparing', canWrite: false });
  });

  it("gives an open note today's pad when this client cannot propose: no item, or an item too tall for a sheet", () => {
    expect(live({ sheetState: 'open', sourceHash: null })).toMatchObject({ mode: 'blank', canWrite: true });
    expect(live({ sheetState: 'open', draft: null })).toMatchObject({ mode: 'blank', canWrite: true });
  });

  it("reads the teacher's workspace while the socket has no state: a sheet waits for the socket, blank paper does not", () => {
    expect(live({ hasState: false, fromFallback: true, roomSheet: note, sheetState: 'sheet' })).toEqual({ mode: 'sheet', sheet: note, canWrite: false, changed: false });
    // Blank paper stays blank: written on as today, the ops waiting for the socket.
    expect(live({ hasState: false, fromFallback: true, sheetState: 'blank', status: 'connecting' })).toMatchObject({ mode: 'blank', canWrite: true });
    expect(live({ hasState: false, fromFallback: true, sheetState: 'blank', status: 'closed' })).toMatchObject({ mode: 'blank', canWrite: false });
    expect(live({ hasState: false, fromFallback: true, sheetState: 'open', status: 'connecting' })).toMatchObject({ mode: 'loading' });
    expect(live({ hasState: false, fromFallback: true, sheetState: 'open', status: 'closed' })).toMatchObject({ mode: 'blank', canWrite: false });
  });

  it("reads the socket's sheet in a component, rebuilt from known keys only", () => {
    const received = { ...JSON.parse(JSON.stringify(note)), secret: 'x', item: { ...note.item, answer: 'SECRET' } };
    const api = {
      state: { items: {}, revealAnswers: false },
      status: 'live',
      sheetOf: () => received,
      sheetStateOf: () => 'sheet',
      sheetRefusalOf: () => null,
      proposeSheet: noop,
    } as unknown as LiveSolutionApi;
    let seen: PadPaper | null = null;
    const Probe = () => {
      seen = useLivePadSheet(api, 'reconstructed', FULL);
      return null;
    };
    renderToStaticMarkup(createElement(Probe));
    expect(seen).toMatchObject({ mode: 'sheet', canWrite: true, changed: false });
    expect(seen!.sheet).toEqual(note);
    expect(JSON.stringify(seen!.sheet)).not.toContain('SECRET');
    // The same note read again is the same object, so the pad that draws it is not drawn again.
    const first = seen!.sheet;
    renderToStaticMarkup(createElement(Probe));
    expect(seen!.sheet).toBe(first);
    const again = { ...api, sheetOf: () => first } as unknown as LiveSolutionApi;
    const Again = () => {
      seen = useLivePadSheet(again, 'reconstructed', FULL);
      return null;
    };
    renderToStaticMarkup(createElement(Again));
    expect(seen!.sheet).toBe(first);
    // Before the first hello the teacher's workspace is read; an open note waits for the socket.
    const waiting = { ...api, state: null, status: 'connecting' } as unknown as LiveSolutionApi;
    const Teacher = (props: { fallback: Record<string, unknown> }) => {
      seen = useLivePadSheet(waiting, 'reconstructed', undefined, { fallbackState: props.fallback as never });
      return null;
    };
    renderToStaticMarkup(createElement(Teacher, { fallback: { items: {}, revealAnswers: false, sheets: { reconstructed: note } } }));
    expect(seen).toMatchObject({ mode: 'sheet', canWrite: false });
    renderToStaticMarkup(createElement(Teacher, { fallback: { items: {}, revealAnswers: false, sheetOpen: ['reconstructed'] } }));
    expect(seen).toMatchObject({ mode: 'loading' });
  });
});

/* ──────────────────────────────────────────────────────────────────────── the picture ── */

describe('「그림으로 저장」 (contract 5.8)', () => {
  const note = noteOf(FULL);
  const pen = (y: number, width = 3): VariantStroke => ({ id: `p${y}`, tool: 'pen', color: '#c00', width, points: [{ x: 10, y: 10 }, { x: 20, y }] });

  it('runs from the top of the paper to the item or the lowest ink, plus 60, never past the paper', () => {
    const pages = sheetStartPages(note.layout.h);
    expect(sheetPngSize(note, [], pages).height).toBe(note.layout.h + 60);
    expect(sheetPngSize(note, [pen(note.layout.h + 300)], pages).height).toBe(Math.ceil(note.layout.h + 300 + 1.5 + 60));
    expect(sheetPngSize(note, [pen(pages * 600 - 1)], pages).height).toBe(pages * 600);
  });

  it("is 2000 px wide whenever that fits a phone's canvas, and smaller only for a very long picture", () => {
    expect(sheetPngSize(note, [], 3).scale).toBe(2);
    const long = sheetPngSize(note, [pen(11_500)], 20);
    expect(long.height).toBe(11_562);
    expect(long.scale).toBeCloseTo(Math.sqrt(14_000_000 / (1000 * 11_562)), 9);
    expect(1000 * long.scale * long.height * long.scale).toBeLessThanOrEqual(14_000_001);
  });

  it('counts the reach of a stroke below its points, and the wider highlighters of old pads', () => {
    expect(lowestInk([])).toBe(0);
    expect(lowestInk([pen(500, 4)])).toBe(502);
    expect(lowestInk([{ ...pen(500, 10), tool: 'highlighter' }])).toBe(521);
    expect(lowestInk([{ ...pen(500, 10), tool: 'text' }])).toBe(500);
  });
});

describe("html2canvas's baseline probe is inline while a picture is drawn (the sheet's and the receipt's PNG)", () => {
  it('adds the rule for one drawing and takes it away after, also when the drawing fails', async () => {
    type FakeStyle = { textContent: string; attrs: Record<string, string>; removed: boolean; setAttribute: (k: string, v: string) => void; remove: () => void };
    const appended: FakeStyle[] = [];
    vi.stubGlobal('document', {
      head: { appendChild: (el: FakeStyle) => appended.push(el) },
      createElement: (): FakeStyle => ({
        textContent: '',
        attrs: {},
        removed: false,
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        remove() {
          this.removed = true;
        },
      }),
    });
    try {
      let during: string[] = [];
      const result = await withHtml2canvasBaseline(async () => {
        during = appended.filter((el) => !el.removed).map((el) => el.textContent);
        return 'picture';
      });
      expect(result).toBe('picture');
      expect(during).toEqual([`${HTML2CANVAS_PROBE_SELECTOR} { display: inline !important; }`]);
      expect(appended.map((el) => el.removed)).toEqual([true]);
      await expect(withHtml2canvasBaseline(() => Promise.reject(new Error('canvas too large')))).rejects.toThrow('canvas too large');
      expect(appended.map((el) => el.removed)).toEqual([true, true]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('targets the probe exactly as the installed html2canvas builds it, in the page itself', () => {
    const require = createRequire(import.meta.url);
    const pkg = require('html2canvas/package.json') as { module: string; main: string };
    for (const entry of [pkg.module, pkg.main]) {
      const source = readFileSync(require.resolve(`html2canvas/${entry}`), 'utf8');
      for (const line of [
        "container.style.visibility = 'hidden';",
        "container.style.whiteSpace = 'nowrap';",
        'body.appendChild(container);',
        'img.width = 1;',
        'img.height = 1;',
        "img.style.verticalAlign = 'baseline';",
        'var baseline = img.offsetTop - span.offsetTop + 2;',
        // The probe goes into the page's own document, where the app's reset applies, not into html2canvas's copy.
        'new FontMetrics(document)',
      ]) {
        expect(source, `${entry}: ${line}`).toContain(line);
      }
    }
    expect(HTML2CANVAS_PROBE_SELECTOR).toBe('body > div[style*="visibility: hidden"][style*="white-space: nowrap"] > img[width="1"][height="1"]');
  });

  it('wraps every html2canvas call of the app, the receipt window and the sheet alike', () => {
    const files = (readdirSync('src', { recursive: true }) as string[]).filter((file) => /\.(ts|tsx)$/.test(file)).map((file) => `src/${file.split('\\').join('/')}`);
    const calling = files.filter((file) => /\bhtml2canvas\(/.test(readFileSync(file, 'utf8'))).sort();
    expect(calling).toEqual(['src/components/ReceiptModal.tsx', 'src/lib/sheet/exportPng.ts']);
    for (const file of calling) {
      const source = readFileSync(file, 'utf8');
      const calls = source.match(/\bhtml2canvas\(/g)?.length ?? 0;
      const wrapped = source.match(/withHtml2canvasBaseline\(\(\) =>\s*html2canvas\(/g)?.length ?? 0;
      expect(wrapped, file).toBe(calls);
    }
  });
});
