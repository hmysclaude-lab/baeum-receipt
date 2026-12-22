import type { HStepsStage, StudentCase } from '../types/domain.ts';
import type { AiJobResults } from './aiJobExecute.ts';
import type { AiJobSummary } from './aiJobsTypes.ts';
import { applyReadProblem, resolveCoreProblem } from './coreProblem.ts';
import { emptyAttempt } from './variant.ts';

type Kind = keyof AiJobResults;
export type RecoveredRevision = { job: AiJobSummary; result: AiJobResults['revise-item']; nonce: number };

function fingerprint(value: unknown): string {
  // jsonb and JavaScript may return the same object with different field ordering.
  const text = JSON.stringify(value, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    }
    return v;
  });
  let a = 2166136261;
  let b = 5381;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ text.charCodeAt(i);
  }
  return [a, b].map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
}

export function aiSourceKey(c: StudentCase, stage: HStepsStage, kind: Kind, targetId?: string | null): string {
  const core = resolveCoreProblem(c, stage === 'scan' || stage === 'express' ? stage : 'reflect');
  const problem = [core.text, core.figure, core.figureText, core.figurePresentation];
  let inputs: unknown;
  switch (kind) {
    case 'scan': inputs = [problem, c.scan.photoId, c.scan.result, c.scan.marks, c.scan.selectedIds]; break;
    case 'express': inputs = [problem, c.express.photoId, c.express.memo, c.scan.result, c.scan.marks, c.express.result, c.express.selectedIds]; break;
    case 'feedback': inputs = [c.express.problem || c.scan.problem, c.scan.marks, c.scan.result?.questions, c.express.result, c.express.memo, c.feedback.result]; break;
    case 'simpler-question': {
      const slot = stage === 'scan' ? c.scan : c.express;
      inputs = [slot.result?.questions.find((q) => q.id === targetId), stage === 'express' ? c.express.memo : undefined];
      break;
    }
    case 'redraw-figure':
    case 'revise-item': {
      const target = c.reflect.items.find((it) => it.id === targetId);
      // Practice marks have their own edit history. Replacing a revision still asks before removing them.
      const content = target ? { ...target, attempt: undefined } : null;
      inputs = [problem, content];
      break;
    }
    case 'reconstruct':
    case 'batch':
      inputs = [problem, c.scan.photoId, c.express.photoId, c.express.result?.diagnosis, c.express.result?.correctAnswer,
        c.reflect.teacherRequest, c.reflect.difficulty, c.reflect.responseKind, c.reflect.batchCount, c.reflect.includePoints];
      break;
  }
  return fingerprint([c.id, c.unitId, c.standardIds, stage, kind, targetId ?? null, inputs]);
}

/** Exact original and practice record visible in the comparison that authorized replacement. */
export function revisionReviewKey(c: StudentCase, itemId: string) {
  const current = c.reflect.items.find(it => it.id === itemId);
  return fingerprint([aiSourceKey(c, 'reflect', 'revise-item', itemId), current?.attempt ?? null]);
}

export function caseAiTarget<K extends Kind>(c: StudentCase, stage: HStepsStage, kind: K, targetId?: string) {
  return {
    caseId: c.id, stage, kind, ...(targetId ? { targetId } : {}), sourceKey: aiSourceKey(c, stage, kind, targetId),
    // Upload may finish after the click. Keep every other input exactly as the teacher submitted it.
    sourceKeyForPhoto: (slot: 'scan' | 'express', photoId: string) =>
      aiSourceKey({ ...c, [slot]: { ...c[slot], photoId } }, stage, kind, targetId),
  };
}

/** How many items a case is meant to hold: the list stays readable, and so does the room its receipt opens. */
export const REFLECT_ITEMS_MAX = 20;
/** Why `adding` more items do not fit into a case that has `have`, in Korean for the teacher; null when they fit. */
export function reflectItemsFull(have: number, adding: number): string | null {
  const over = have + adding - REFLECT_ITEMS_MAX;
  if (over <= 0) return null;
  return `한 사례에는 문항을 ${REFLECT_ITEMS_MAX}개까지 둘 수 있습니다. 지금 ${have}개가 있으니, 필요 없는 문항을 ${Math.min(over, have)}개 지운 뒤 다시 만들어 주세요.`;
}

