/**
 * The student's receipt page with the item printed on the pad's paper (SHEET-CONTRACT 5.1, 5.5, 5.7, 5.9, 5.10;
 * tests listed in 7.1): the receipt leaves out the item of a slot whose pad prints it, the pad shows the sheet
 * without the 「문제 보기」 header and answers with marks only, the waiting states say what they say, and blank
 * paper is today's screen.
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PAPER_PLACEHOLDER_ITEM_MS, paperIsPlaceholder, receiptLeavesItemOut } from '../src/components/PublicReceiptPage.tsx';
import { ReceiptPaperContent } from '../src/components/ReceiptModal.tsx';
import { MARKS_ONLY_HELP } from '../src/components/exam/ExamItem.tsx';
import {
  STUDENT_SHEET_TEXT,
  StudentSolutionPad,
  isSheetLayoutMode,
  type StudentSolutionPadProps,
} from '../src/components/live/StudentSolutionPad.tsx';
import { emptyItemState, type LiveItemKey } from '../src/lib/live/protocol.ts';
import type { LiveSolutionApi } from '../src/lib/live/useLiveSolution.ts';
import { sheetItemFromSnapshot, sheetItemHash } from '../src/lib/sheet/item.ts';
import { SHEET_VERSION, type SheetItem, type SheetLayout, type SheetNote } from '../src/lib/sheet/types.ts';
import type { PadPaper } from '../src/lib/sheet/usePadSheet.ts';
import {
  breakSheetLines,
  sanitizeSheetNote,
  sheetChoiceCols,
  sheetHeight,
  sheetRuns,
  sheetUnits,
  toSheetLine,
  type SheetUnit,
} from '../src/lib/sheet/v1.ts';
import type { ReceiptSnapshot } from '../src/types/domain.ts';
import { pickStudentSafeSnapshot } from '../worker/routes/receipts.ts';

const noop = () => undefined;
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
/** The page's text without tags: the sheet draws each word as its own block, joined by gap blocks. */
const textOf = (html: string) => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
/** How many times a phrase is printed on the page. */
const printed = (html: string, phrase: string) => count(textOf(html), phrase);

/* ─────────────────────────────────────────────────────────────────────────── fixtures ── */

const VARIANT_STEM = '다음 조건을 만족시킬 때, 자연수 $n$의 값은?';
const CORE_STEM = '어느 직각삼각형의 빗변의 길이를 구하시오.';
const HINT = '두 조건을 차례로 써 보세요.';
const CHOICE_TEXTS = ['12', '14', '16', '18', '20'];

const snapshot = (over: Partial<ReceiptSnapshot> = {}): ReceiptSnapshot => ({
  serialNo: 'R-77',
  stage: 'reflect',
  issuedAt: '2026-12-11',
  studentLabel: '7번',
  unitLabel: '중2 일차방정식',
  title: '질문 영수증',
  badgeText: 'S · 메타인지 성찰',
  badgeColor: '#1d56b8',
  problemText: CORE_STEM,
  reconstructedItem: {
    title: '조건',
    difficultyLabel: '심화 응용 문제',
    originalProblem: '처음 받은 문제의 문장',
    prompt: VARIANT_STEM,
    box: { kind: 'conditions', items: ['$n$은 짝수이다.', '$n$은 $10$보다 크다.'] },
    choices: CHOICE_TEXTS.map((text, i) => ({ id: String(i + 1), text })),
    hint: HINT,
  },
  totalCount: 1,
  totalLabel: '문항',
  ...over,
});

/** A stand-in for the browser's measuring (measureSheet is browser-only): widths from the text, lines by the v1 rule. */
function layoutOf(item: SheetItem): SheetLayout {
  const widthOf = (unit: SheetUnit): number =>
    unit.kind === 'display' ? 300 : unit.kind === 'br' ? 0 : unit.parts.reduce((w, p) => w + ('math' in p ? 18 * p.math.length : 32 * p.text.length), 0);
  const lineWidth = (units: SheetUnit[]) => units.reduce((w, u) => w + widthOf(u), 0) + 11 * Math.max(0, units.length - 1);
  const oneLine = (text: string) => lineWidth(sheetUnits(text).filter((u) => u.kind !== 'br'));
  const cols = item.choices?.length ? sheetChoiceCols(Math.max(...item.choices.map((c) => oneLine(c.text)))) : undefined;
  const runs = sheetRuns(item, cols ?? 1).map((run) => {
    const units = sheetUnits(run.text);
    const starts = breakSheetLines(units, units.map(widthOf), run.width);
    return starts.map((start, k) => {
      const drawn = units.slice(start, starts[k + 1] ?? units.length).filter((u) => u.kind !== 'br');
      return toSheetLine(start, lineWidth(drawn), 58, run.width);
    });
  });
  const rest = { runs, ...(cols ? { cols } : {}) };
  return { h: sheetHeight(item, rest), ...rest };
}

