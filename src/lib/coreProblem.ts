import type { ExpressState, ScanState, StageProblemExtras, StudentCase } from '../types/domain.ts';
import type { FigureSpec } from './figure/spec.ts';
import { gateFigure } from './figure/gate.ts';

/**
 * The problem a case is about ("핵심 문제"), in one place.
 *
 * Every stage used to find it on its own (`reflect.originalProblem || express.problem || scan.problem`), and only
 * as text: what AI read from a photo was shown once and never kept, and the photo itself lived only in the
 * browser's memory. A later stage, another day or another device then had nothing to start from, and the
 * teacher had to upload the photo again. Now what AI reads is written into the case right away (marked
 * "AI가 읽음 · 확인 전" until the teacher confirms or edits it) and every stage reads the problem through here.
 */

export type ProblemSlot = 'scan' | 'express';
export type ProblemSource = 'reflect' | ProblemSlot | 'none';

export interface CoreProblem {
  text: string;
  figure: FigureSpec | null;
  figurePresentation?: unknown;
  figureText: string;
  /** The stage it was taken from. */
  source: ProblemSource;
  origin: 'teacher' | 'ai';
  /** False while AI's reading has not been confirmed or edited by the teacher. */
  confirmed: boolean;
}

/** What AI read from a photo (the server has already checked the figure). */
export interface ReadProblem {
  text: string;
  figure: FigureSpec | null;
  figureText: string;
}

type ProblemCase = Pick<StudentCase, 'scan' | 'express' | 'reflect'>;

const EMPTY: CoreProblem = { text: '', figure: null, figureText: '', source: 'none', origin: 'teacher', confirmed: true };

/** A figure only counts when it passes the same check the screens draw with. */
export function checkedFigure(raw: unknown): FigureSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const gated = gateFigure(raw);
    return gated.ok ? gated.spec : null;
  } catch {
    return null;
  }
}

function fromStage(stage: ScanState | ExpressState, source: ProblemSlot): CoreProblem | null {
  const text = (stage.problem || '').trim();
  const figure = checkedFigure(stage.problemFigure);
  const figureText = (stage.problemFigureText || '').trim();
  if (!text && !figure && !figureText) return null;
  const origin = stage.problemOrigin === 'ai' ? 'ai' : 'teacher';
  return {
    text,
    figure,
    ...(figure && stage.problemFigurePresentation !== undefined ? { figurePresentation: stage.problemFigurePresentation } : {}),
    figureText,
    source,
    origin,
    confirmed: origin === 'teacher' || Boolean(stage.problemConfirmed),
  };
}

const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/**
 * The problem as a stage sees it. `upTo` is the stage asking: S sees only its own problem, E its own or S's,
 * R its own copy (`reflect.originalProblem`), else E's, else S's. Text and figure always come from the same
 * stage; a stage whose text is the same as an earlier stage's but has no figure borrows that stage's figure
 * (problems copied before figures were kept).
 */
export function resolveCoreProblem(c: ProblemCase, upTo: 'scan' | 'express' | 'reflect' = 'reflect'): CoreProblem {
  const scan = fromStage(c.scan, 'scan');
  const express = upTo === 'scan' ? null : fromStage(c.express, 'express');
  const candidates: CoreProblem[] = [];
  if (upTo === 'reflect') {
    const text = (c.reflect.originalProblem || '').trim();
    const figure = checkedFigure(c.reflect.originalFigure);
    const figureText = (c.reflect.originalFigureText || '').trim();
    if (text || figure) {
      candidates.push({
        text,
        figure,
        ...(figure && c.reflect.originalFigurePresentation !== undefined ? { figurePresentation: c.reflect.originalFigurePresentation } : {}),
        figureText,
        source: 'reflect',
        origin: 'teacher',
        confirmed: true,
      });
    }
  }
  if (express) candidates.push(express);
  if (scan) candidates.push(scan);
  const chosen = candidates[0];
  if (!chosen) return EMPTY;
  if (!chosen.figure && chosen.text) {
    const donor = candidates.slice(1).find((other) => other.figure && sameText(other.text, chosen.text));
    if (donor) {
      return {
        ...chosen,
        figure: donor.figure,
        ...(donor.figurePresentation !== undefined ? { figurePresentation: donor.figurePresentation } : {}),
        figureText: chosen.figureText || donor.figureText,
      };
    }
  }
  return chosen;
}

/** True when there is anything to build on (text, a figure or words for one). */
export function hasCoreProblem(p: CoreProblem): boolean {
  return Boolean(p.text || p.figure || p.figureText);
}

/**
 * Puts what AI read from a photo into a stage's problem, only where the teacher has not written anything:
 * - S (the problem photo): S's problem.
 * - E (the student's solution, which usually shows the problem too): E's problem, but only when neither E nor S
 *   has a problem yet ("문제 사진이 없으면 풀이 사진으로 원본 문제도 파악").
 * A figure is added to a stage that has none. Nothing the teacher wrote is replaced.
 */