/** Apply a confirmed result to its own current case, after the caller has checked its source key or obtained consent. */
export function applyRecoveredAiJob(c: StudentCase, job: AiJobSummary, output: unknown): StudentCase {
  if (job.caseId !== c.id) return c;
  switch (job.kind) {
    case 'scan': {
      const { result } = output as AiJobResults['scan'];
      return applyReadProblem({ ...c, scan: { ...c.scan, result, basicMode: false,
        selectedIds: result.questions.map((q) => q.id), marks: {} } }, 'scan', result.sourceProblem);
    }
    case 'express': {
      const { result } = output as AiJobResults['express'];
      return applyReadProblem({ ...c, sourceConfirmed: job.targetId === 'fixed-transcript' || c.sourceConfirmed,
        staleStages: c.feedback.result ? Array.from(new Set([...c.staleStages, 'feedback' as const])) : c.staleStages,
        express: { ...c.express, result, manualMode: false, selectedIds: result.questions.slice(0, 3).map((q) => q.id),
          includeBasicItem: false } }, 'express', result.sourceProblem);
    }
    case 'feedback':
      return { ...c, staleStages: c.staleStages.filter((s) => s !== 'feedback'),
        feedback: { ...c.feedback, result: (output as AiJobResults['feedback']).result } };
    case 'simpler-question': {
      const stage = job.stage === 'scan' ? 'scan' : 'express';
      const slot = c[stage];
      const { question } = output as AiJobResults['simpler-question'];
      const index = slot.result?.questions.findIndex((q) => q.id === job.targetId) ?? -1;
      if (index < 0 || !slot.result || slot.result.questions.some((q) => q.id === question.id)) return c;
      const questions = [...slot.result.questions];
      questions.splice(index + 1, 0, question);
      return { ...c, [stage]: { ...slot, result: { ...slot.result, questions }, selectedIds: [...slot.selectedIds, question.id] } };
    }
    case 'batch':
    case 'reconstruct': {
      const { original, items } = output as AiJobResults['reconstruct'];
      const core = resolveCoreProblem(c, 'reflect');
      const fresh = items.filter((it) => !c.reflect.items.some((saved) => saved.id === it.id)).map((it) => ({ ...it, attempt: emptyAttempt() }));
      if (!fresh.length) return c;
      return { ...c, reflect: { ...c.reflect, originalProblem: core.text || original,
        ...(c.reflect.originalProblem.trim() ? {} : { originalFigure: core.figure, originalFigureText: core.figureText }),
        // Never at the cost of an item that is there, with the student's ink on it: a full list is refused before making more.
        items: [...(job.kind === 'batch' ? [...fresh].reverse() : fresh), ...c.reflect.items],
        selectedItemId: job.kind === 'batch' && c.reflect.selectedItemId ? c.reflect.selectedItemId : fresh[0].id } };
    }
    case 'redraw-figure': {
      const { figure, illustration, note, errors, failed } = output as AiJobResults['redraw-figure'];
      if (job.targetId === 'original') {
        if (!figure) return c;
        const core = resolveCoreProblem(c, 'reflect');
        return { ...c, reflect: { ...c.reflect, originalProblem: c.reflect.originalProblem || core.text,
          originalFigure: figure, originalFigurePresentation: undefined, originalFigureText: c.reflect.originalFigureText || core.figureText } };
      }
      const item = c.reflect.items.find((it) => it.id === job.targetId);
      if (!item || (!figure && !illustration && (item.figure || item.illustration))) return c;
      const patch = figure
        ? { figure, illustration: null, figurePresentation: undefined, figureRepair: null, figureGuardWarning: null }
        : illustration
          ? { figure: null, illustration, figurePresentation: undefined, figureRepair: null, figureGuardWarning: null }
          : { figureRepair: { errors: [note, ...(errors || [])].filter(Boolean), ...(failed ? { failed } : {}) } };
      return { ...c, reflect: { ...c.reflect, items: c.reflect.items.map((it) => it.id === item.id ? { ...it, ...patch } : it) } };
    }
    case 'revise-item': return c; // This result is a draft. The comparison dialog owns explicit replacement.
    default: return c;
  }
}