function noteOf(item: SheetItem | null): SheetNote {
  if (!item) throw new Error('fixture has no item');
  const note = sanitizeSheetNote({ v: SHEET_VERSION, hash: sheetItemHash(item), item, layout: layoutOf(item) });
  if (!note) throw new Error('fixture is not a note');
  return note;
}

const VARIANT_NOTE = noteOf(sheetItemFromSnapshot(snapshot(), 'reconstructed'));
const CORE_NOTE = noteOf(sheetItemFromSnapshot(snapshot(), 'problem'));

const paperOf = (mode: PadPaper['mode'], sheet: SheetNote | null = null, over: Partial<PadPaper> = {}): PadPaper => ({
  mode,
  sheet,
  canWrite: mode === 'sheet' || mode === 'blank',
  changed: false,
  ...over,
});

function fakeLive(over: Partial<LiveSolutionApi> = {}): LiveSolutionApi {
  return {
    role: 'student',
    status: 'live',
    state: { items: {}, revealAnswers: false },
    presence: { teachers: 0, students: 1 },
    cursors: [],
    lastError: null,
    strokesOf: () => [],
    pagesOf: () => 1,
    itemOf: () => emptyItemState(),
    commitStrokes: noop,
    addPage: noop,
    isEditable: () => true,
    moveCursor: noop,
    hideCursor: noop,
    setAnswer: noop,
    submit: noop,
    isSubmitPending: () => false,
    setVerdict: noop,
    setReveal: noop,
    sheetOf: () => null,
    sheetStateOf: () => 'unknown',
    proposeSheet: noop,
    sheetRefusalOf: () => null,
    ...over,
  };
}

/** The props PublicReceiptPage gives the pad of a slot, for this receipt. */
function padProps(item: LiveItemKey, snap: ReceiptSnapshot = snapshot()): StudentSolutionPadProps {
  const r = snap.reconstructedItem;
  return {
    item,
    live: fakeLive(),
    choices: item === 'reconstructed' ? r?.choices : undefined,
    problemText: item === 'problem' ? snap.problemText : r?.prompt,
    problemHeading: item === 'problem' ? '핵심 문제' : r?.difficultyLabel ? `${r.difficultyLabel} · 재구성 문항` : '재구성 문항',
    problemFigure: item === 'reconstructed' ? r?.figure : snap.problemFigure,
    problemFigureText: item === 'reconstructed' ? r?.figureText : snap.problemFigureText,
    problemBox: item === 'reconstructed' ? r?.box : undefined,
    problemPoints: item === 'reconstructed' ? r?.points : undefined,
    problemHint: item === 'reconstructed' ? r?.hint : undefined,
    docked: true,
  };
}

const pad = (props: StudentSolutionPadProps) => renderToStaticMarkup(createElement(StudentSolutionPad, props));

const paperHtml = (snap: ReceiptSnapshot, opts: { pads?: boolean; sheetSlots?: Partial<Record<LiveItemKey, boolean>>; papers?: Partial<Record<LiveItemKey, PadPaper>> } = {}) =>
  renderToStaticMarkup(
    createElement(ReceiptPaperContent, {
      snapshot: snap,
      hasLivePad: Boolean(opts.pads),
      ...(opts.sheetSlots ? { sheetSlots: opts.sheetSlots } : {}),
      ...(opts.pads
        ? { renderItemPad: (item: LiveItemKey) => createElement(StudentSolutionPad, { ...padProps(item, snap), paper: opts.papers?.[item] }) }
        : {}),
    }),
  );

/** The markup of the answer bar alone. */
const answerBar = (html: string) => html.slice(html.indexOf('sr-answer-bar'));

/* ──────────────────────────────────────────────────────────────────── the receipt paper ── */