export function applyReadProblem<T extends ProblemCase>(c: T, slot: ProblemSlot, read: ReadProblem | null | undefined): T {
  if (!read) return c;
  const text = (read.text || '').trim();
  const figure = checkedFigure(read.figure);
  const figureText = (read.figureText || '').trim();
  if (!text && !figure && !figureText) return c;
  if (slot === 'express' && !(c.express.problem || '').trim() && (c.scan.problem || '').trim()) {
    // S already has the problem: E keeps using it. Only a missing figure is worth taking from the solution photo.
    if (!figure || checkedFigure(c.scan.problemFigure)) return c;
    return { ...c, scan: { ...c.scan, problemFigure: figure } };
  }
  const stage = c[slot] as ScanState | ExpressState;
  const next: StageProblemExtras & { problem: string } = { ...stage };
  let changed = false;
  if (!(stage.problem || '').trim() && text) {
    next.problem = text;
    next.problemOrigin = 'ai';
    next.problemConfirmed = false;
    changed = true;
  }
  if (!checkedFigure(stage.problemFigure) && figure) {
    next.problemFigure = figure;
    delete next.problemFigurePresentation;
    changed = true;
  }
  if (!(stage.problemFigureText || '').trim() && figureText) {
    next.problemFigureText = figureText;
    changed = true;
  }
  return changed ? ({ ...c, [slot]: next } as T) : c;
}

/** The teacher typed the problem: it is theirs now (no AI badge). */
export function withTeacherProblemText<T extends ProblemCase>(c: T, slot: ProblemSlot, text: string): T {
  const stage = c[slot] as ScanState | ExpressState;
  return { ...c, [slot]: { ...stage, problem: text, problemOrigin: 'teacher', problemConfirmed: true } } as T;
}

/** The teacher looked at AI's reading and keeps it. */
export function withProblemConfirmed<T extends ProblemCase>(c: T, slot: ProblemSlot): T {
  const stage = c[slot] as ScanState | ExpressState;
  return { ...c, [slot]: { ...stage, problemConfirmed: true } } as T;
}

/** A new figure for a stage's problem (figure editor, or removing it with `null`). */
export function withProblemFigure<T extends ProblemCase>(c: T, slot: ProblemSlot, figure: FigureSpec | null, presentation?: unknown): T {
  const stage = c[slot] as ScanState | ExpressState;
  const next: StageProblemExtras = { ...stage, problemFigure: figure };
  if (figure && presentation !== undefined) next.problemFigurePresentation = presentation;
  else delete next.problemFigurePresentation;
  return { ...c, [slot]: next } as T;
}

/** "Scan 핵심 문제 가져오기": S's problem, figure included, becomes E's. */
export function copyScanProblemToExpress<T extends ProblemCase>(c: T): T {
  const from = c.scan;
  const figure = checkedFigure(from.problemFigure);
  const express: ExpressState = {
    ...c.express,
    problem: from.problem,
    problemFigure: figure,
    problemFigureText: from.problemFigureText || '',
    problemOrigin: from.problemOrigin === 'ai' ? 'ai' : 'teacher',
    problemConfirmed: from.problemOrigin === 'ai' ? Boolean(from.problemConfirmed) : true,
  };
  if (figure && from.problemFigurePresentation !== undefined) express.problemFigurePresentation = from.problemFigurePresentation;
  else delete express.problemFigurePresentation;
  return { ...c, express };
}

/** "처음 문제 가져오기" in R: the core problem as E/S have it, figure included. */
export function pullOriginalIntoReflect<T extends ProblemCase>(c: T): T {
  const core = resolveCoreProblem({ ...c, reflect: { ...c.reflect, originalProblem: '', originalFigure: null } }, 'reflect');
  const reflect = { ...c.reflect, originalProblem: core.text, originalFigure: core.figure, originalFigureText: core.figureText };
  if (core.figure && core.figurePresentation !== undefined) reflect.originalFigurePresentation = core.figurePresentation;
  else delete reflect.originalFigurePresentation;
  return { ...c, reflect };
}

/**
 * The photo to send to AI when it must read the problem itself: S's photo is the problem, E's photo is a
 * solution that usually shows it. Only when the text is missing, or the problem has a figure that could not be
 * kept as a drawing (its words only).
 */
export function photoForProblem<P>(core: CoreProblem, scanPhoto: P | null | undefined, expressPhoto: P | null | undefined): P | null {
  const photo = scanPhoto ?? expressPhoto ?? null;
  if (!photo) return null;
  if (!core.text) return photo;
  if (!core.figure && core.figureText) return photo;
  return null;
}
