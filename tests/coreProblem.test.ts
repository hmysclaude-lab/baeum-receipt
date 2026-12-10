import { describe, expect, it } from 'vitest';
import {
  applyReadProblem,
  copyScanProblemToExpress,
  hasCoreProblem,
  photoForProblem,
  pullOriginalIntoReflect,
  resolveCoreProblem,
  withProblemConfirmed,
  withProblemFigure,
  withTeacherProblemText,
} from '../src/lib/coreProblem.ts';
import { createBlankCase } from '../src/lib/offlineHsteps.ts';
import { gateFigure } from '../src/lib/figure/gate.ts';
import { PROMPT_FIGURE_EXEMPLAR } from '../worker/ai/prompts.ts';
import type { FigureSpec } from '../src/lib/figure/spec.ts';

const FIG = (() => {
  const gated = gateFigure(PROMPT_FIGURE_EXEMPLAR);
  if (!gated.ok) throw new Error('exemplar figure must pass the gate');
  return gated.spec as FigureSpec;
})();
const read = (text: string, figure: FigureSpec | null = null, figureText = '') => ({ text, figure, figureText });

describe('core problem: one place for the problem every stage works on', () => {
  it('keeps what AI read from the S photo in the case, marked as not yet confirmed', () => {
    const c = applyReadProblem(createBlankCase(), 'scan', read('삼각형 ABC에서 $x$의 값은?', FIG));
    expect(c.scan).toMatchObject({ problem: '삼각형 ABC에서 $x$의 값은?', problemOrigin: 'ai', problemConfirmed: false });
    expect(c.scan.problemFigure).toEqual(FIG);
    // Every later stage sees it, figure included, with no photo at all.
    for (const stage of ['scan', 'express', 'reflect'] as const) {
      expect(resolveCoreProblem(c, stage)).toMatchObject({ text: '삼각형 ABC에서 $x$의 값은?', source: 'scan', origin: 'ai', confirmed: false });
      expect(resolveCoreProblem(c, stage).figure).toEqual(FIG);
    }
  });

  it('never replaces what the teacher wrote; only a missing figure is added', () => {
    const typed = withTeacherProblemText(createBlankCase(), 'scan', '선생님이 쓴 문제');
    const c = applyReadProblem(typed, 'scan', read('AI가 읽은 다른 글', FIG));
    expect(c.scan).toMatchObject({ problem: '선생님이 쓴 문제', problemOrigin: 'teacher' });
    expect(c.scan.problemFigure).toEqual(FIG);
    expect(resolveCoreProblem(c, 'reflect')).toMatchObject({ origin: 'teacher', confirmed: true });
  });

  it('reads the problem from the solution photo only when there is no problem yet', () => {
    const none = applyReadProblem(createBlankCase(), 'express', read('풀이 사진에서 읽은 문제', FIG));
    expect(none.express).toMatchObject({ problem: '풀이 사진에서 읽은 문제', problemOrigin: 'ai' });
    expect(resolveCoreProblem(none, 'reflect')).toMatchObject({ source: 'express', text: '풀이 사진에서 읽은 문제' });

    const fromScan = withTeacherProblemText(createBlankCase(), 'scan', 'S의 문제');
    const kept = applyReadProblem(fromScan, 'express', read('풀이 사진에서 읽은 문제', FIG));
    expect(kept.express.problem).toBe(''); // E keeps using S's problem
    expect(resolveCoreProblem(kept, 'express')).toMatchObject({ source: 'scan', text: 'S의 문제' });
    expect(kept.scan.problemFigure).toEqual(FIG); // the figure S was missing came from the solution photo
  });

  it('takes text and figure from the same stage, and lends a figure only to the same problem', () => {
    let c = applyReadProblem(createBlankCase(), 'scan', read('같은 문제', FIG));
    c = { ...c, express: { ...c.express, problem: '같은  문제' } }; // copied by hand before figures were kept
    expect(resolveCoreProblem(c, 'express')).toMatchObject({ source: 'express', figure: FIG });
    const other = { ...c, express: { ...c.express, problem: '전혀 다른 문제' } };
    expect(resolveCoreProblem(other, 'express')).toMatchObject({ source: 'express', figure: null });
  });

  it('lets the teacher confirm, edit, redraw or remove what AI read', () => {
    let c = applyReadProblem(createBlankCase(), 'scan', read('읽은 문제', FIG));
    c = withProblemConfirmed(c, 'scan');
    expect(resolveCoreProblem(c, 'scan')).toMatchObject({ origin: 'ai', confirmed: true });
    c = withProblemFigure(c, 'scan', FIG, { labelOffsets: { 'point:A': { x: 4, y: 0 } } });
    expect(resolveCoreProblem(c, 'scan').figurePresentation).toEqual({ labelOffsets: { 'point:A': { x: 4, y: 0 } } });
    c = withProblemFigure(c, 'scan', null);
    expect(resolveCoreProblem(c, 'scan').figure).toBeNull();
    expect('problemFigurePresentation' in c.scan).toBe(false);
    c = withTeacherProblemText(c, 'scan', '고친 문제');
    expect(resolveCoreProblem(c, 'scan')).toMatchObject({ text: '고친 문제', origin: 'teacher', confirmed: true });
  });

  it('carries the figure when S’s problem is copied to E and when R pulls the original', () => {
    const c = applyReadProblem(createBlankCase(), 'scan', read('S 문제', FIG, ''));
    const e = copyScanProblemToExpress(c);
    expect(e.express).toMatchObject({ problem: 'S 문제', problemFigure: FIG, problemOrigin: 'ai', problemConfirmed: false });
    const r = pullOriginalIntoReflect(e);
    expect(r.reflect).toMatchObject({ originalProblem: 'S 문제', originalFigure: FIG });
    expect(resolveCoreProblem(r, 'reflect')).toMatchObject({ source: 'reflect', figure: FIG });
  });

  it('ignores a figure that does not pass the check, and knows when there is nothing', () => {
    const c = applyReadProblem(createBlankCase(), 'scan', read('', { schemaVersion: 'ati-figure/1', nonsense: true } as never));
    expect(hasCoreProblem(resolveCoreProblem(c))).toBe(false);
    expect(resolveCoreProblem(createBlankCase())).toMatchObject({ source: 'none', text: '' });
  });

  it('sends the photo to AI only when the words are missing or the figure could not be kept', () => {
    const scanPhoto = { id: 's' };
    const expressPhoto = { id: 'e' };
    const empty = resolveCoreProblem(createBlankCase());
    expect(photoForProblem(empty, scanPhoto, expressPhoto)).toBe(scanPhoto); // the problem photo first
    expect(photoForProblem(empty, null, expressPhoto)).toBe(expressPhoto);
    const withText = resolveCoreProblem(applyReadProblem(createBlankCase(), 'scan', read('문제', FIG)));
    expect(photoForProblem(withText, scanPhoto, expressPhoto)).toBeNull();
    const wordsOnly = resolveCoreProblem(applyReadProblem(createBlankCase(), 'scan', read('문제', null, '정육면체 겨냥도')));
    expect(photoForProblem(wordsOnly, scanPhoto, null)).toBe(scanPhoto);
  });
});