describe('ReceiptPaperContent with sheetSlots (5.1, 5.7)', () => {
  it('leaves out the exam item of a sheet slot and keeps its section label, the 「처음 문제」 line, the hint and the pad', () => {
    const html = paperHtml(snapshot(), { pads: true, sheetSlots: { reconstructed: true }, papers: { reconstructed: paperOf('sheet', VARIANT_NOTE) } });
    // The variant's stem is printed once: on the sheet, not in the receipt.
    expect(printed(html, '다음 조건을 만족시킬 때')).toBe(1);
    expect(html).toContain('aria-label="문제지: 심화 응용 문제 · 재구성 문항"');
    expect(html).not.toMatch(/<section class="exam-item[^"]*receipt-exam"[^>]*aria-label="재구성 문항"/);
    expect(html).toContain('심화 응용 문제 · 혼자 끝까지 풀어 볼까요?');
    expect(html).toContain('처음 문제: ');
    expect(html).toContain('<strong>실마리:</strong>');
    expect(count(html, HINT)).toBe(1); // the hint stays above the pad and is never printed on the sheet
    expect(html).toContain('data-live-item="reconstructed"');
    // The core problem keeps its exam item (its pad is blank paper here).
    expect(html).toMatch(/<section class="exam-item is-compact receipt-exam" aria-label="핵심 문제">/);
  });

  it('leaves out the core problem of a sheet slot, keeping 「핵심 문제」 and the pad', () => {
    const html = paperHtml(snapshot(), { pads: true, sheetSlots: { problem: true }, papers: { problem: paperOf('sheet', CORE_NOTE) } });
    expect(printed(html, '빗변의 길이를 구하시오')).toBe(1);
    expect(html).not.toMatch(/<section class="exam-item is-compact receipt-exam" aria-label="핵심 문제">/);
    expect(html).toContain('<div class="receipt-sec">핵심 문제</div>');
    expect(html).toContain('aria-label="문제지: 핵심 문제"');
    // The other slot's item is still printed in the receipt.
    expect(html).toMatch(/aria-label="재구성 문항"/);
  });

  it('is today’s receipt without sheetSlots, with an empty one, and where a slot has no pad to print it', () => {
    const snap = snapshot();
    const today = paperHtml(snap);
    expect(paperHtml(snap, { sheetSlots: {} })).toBe(today);
    expect(paperHtml(snap, { sheetSlots: { problem: false, reconstructed: false } })).toBe(today);
    // A slot named without a pad keeps its item: it can never vanish from the page.
    expect(paperHtml(snap, { sheetSlots: { problem: true, reconstructed: true } })).toBe(today);
    // The issuing window prints the item with its choices, as today.
    expect(today).toContain('<ol class="exam-choices');
    for (const text of CHOICE_TEXTS) expect(today).toContain(text);
    expect(printed(today, '다음 조건을 만족시킬 때')).toBe(1);
    expect(printed(today, '빗변의 길이를 구하시오')).toBe(1);
    // With pads and nothing on sheets, the page is the one before this release too.
    const papers = { problem: paperOf('blank'), reconstructed: paperOf('blank') };
    expect(paperHtml(snap, { pads: true, sheetSlots: {}, papers })).toBe(paperHtml(snap, { pads: true }));
  });
});

/* ─────────────────────────────────────────────────────────────────────────── the pad ── */

describe('StudentSolutionPad on a sheet (5.1, 5.5, 5.9)', () => {
  it('draws the sheet without the 「문제 보기」 header, the item once, and the canvas as an image with its label', () => {
    const html = pad({ ...padProps('reconstructed'), paper: paperOf('sheet', VARIANT_NOTE) });
    expect(html).not.toContain('data-problem-dock');
    expect(html).not.toContain('문제 보기');
    expect(html).toContain('data-sheet="1"');
    expect(html).toContain('class="sr-sheet-pad"');
    expect(html).toContain('has-sheet-pad');
    expect(html).toContain('data-paper="sheet"');
    expect(printed(html, '다음 조건을 만족시킬 때')).toBe(1);
    expect(html).toMatch(/<section[^>]*class="xs1"[^>]*aria-label="문제지: 심화 응용 문제 · 재구성 문항"/);
    // The sheet layer comes before the canvas, which keeps role="img" and its label.
    expect(html.indexOf('class="xs1"')).toBeLessThan(html.indexOf('<canvas'));
    expect(html).toMatch(/<canvas[^>]*role="img"[^>]*aria-label="재구성 문항 풀이 메모장 캔버스"/);
    expect(html).toContain('풀이 메모장');
    expect(html).not.toContain(HINT);
    expect(html).not.toMatch(/data-disabled/);
  });

  it('answers with marks only: radios 「1번」…「5번」 under 「답 고르기」 with the helper line, and no choice text', () => {
    const html = pad({ ...padProps('reconstructed'), paper: paperOf('sheet', VARIANT_NOTE) });
    const bar = answerBar(html);
    expect(bar).toContain('<p class="exam-marks-label"');
    expect(bar).toContain(`>${STUDENT_SHEET_TEXT.answerLabel}</p>`);
    expect(bar).toContain(MARKS_ONLY_HELP);
    expect(bar).toMatch(/role="radiogroup" aria-labelledby="[^"]+" aria-describedby="[^"]+"/);
    for (let n = 1; n <= 5; n += 1) expect(count(bar, `role="radio" aria-checked="false" aria-label="${n}번"`)).toBe(1);
    expect(count(bar, 'role="radio"')).toBe(5);
    expect(bar).not.toContain('exam-choice-text');
    expect(bar).not.toContain('정답 선택');
    expect(bar).toMatch(/aria-label="제출"|>제출</);
    // The choice texts are on the paper only.
    for (const text of CHOICE_TEXTS) expect(count(html, `<span class="xs1-u">${text}</span>`)).toBe(1);
    expect(count(html, 'data-sheet-choice=')).toBe(5);
  });

  it('records the printed choices: the marks carry the sheet’s ids, not the receipt’s list', () => {
    const renamed = padProps('reconstructed');
    renamed.choices = CHOICE_TEXTS.map((text, i) => ({ id: `other-${i}`, text }));
    const bar = answerBar(pad({ ...renamed, paper: paperOf('sheet', VARIANT_NOTE) }));
    expect(VARIANT_NOTE.item.choices?.map((c) => c.id)).toEqual(['1', '2', '3', '4', '5']);
    for (const id of ['1', '2', '3', '4', '5']) expect(bar).toContain(`data-choice-id="${id}"`);
    expect(bar).not.toContain('other-');
    // A selected answer shows as the picked mark.
    const picked = pad({
      ...padProps('reconstructed'),
      live: fakeLive({ itemOf: () => ({ ...emptyItemState(), answer: { choiceId: '3' } }) }),
      paper: paperOf('sheet', VARIANT_NOTE),
    });
    expect(answerBar(picked)).toContain('aria-checked="true" aria-label="3번"');
  });

  it('gives the core problem marks only when its sheet prints choices split off a photo-read stem, and a text answer otherwise', () => {
    const photo = snapshot({ problemText: '다음 중 가장 큰 수는?\n① 1\n② 2\n③ 3\n④ 4\n⑤ 5' });
    const photoNote = noteOf(sheetItemFromSnapshot(photo, 'problem'));
    expect(photoNote.item.choices).toHaveLength(5);
    const withMarks = answerBar(pad({ ...padProps('problem', photo), paper: paperOf('sheet', photoNote) }));
    expect(count(withMarks, 'role="radio"')).toBe(5);
    expect(withMarks).not.toContain('sr-answer-input');
    const textOnly = answerBar(pad({ ...padProps('problem'), paper: paperOf('sheet', CORE_NOTE) }));
    expect(CORE_NOTE.item.choices ?? []).toHaveLength(0);
    expect(textOnly).toContain('class="sr-answer-input"');
    expect(textOnly).toContain('답 입력 (비워 두고 풀이만 제출 가능)');
    expect(textOnly).not.toContain('role="radio"');
  });

  it('is today’s pad on blank paper: the same markup as without a paper, with the header and full-text choices', () => {
    for (const item of ['reconstructed', 'problem'] as const) {
      const today = pad(padProps(item));
      expect(pad({ ...padProps(item), paper: paperOf('blank') })).toBe(today);
      expect(pad({ ...padProps(item), paper: paperOf('blank'), onBodyShownChange: noop })).toBe(today);
      expect(today).toContain(`data-problem-dock="${item}"`);
      expect(today).toContain('문제 보기');
      expect(today).not.toContain('data-sheet');
      expect(today).not.toContain('has-sheet-pad');
      expect(today).not.toContain('sr-sheet-pad');
      expect(today).not.toContain('data-paper');
    }
    const choicesToday = answerBar(pad(padProps('reconstructed')));
    expect(choicesToday).toContain('정답 선택');
    for (const text of CHOICE_TEXTS) expect(choicesToday).toContain(text);
    // Blank paper that may not be written on (a closed receipt) is today's disabled pad.
    const closed = fakeLive({ status: 'closed' });
    expect(pad({ ...padProps('reconstructed'), live: closed, paper: { ...paperOf('blank'), canWrite: false } })).toBe(
      pad({ ...padProps('reconstructed'), live: closed }),
    );
  });
});

/* ────────────────────────────────────────────────────────────── waiting and other states ── */

describe('StudentSolutionPad while the paper is decided (5.10)', () => {
  it('shows a paper-coloured placeholder that says 「풀이 종이를 준비하고 있어요」 before the first hello', () => {
    const html = pad({ ...padProps('reconstructed', snapshot()), live: fakeLive({ status: 'connecting', state: null }), paper: paperOf('loading') });
    expect(STUDENT_SHEET_TEXT.loading).toBe('풀이 종이를 준비하고 있어요');
    expect(html).toMatch(/<div class="sr-paper-placeholder-sheet" role="status" aria-live="polite">풀이 종이를 준비하고 있어요<\/div>/);
    expect(html).not.toContain('<canvas');
    expect(html).not.toContain('data-problem-dock');
    expect(html).toContain('data-paper="loading"');
    // The answer bar is there, as today (the item comes back in the receipt after 1.5 s).
    expect(answerBar(html)).toContain('정답 선택');
  });

  it('shows the draft without ink and 「문제지를 준비하고 있어요. 곧 쓸 수 있어요.」 while preparing', () => {
    expect(STUDENT_SHEET_TEXT.preparing).toBe('문제지를 준비하고 있어요. 곧 쓸 수 있어요.');
    const measuring = pad({ ...padProps('reconstructed'), paper: paperOf('preparing') });
    expect(measuring).toContain(`role="status" aria-live="polite" data-sheet-preparing="reconstructed">${STUDENT_SHEET_TEXT.preparing}</p>`);
    expect(measuring).toMatch(/<div class="sr-paper-placeholder-sheet" aria-hidden="true"><\/div>/);
    expect(measuring).not.toContain('<canvas');
    const draft = pad({ ...padProps('reconstructed'), paper: paperOf('preparing', VARIANT_NOTE) });
    expect(draft).toContain(STUDENT_SHEET_TEXT.preparing);
    expect(draft).toContain('data-sheet="1"');
    expect(draft).toMatch(/class="atx-pad"[^>]*data-disabled="true"/); // no ink until the room answers
    expect(draft).not.toContain('data-problem-dock');
    expect(count(answerBar(draft), 'role="radio"')).toBe(5);
  });

  it('says the teacher changed the problem and folds the receipt’s item under 「고친 문제 보기」', () => {
    const changed = { ...padProps('reconstructed', snapshot({ reconstructedItem: { ...snapshot().reconstructedItem!, prompt: '고쳐 쓴 새 문제의 문장' } })) };
    const html = pad({ ...changed, paper: paperOf('sheet', VARIANT_NOTE, { changed: true }) });
    expect(html).toContain(`<p class="sr-sheet-note-text">${STUDENT_SHEET_TEXT.changed}</p>`);
    expect(STUDENT_SHEET_TEXT.changed).toBe('선생님이 문제를 고쳤어요. 아래 종이에는 처음 받은 문제가 인쇄되어 있어요.');
    expect(html).toMatch(/<button type="button" class="sr-sheet-changed-toggle" aria-expanded="false" aria-controls="sr-sheet-changed-body-reconstructed"><span>고친 문제 보기<\/span>/);
    // Folded: the receipt's new item is not on the page; the paper keeps the first one.
    expect(html).not.toContain('고쳐 쓴 새 문제의 문장');
    expect(printed(html, '다음 조건을 만족시킬 때')).toBe(1);
    expect(pad({ ...changed, paper: paperOf('sheet', VARIANT_NOTE) })).not.toContain('sr-sheet-changed');
  });

  it('asks for a refresh instead of a pad when the sheet is of a version this build cannot draw', () => {
    const html = pad({ ...padProps('reconstructed'), paper: paperOf('reload') });
    expect(html).toContain(`<p class="sr-sheet-note-text">${STUDENT_SHEET_TEXT.reload}</p>`);
    expect(STUDENT_SHEET_TEXT.reload).toBe('새 문제지를 보려면 화면을 새로 고쳐 주세요.');
    expect(html).toContain('새로 고침');
    expect(html).not.toContain('<canvas');
    expect(html).not.toContain('data-problem-dock');
    expect(html).not.toContain('has-sheet-pad');
  });

  it('folds a sheet pad behind 「여기서 간단히 풀기」 with ATIMATH, and then the receipt keeps the item', () => {
    const html = pad({ ...padProps('reconstructed'), atiToken: 'ABC234', atiStatus: 'ready', paper: paperOf('sheet', VARIANT_NOTE) });
    expect(html).toContain('여기서 간단히 풀기');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('<canvas');
    expect(html).not.toContain('class="xs1"');
    expect(receiptLeavesItemOut(paperOf('sheet', VARIANT_NOTE), false, false)).toBe(false);
  });
});

/* ───────────────────────────────────────────────────────────── the page's rules (5.1) ── */

describe('PublicReceiptPage rules (5.1, 5.10)', () => {
  it('leaves the item out only while a shown pad prints it, and brings it back after 1.5 s of placeholder', () => {
    expect(PAPER_PLACEHOLDER_ITEM_MS).toBe(1500);
    const sheet = paperOf('sheet', VARIANT_NOTE);
    const draft = paperOf('preparing', VARIANT_NOTE);
    const measuring = paperOf('preparing');
    const loading = paperOf('loading');
    for (const slow of [false, true]) {
      expect(receiptLeavesItemOut(sheet, true, slow)).toBe(true);
      expect(receiptLeavesItemOut(draft, true, slow)).toBe(true);
      expect(receiptLeavesItemOut(measuring, true, slow)).toBe(!slow);
      expect(receiptLeavesItemOut(loading, true, slow)).toBe(!slow);
      expect(receiptLeavesItemOut(paperOf('blank'), true, slow)).toBe(false);
      expect(receiptLeavesItemOut(paperOf('reload'), true, slow)).toBe(false);
      for (const paper of [sheet, draft, measuring, loading]) expect(receiptLeavesItemOut(paper, false, slow)).toBe(false);
    }
    expect([loading, measuring, draft, sheet, paperOf('blank'), paperOf('reload')].map(paperIsPlaceholder)).toEqual([true, true, false, false, false, false]);
    expect((['loading', 'preparing', 'sheet', 'blank', 'reload'] as const).map(isSheetLayoutMode)).toEqual([true, true, true, false, false]);
  });

  it('shows the item exactly once on a page whose sheet pad is drawn, and carries nothing a student must not see', () => {
    // The receipt as the Worker hands it to the student, from a snapshot stuffed with teacher-only fields.
    const dirty = {
      ...snapshot(),
      reconstructedItem: {
        ...snapshot().reconstructedItem!,
        answer: { choiceId: '4', canonical: 'SECRET-ANSWER' },
        explanation: 'SECRET-EXPLANATION',
        solutionSteps: ['SECRET-STEP'],
        analysis: { strategy: 'SECRET-ANALYSIS' },
        choices: CHOICE_TEXTS.map((text, i) => ({ id: String(i + 1), text, correct: i === 3, note: 'SECRET-NOTE' })),
      },
    };
    const safe = pickStudentSafeSnapshot(dirty as unknown as Record<string, unknown>);
    expect(safe).not.toBeNull();
    const note = noteOf(sheetItemFromSnapshot(safe!, 'reconstructed'));
    const html = paperHtml(safe!, { pads: true, sheetSlots: { reconstructed: true }, papers: { reconstructed: paperOf('sheet', note), problem: paperOf('blank') } });
    expect(html).not.toMatch(/SECRET/);
    expect(printed(html, '다음 조건을 만족시킬 때')).toBe(1);
    expect(count(html, '$n$은 짝수이다') + count(html, 'n</annotation>')).toBeGreaterThan(0);
    expect(html).not.toContain('data-problem-dock="reconstructed"');
    // The marks carry no choice text: 「4번」 is a name, not the answer.
    expect(answerBar(html.slice(html.indexOf('data-live-item="reconstructed"')))).toMatch(/aria-label="4번"/);
  });

  it('runs a sheet pad edge to edge on screens up to 600 px with margins from the paddings, never 100vw', () => {
    const css = readFileSync(new URL('../src/styles/student-receipt.css', import.meta.url), 'utf8');
    const phone = css.slice(css.indexOf('@media (max-width: 600px)'));
    expect(phone.length).toBeGreaterThan(0);
    expect(phone).toMatch(/\.sr-sheet-pad \{\s*margin-left: calc\(-1 \* \(var\(--sr-edge-page-left\) \+ var\(--sr-edge-paper\) \+ var\(--sr-edge-section\) \+ 2px\)\);/);
    expect(phone).toMatch(/border-left-width: 0;\s*border-right-width: 0;\s*border-radius: 0;/);
    expect(css).not.toMatch(/100vw/);
    expect(css).toMatch(/\.sr-pad-section \{\s*--atx-pad-sticky-top: var\(--sr-sticky-top, 0px\);/);
  });
});
