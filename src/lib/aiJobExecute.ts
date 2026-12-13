import type {
  AiResponseMeta, DiagnosticQuestion, ExamBox, ExamPoints, ExpressResult, FeedbackResult, ReadProblemResult,
  ReconstructedItem, ScanResult, VariantDifficulty, VariantResponseKind,
} from '../types/domain.ts';
import { gateAiFigure } from './figure/normalize.ts';
import type { FigureSpec } from './figure/spec.ts';
import { figureRevealsAnswer, numberTokens } from './figure/variantFigureGuard.ts';
import { sanitizeIllustration, type ItemIllustration, type VisualDrawMode } from './illustration/types.ts';
import { verifyCalculationExpr } from './rationalVerify.ts';
import { parseExamPoints, pointsForNewItem } from './examPoints.ts';
import { clientAiTimeoutMs } from './aiFeatureProfiles.ts';

export type AiTransport = <T>(path: string, init: RequestInit, options?: { timeoutMs?: number }) => Promise<T>;

/** A durable runner can suspend between provider calls and resume from checkpoints on its next alarm. */
export class AiJobYield extends Error {}

export class ApiHttpError extends Error {
  override readonly name = 'ApiHttpError';
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** How many times a missing or failed figure is asked for again, per item (the user's decision A3: at most two). */
export const FIGURE_RETRIES = 2;
/** 「요청 사항」 of 「AI 동형문항 만들기」: what POST /api/ai/reconstruct keeps of `teacherRequest` (it cuts at 500 too). */
export const GENERATION_REQUEST_MAX = 500;
/** What POST /api/ai/redraw-figure keeps of `teacherRequest` (it cuts at 200 too). */
const REDRAW_REQUEST_MAX = 200;

/**
 * A figure is kept only when it passes the gate here too (the server checked it already). The same repairing gate
 * as the Worker (`gateAiFigure`), so a figure the server kept is never refused here for how it is written.
 */
function gatedFigureOrNull(raw: unknown): FigureSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  const gated = gateAiFigure(raw);
  return gated.ok ? gated.spec : null;
}

/** The teacher's words as the Worker will read them (it cleans them again): spaces collapsed, cut to `max`. */
function teacherWords(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, max).replace(/[\ud800-\udbff]$/, '').trimEnd();
}

/**
 * A 「요청 사항」 (up to 500) for the figure retries of 「AI 동형문항 만들기」, whose route keeps 200: whole when it
 * fits, otherwise cut after the last word that fits and marked "…", so the model never reads half a word or a
 * sentence turned round by the cut (「…칠하지」 for 「…칠하지 마세요」).
 */
function requestForRedraw(request: string): string {
  if (request.length <= REDRAW_REQUEST_MAX) return request;
  const head = request.slice(0, REDRAW_REQUEST_MAX - 1).replace(/[\ud800-\udbff]$/, '');
  const at = Math.max(head.lastIndexOf(' '), head.lastIndexOf(','), head.lastIndexOf('.'), head.lastIndexOf('/'));
  return `${(at > REDRAW_REQUEST_MAX / 2 ? head.slice(0, at) : head).replace(/[\s,./]+$/, '')}…`;
}

/**
 * The numbers a problem states (stem and box), to compare before and after a revision; a "(단, …)" note is a
 * convention, not something drawn, and is left out. The Worker keeps the same lines (worker/routes/ai.ts
 * `statedNumbers`) for its own stale-figure check.
 */
function statedNumbers(stem: string, box: ExamBox | null | undefined): string[] {
  const text = [stem, ...(box?.items ?? [])].join('\n').replace(/\(\s*단\s*[,，][^()]*\)/g, ' ');
  return numberTokens(text).map((t) => String(Math.abs(Number(t)))).filter((t) => t !== 'NaN').sort();
}

/** Numbers drawn on a figure (caption, labels, texts, level lines). The Worker keeps the same lines. */
function figureNumbers(figure: FigureSpec): Set<string> {
  const texts = [figure.caption, ...figure.points.map((p) => p.label), ...figure.functions.map((f) => f.label), ...figure.items.map((i) => i.text)];
  for (const i of figure.items) if (i.type === 'hline' || i.type === 'vline') texts.push(...i.values.map(String));
  return new Set(numberTokens(texts.filter(Boolean).join('\n')).map((t) => String(Math.abs(Number(t)))));
}

/**
 * Why a figure cannot stand for a revised item: it still shows a number the item stated before and no longer
 * states, or it is the item's own figure unchanged although a stated number changed. Null when it may stand. The
 * Worker applies the same rule to the revision itself (worker/routes/ai.ts `staleFigureReason`); this applies it to
 * what the retries bring back, which the redraw route cannot judge (it never sees the item as it was).
 */
function staleFigureReason(figure: FigureSpec, before: { numbers: string[]; figure: FigureSpec | null }, now: string[]): string | null {
  if (now.join(',') === before.numbers.join(',')) return null;
  const was = new Set(before.numbers);
  const is = new Set(now);
  const stale = [...figureNumbers(figure)].filter((n) => was.has(n) && !is.has(n));
  if (stale.length) return `그림에 고치기 전 수치(${stale.slice(0, 6).join(', ')})가 남아 있어요. 고친 문항의 수치로 다시 그려야 해요.`;
  if (before.figure && JSON.stringify(figure) === JSON.stringify(before.figure)) return '문항의 수치가 바뀌어 지금 그림을 그대로 쓸 수 없어요. 고친 문항의 수치로 다시 그려야 해요.';
  return null;
}

/** What AI read from a photo, as the server sends it (`sourceProblem`). Null when it read nothing. */
export function parseSourceProblem(raw: unknown): ReadProblemResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const text = typeof r.text === 'string' ? r.text.trim().slice(0, 6_000) : '';
  const figure = gatedFigureOrNull(r.figure);
  const figureText = typeof r.figureText === 'string' ? r.figureText.trim().slice(0, 1_000) : '';
  if (!text && !figure && !figureText) return null;
  const note = typeof r.figureNote === 'string' && r.figureNote.trim() ? r.figureNote.trim().slice(0, 300) : '';
  return { text, figure, figureText, ...(note ? { figureNote: note } : {}) };
}

/** (가)(나) conditions or a <보기>: 1~5 non-empty entries, or nothing. */
export function parseExamBox(raw: unknown): ExamBox | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind === 'statements' ? 'statements' : r.kind === 'conditions' ? 'conditions' : null;
  const items = Array.isArray(r.items)
    ? r.items.map((x) => (typeof x === 'string' ? x.trim().slice(0, 500) : '')).filter(Boolean).slice(0, 5)
    : [];
  return kind && items.length ? { kind, items } : null;
}

/** The server's note that a figure was expected but did not pass the check. Gone once a figure or illustration is kept. */
function parseFigureRepair(
  raw: unknown,
  figure: FigureSpec | null,
  illustration: ItemIllustration | null = null,
): ReconstructedItem['figureRepair'] {
  if (figure || illustration || !raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const errors = Array.isArray(r.errors) ? r.errors.map((e) => String(e).slice(0, 300)).filter(Boolean).slice(0, 8) : [];
  return { errors, ...(r.failed && typeof r.failed === 'object' ? { failed: r.failed } : {}) };
}

async function callScanAi(transport: AiTransport, payload: {
  unitLabel: string;
  unitId: string;
  standardsText: string;
  problem: string;
  prereqCatalog: string;
  bankReference: string;
  image?: { base64: string; mimeType: string } | null;
}): Promise<{ result: ScanResult; meta: AiResponseMeta }> {
  const res = await transport<{ result: Record<string, unknown>; meta: AiResponseMeta }>(
    '/api/ai/scan',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    { timeoutMs: clientAiTimeoutMs('scan') },
  );
  const raw = res.result;
  const qs = Array.isArray(raw.questions) ? raw.questions : [];
  const normalized: ScanResult = {
    problemSummary: String(raw.problemSummary || ''),
    steps: Array.isArray(raw.steps) ? raw.steps.map(String) : [],
    prereq: Array.isArray(raw.prereq)
      ? raw.prereq.map((p: Record<string, unknown>) => ({
          unitId: p.unitId ? String(p.unitId) : null,
          concept: String(p.concept || ''),
          why: String(p.why || ''),
          grade: p.grade === 'background' ? 'background' : 'direct',
        }))
      : [],
    questions: qs.map((q: Record<string, unknown>, i: number) => ({
      id: `q_scan_${Date.now()}_${i}`,
      unitId: q.unitId ? String(q.unitId) : null,
      kind: String(q.kind || '확인 질문'),
      text: String(q.text || ''),
      purpose: q.purpose ? String(q.purpose) : '',
      lookFor: Array.isArray(q.lookFor) ? q.lookFor.map(String) : [],
      answer: String(q.answer || ''),
      ifStuck: q.ifStuck ? String(q.ifStuck) : '',
      supportLevel: 'unselected',
    })),
    scopeNote: raw.scopeNote ? String(raw.scopeNote) : undefined,
    sourceProblem: parseSourceProblem(raw.sourceProblem),
  };
  return { result: normalized, meta: res.meta };
}

async function callExpressAi(transport: AiTransport, payload: {
  unitLabel: string;
  unitId: string;
  standardsText: string;
  problem: string;
  memo: string;
  fixedTranscript?: string;
  scanSummary?: string;
  prereqCatalog: string;
  image?: { base64: string; mimeType: string } | null;
}): Promise<{ result: ExpressResult; meta: AiResponseMeta }> {
  const res = await transport<{ result: Record<string, unknown>; meta: AiResponseMeta }>(
    '/api/ai/express',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    { timeoutMs: clientAiTimeoutMs('express') },
  );
  const r = res.result;
  const resVal = r.result === '정답' || r.result === '부분 정답' ? r.result : '오답';
  const qs = Array.isArray(r.questions) ? r.questions : [];
  const normalized: ExpressResult = {
    problemUnitId: r.problemUnitId ? String(r.problemUnitId) : payload.unitId,
    transcript: payload.fixedTranscript || String(r.transcript || ''),
    transcriptConfirmed: Boolean(payload.fixedTranscript),
    workType:
      r.workType === '답만 씀' || r.workType === '빈칸' || r.workType === '풀이 있음'
        ? r.workType
        : '풀이 있음',
    result: resVal,
    errorType: String(r.errorType || '개념 이해'),
    studentAnswer: String(r.studentAnswer || ''),
    correctAnswer: String(r.correctAnswer || ''),
    diagnosis: String(r.diagnosis || ''),
    rootUnitId: r.rootUnitId ? String(r.rootUnitId) : null,
    rootConcept: String(r.rootConcept || ''),
    remedy: String(r.remedy || ''),
    focus: String(r.focus || ''),
    analysis: String(r.analysis || ''),
    strength: String(r.strength || ''),
    understandingEvidence: Array.isArray(r.understandingEvidence)
      ? r.understandingEvidence.map((e: Record<string, unknown>) => ({
          segmentId: String(e.segmentId || 'line-1'),
          quote: String(e.quote || ''),
          status:
            e.status === 'demonstrated' || e.status === 'partial' || e.status === 'needs_check'
              ? e.status
              : 'insufficient_evidence',
          interpretation: String(e.interpretation || ''),
        }))
      : [],
    errorObservations: Array.isArray(r.errorObservations)
      ? r.errorObservations.map((o: Record<string, unknown>) => ({
          segmentId: String(o.segmentId || 'line-1'),
          quote: String(o.quote || ''),
          label: String(o.label || '관찰 제안'),
          reason: String(o.reason || ''),
          teacherDecision: 'pending',
        }))
      : [],
    questions: qs.map((q: Record<string, unknown>, i: number) => ({
      id: `q_ex_${Date.now()}_${i}`,
      unitId: q.unitId ? String(q.unitId) : null,
      kind: String(q.kind || '선수 개념 질문'),
      text: String(q.text || ''),
      purpose: q.purpose ? String(q.purpose) : '',
      lookFor: Array.isArray(q.lookFor) ? q.lookFor.map(String) : [],
      answer: String(q.answer || ''),
      ifStuck: q.ifStuck ? String(q.ifStuck) : '',
      supportLevel: 'unselected',
    })),
    basicItem:
      r.basicItem && typeof r.basicItem === 'object'
        ? {
            text: String((r.basicItem as Record<string, unknown>).text || ''),
            answer: String((r.basicItem as Record<string, unknown>).answer || ''),
          }
        : null,
  };
  normalized.sourceProblem = parseSourceProblem(r.sourceProblem);
  return { result: normalized, meta: res.meta };
}

async function callFeedbackAi(transport: AiTransport, payload: {
  unitLabel: string;
  problem: string;
  transcript: string;
  diagnosis: string;
  errorType: string;
  remedy: string;
  studentAnswer: string;
  correctAnswer: string;
  memo: string;
  scanMarksSummary: string;
  supportSummary: string;
}): Promise<{ result: FeedbackResult; meta: AiResponseMeta }> {
  const res = await transport<{ result: { strategies?: Array<{ name?: string; how?: string }> }; meta: AiResponseMeta }>(
    '/api/ai/feedback',
    { method: 'POST', body: JSON.stringify(payload) },
    { timeoutMs: clientAiTimeoutMs('feedback') },
  );
  return {
    result: {
      strategies: (res.result.strategies || [])
        .filter((s) => s?.name)
        .slice(0, 3)
        .map((s) => ({ name: String(s.name), how: String(s.how || '') })),
      usedScanSignals: Boolean(payload.scanMarksSummary && payload.scanMarksSummary !== '기록 없음'),
    },
    meta: res.meta,
  };
}

async function callSimplerQuestionAi(transport: AiTransport, payload: {
  unitLabel: string;
  originalQuestion: string;
  studentResponse: string;
  prereqCatalog: string;
  depth: number;
  parentQuestionId: string;
}): Promise<{ question: DiagnosticQuestion; meta: AiResponseMeta }> {
  const res = await transport<{ result: Record<string, unknown>; meta: AiResponseMeta }>(
    '/api/ai/simpler-question',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    { timeoutMs: clientAiTimeoutMs('simpler_question') },
  );
  const q = res.result;
  return {
    question: {
      id: `q_simpler_${Date.now()}`,
      unitId: q.unitId ? String(q.unitId) : null,
      kind: '한 단계 쉬운 질문',
      text: String(q.text || ''),
      purpose: String(q.purpose || ''),
      lookFor: Array.isArray(q.lookFor) ? q.lookFor.map(String) : [],
      answer: String(q.answer || ''),
      ifStuck: String(q.ifStuck || ''),
      supportLevel: 'unselected',
      parentQuestionId: payload.parentQuestionId,
      simplerDepth: payload.depth,
    },
    meta: res.meta,
  };
}

/** What a caller fixes on an item read from the Worker; the rest comes from the answer. */
type ItemFrame = {
  id: string;
  /** Used when the answer has none. */
  title: string;
  conceptTag: string;
  /** The answer's kind when it names one, unless `keepDifficulty` (a revision keeps the item's kind). */
  difficulty: VariantDifficulty;
  keepDifficulty?: boolean;
  /** Used when the answer names no response kind it knows (default "math-input"). */
  responseKind?: VariantResponseKind;
  originalProblem: string;
  points: ExamPoints | undefined;
  createdAt: string;
  meta: AiResponseMeta;
};

const isDifficulty = (v: unknown): v is VariantDifficulty => v === 'numbers' || v === 'same' || v === 'similar' || v === 'harder';

/**
 * One item as the Worker sends it (「AI 동형문항 만들기」 or 「문항 수정하기」), read into a ReconstructedItem and checked
 * again here — the calculation, and the figure through the same repairing gate and the answer guard (with the box)
 * the server ran, as defence in depth. A figure that fails here is left out with a warning.
 */
function itemFromServer(raw: Record<string, unknown>, frame: ItemFrame): ReconstructedItem {
  const ansObj = (raw.answer && typeof raw.answer === 'object' ? raw.answer : {}) as Record<string, unknown>;
  const canonical = String(ansObj.canonical || '');
  const choices = Array.isArray(raw.choices)
    ? raw.choices.map((c: Record<string, unknown>, ci: number) => ({
        id: String(c?.id || ci + 1),
        text: String(c?.text || ''),
      }))
    : [];
  const prompt = String(raw.prompt || '');
  const checkExpr = raw.checkExpr ? String(raw.checkExpr) : '';
  const checkWarning = verifyCalculationExpr(checkExpr, canonical, prompt);
  const box = parseExamBox(raw.box);
  const answer = {
    choiceId: ansObj.choiceId ? String(ansObj.choiceId) : '',
    canonical,
    acceptable: Array.isArray(ansObj.acceptable) ? ansObj.acceptable.map(String) : [],
  };

  let checkedFigure: ReconstructedItem['figure'] = null;
  let figureGuardWarning: string | null = raw.figureGuardWarning ? String(raw.figureGuardWarning) : null;
  if (raw.figure && typeof raw.figure === 'object') {
    const gated = gateAiFigure(raw.figure);
    if (gated.ok) {
      const leak = figureRevealsAnswer(gated.spec, { prompt, box, choices, answer });
      if (leak) {
        figureGuardWarning = `정답 노출 차단 가드: ${leak} (그림 자동 제외)`;
      } else {
        checkedFigure = gated.spec;
      }
    } else {
      figureGuardWarning = '도형 좌표 검증 실패로 텍스트 설명만 유지했습니다.';
    }
  }

  const checkedIllustration = checkedFigure ? null : sanitizeIllustration(raw.illustration);

  const analysisObj = (raw.analysis || {}) as Record<string, unknown>;
  return {
    id: frame.id,
    title: String(raw.title || frame.title),
    conceptTag: String(raw.conceptTag || frame.conceptTag),
    difficulty: !frame.keepDifficulty && isDifficulty(raw.difficulty) ? raw.difficulty : frame.difficulty,
    responseKind:
      raw.responseKind === 'multiple-choice' || raw.responseKind === 'text-input' || raw.responseKind === 'essay' || raw.responseKind === 'math-input'
        ? raw.responseKind
        : (frame.responseKind ?? 'math-input'),
    originalProblem: frame.originalProblem,
    prompt,
    choices,
    answer,
    hint: String(raw.hint || ''),
    explanation: String(raw.explanation || ''),
    analysis: {
      strategy: String(analysisObj.strategy || ''),
      commonMistake: String(analysisObj.commonMistake || ''),
    },
    solutionSteps: Array.isArray(raw.solutionSteps) ? raw.solutionSteps.map(String) : [],
    keptCondition: raw.keptCondition ? String(raw.keptCondition) : '',
    checkExpr,
    checkWarning,
    figureText: raw.figureText ? String(raw.figureText) : '',
    figure: checkedFigure,
    ...(checkedIllustration ? { illustration: checkedIllustration } : {}),
    figureGuardWarning,
    box,
    ...(frame.points ? { points: frame.points } : {}),
    figureRepair: parseFigureRepair(raw.figureRepair, checkedFigure, checkedIllustration),
    providerTier: frame.meta.tier,
    modelUsed: frame.meta.model,
    createdAt: frame.createdAt,
  };
}

async function callReconstructAi(transport: AiTransport, payload: {
  caseId?: string | null;
  unitId?: string | null;
  standardIds?: string[];
  unitLabel: string;
  originalProblem: string;
  diagnosis?: string;
  correctAnswer?: string;
  difficulty: VariantDifficulty;
  responseKind?: VariantResponseKind | 'auto';
  count: number;
  existingSummaries: string[];
  image?: { base64: string; mimeType: string } | null;
  /** The original problem's figure: variants keep its structure, numbers-only variants redraw it. */
  originalFigure?: FigureSpec | null;
  originalFigureText?: string;
  /** 「배점 넣기」 (`ReflectState.includePoints`). Off unless true: the items then come back without 배점. */
  includePoints?: boolean;
  /**
   * 「요청 사항」 (`ReflectState.teacherRequest`): what the teacher wants of these items, in their words. Sent only
   * when there is one (cut to 500), and given to the figure retries too, so a wish about the figure is not lost
   * when the first figure fails the check.
   */
  teacherRequest?: string;
}): Promise<{ original: string; items: ReconstructedItem[]; meta: AiResponseMeta }> {
  const teacherRequest = teacherWords(payload.teacherRequest, GENERATION_REQUEST_MAX);
  const res = await transport<{
    result: { original?: string; items?: Array<Record<string, unknown>> };
    meta: AiResponseMeta;
  }>(
    '/api/ai/reconstruct',
    {
      method: 'POST',
      body: JSON.stringify({
        ...(payload.caseId ? { caseId: payload.caseId } : {}),
        unitLabel: payload.unitLabel,
        originalProblem: payload.originalProblem,
        diagnosis: payload.diagnosis,
        correctAnswer: payload.correctAnswer,
        difficulty: payload.difficulty,
        responseKind: payload.responseKind || 'auto',
        count: payload.count,
        existingSummaries: payload.existingSummaries,
        image: payload.image,
        originalFigure: gatedFigureOrNull(payload.originalFigure),
        originalFigureText: payload.originalFigureText || undefined,
        includePoints: payload.includePoints === true,
        ...(teacherRequest ? { teacherRequest } : {}),
      }),
    },
    { timeoutMs: clientAiTimeoutMs('reconstruct') },
  );

  const rawItems = Array.isArray(res.result.items) ? res.result.items : [];
  const createdAt = new Date().toISOString();
  const drafted: ReconstructedItem[] = rawItems
    .filter((raw): raw is Record<string, unknown> => Boolean(raw && typeof raw === 'object'))
    .map((raw, idx) =>
      itemFromServer(raw, {
        id: crypto.randomUUID(),
        title: `재구성 문항 ${idx + 1}`,
        conceptTag: payload.unitLabel,
        difficulty: payload.difficulty,
        originalProblem: String(res.result.original || payload.originalProblem),
        // 배점 only when 「배점 넣기」 was on for this request (the server already left it out otherwise).
        points: pointsForNewItem(payload.includePoints, payload.difficulty, raw.points),
        createdAt,
        meta: res.meta,
      }),
    );

  // A figure that was expected but did not pass the check is asked for again (at most twice per item, two items at
  // a time), each try with the figure and the reasons of the one before. What still fails keeps `figureRepair` so
  // the teacher sees why and can try again or draw it.
  const items = await redrawMissingFigures(transport, drafted, {
    caseId: payload.caseId ?? null,
    unitLabel: payload.unitLabel,
    originalFigure: gatedFigureOrNull(payload.originalFigure),
    ...(teacherRequest ? { teacherRequest: requestForRedraw(teacherRequest) } : {}),
  });

  return {
    original: String(res.result.original || payload.originalProblem),
    items,
    meta: res.meta,
  };
}

/** The parts of an item the figure is drawn for (the answer only goes to the leak checks). */
type RedrawSource = Pick<ReconstructedItem, 'prompt' | 'box' | 'choices' | 'answer' | 'figureText' | 'difficulty' | 'responseKind'> & {
  figureRepair?: ReconstructedItem['figureRepair'];
  /** The item's figure, if it has one: with a teacher's request it goes along as `currentFigure`, the figure to change. */
  figure?: ReconstructedItem['figure'];
  /** The item's current illustration, if it has one. */
  illustration?: ReconstructedItem['illustration'];
};

/**
 * Asks AI to draw an item's figure or monochrome illustration (「그림 다시 그리기」, 「그림 만들기」,
 * 「일러스트 만들기/다시 그리기」, and the automatic retries).
 */
async function callRedrawFigureAi(transport: AiTransport, params: {
  caseId?: string | null;
  unitLabel: string;
  item: RedrawSource;
  originalFigure?: FigureSpec | null;
  teacherRequest?: string;
  drawMode?: VisualDrawMode;
  failed?: unknown;
  errors?: string[];
}): Promise<{
  figure: FigureSpec | null;
  illustration?: ItemIllustration | null;
  note: string;
  meta?: AiResponseMeta;
  failed?: unknown;
  errors?: string[];
}> {
  const { item } = params;
  const teacherRequest = teacherWords(params.teacherRequest, REDRAW_REQUEST_MAX);
  const failedBefore = params.failed !== undefined ? params.failed : item.figureRepair?.failed;
  const errorsBefore = params.errors ?? item.figureRepair?.errors ?? [];
  const choices = item.responseKind === 'multiple-choice' ? (item.choices ?? []) : [];
  const currentFigure = teacherRequest ? gatedFigureOrNull(item.figure) : null;
  const currentIllustration = sanitizeIllustration(item.illustration);
  const res = await transport<{
    result: { figure?: unknown; illustration?: unknown; note?: unknown; failed?: unknown; errors?: unknown };
    meta: AiResponseMeta;
  }>(
    '/api/ai/redraw-figure',
    {
      method: 'POST',
      body: JSON.stringify({
        ...(params.caseId ? { caseId: params.caseId } : {}),
        unitLabel: params.unitLabel,
        difficulty: item.difficulty,
        prompt: item.prompt,
        box: item.box ?? null,
        choices,
        answer: item.answer,
        figureText: item.figureText || '',
        originalFigure: gatedFigureOrNull(params.originalFigure),
        failed: failedBefore && typeof failedBefore === 'object' ? failedBefore : null,
        errors: errorsBefore.map((e) => String(e).slice(0, 300)).slice(0, 8),
        ...(params.drawMode ? { drawMode: params.drawMode } : {}),
        ...(teacherRequest ? { teacherRequest } : {}),
        ...(currentFigure ? { currentFigure } : {}),
        ...(currentIllustration ? { currentIllustration } : {}),
      }),
    },
    { timeoutMs: clientAiTimeoutMs('reconstruct') },
  );
  const result = res.result ?? {};
  let figure = gatedFigureOrNull(result.figure);
  let note = typeof result.note === 'string' ? result.note.slice(0, 300) : '';
  let failed: unknown = result.failed && typeof result.failed === 'object' ? result.failed : undefined;
  let errors = Array.isArray(result.errors) ? result.errors.map((e) => String(e).slice(0, 300)).filter(Boolean).slice(0, 6) : [];
  if (figure) {
    const leak = figureRevealsAnswer(figure, { prompt: item.prompt, box: item.box ?? null, choices, answer: item.answer });
    if (leak) {
      failed = figure;
      errors = [`그림에 정답이 드러났어요: ${leak}`];
      note = `그림에 정답이 드러나 쓰지 않았어요: ${leak}`;
      figure = null;
    }
  }
  if (figure) return { figure, illustration: null, note: '', meta: res.meta };
  const illustration = sanitizeIllustration(result.illustration);
  if (illustration) return { figure: null, illustration, note: '', meta: res.meta };
  return {
    figure: null,
    illustration: null,
    note:
      note ||
      (params.drawMode === 'illustration'
        ? '일러스트를 만들지 못했어요. 요청을 바꿔 다시 시도해 주세요.'
        : '그림을 그리지 못했어요. 그림 편집으로 직접 고쳐 주세요.'),
    meta: res.meta,
    ...(failed !== undefined ? { failed } : {}),
    ...(errors.length ? { errors } : {}),
  };
}

/**
 * Items with `figureRepair` and no figure are asked for their figure again: at most `FIGURE_RETRIES` tries per item,
 * two items at a time, each try with the previous try's failed figure and reasons. A call that throws (AI busy, out
 * of quota, signed out) ends that item's tries; it keeps its note and the teacher can press 「그림 다시 그리기」.
 * `refuse` may turn down a figure that passed (with the reason, which the next try is given like the gate's).
 * `teacherRequest` (「요청 사항」 of the generation, at most 200) goes with every try.
 */
async function redrawMissingFigures(
  transport: AiTransport,
  items: ReconstructedItem[],
  ctx: {
    caseId: string | null;
    unitLabel: string;
    originalFigure: FigureSpec | null;
    refuse?: (item: ReconstructedItem, figure: FigureSpec) => string | null;
    teacherRequest?: string;
  },
): Promise<ReconstructedItem[]> {
  const out = [...items];
  const todo = out.map((it, i) => (it.figureRepair && !it.figure && !it.illustration ? i : -1)).filter((i) => i >= 0);
  const redrawOne = async (i: number) => {
    let failed = out[i].figureRepair?.failed;
    let errors = out[i].figureRepair?.errors ?? [];
    for (let attempt = 0; attempt < FIGURE_RETRIES; attempt += 1) {
      let tried: Awaited<ReturnType<typeof callRedrawFigureAi>>;
      try {
        tried = await callRedrawFigureAi(transport, { caseId: ctx.caseId, unitLabel: ctx.unitLabel, item: out[i], originalFigure: ctx.originalFigure, failed: failed ?? null, errors, ...(ctx.teacherRequest ? { teacherRequest: ctx.teacherRequest } : {}) });
      } catch (error) {
        if (error instanceof AiJobYield) throw error;
        return;
      }
      const refused = tried.figure ? (ctx.refuse?.(out[i], tried.figure) ?? null) : null;
      if (tried.figure && !refused) {
        out[i] = { ...out[i], figure: tried.figure, illustration: null, figureRepair: null, figureGuardWarning: null };
        return;
      }
      if (tried.illustration) {
        out[i] = { ...out[i], figure: null, illustration: tried.illustration, figureRepair: null, figureGuardWarning: null };
        return;
      }
      if (tried.figure && refused) tried = { ...tried, figure: null, note: refused, failed: tried.figure, errors: [refused] };
      // What this try wrote and why it failed go to the next one (a try that drew nothing keeps the earlier figure).
      if (tried.failed !== undefined) failed = tried.failed;
      errors = tried.errors?.length ? tried.errors : [tried.note];
      out[i] = {
        ...out[i],
        figureRepair: { errors: [tried.note, ...errors.filter((e) => e !== tried.note)].slice(0, 8), ...(failed !== undefined ? { failed } : {}) },
      };
    }
  };
  let next = 0;
  const worker = async () => {
    while (next < todo.length) await redrawOne(todo[next++]);
  };
  // Both repairs must reach their checkpoints before a durable alarm can suspend this job.
  const settled = await Promise.allSettled([worker(), worker()]);
  for (const task of settled) {
    if (task.status === 'rejected') throw task.reason;
  }
  return out;
}

/**
 * 「문항 수정하기」 → 「수정안 만들기」: the whole item revised the way the teacher asked (POST /api/ai/revise-item),
 * read and checked like a new item, with the item's id, kind (difficulty), 배점, original problem and creation time
 * kept. A figure that was needed but did not pass is asked for again (at most twice, with the reasons). If it still
 * fails, the item's own figure is kept when the revision states the same numbers and that figure does not show the
 * new answer; otherwise the revision has no figure and keeps `figureRepair` (so the card shows the warning and the
 * redraw tools) — an old figure with old numbers is never passed off as the new one. `figureNote` says which, in a
 * sentence for the teacher. Label positions (`figurePresentation`) stay only with the very same figure. The result
 * is a draft: nothing is saved here, and its practice record (`attempt`) starts empty.
 */
async function callReviseItemAi(transport: AiTransport, payload: {
  caseId?: string | null;
  unitLabel: string;
  item: ReconstructedItem;
  teacherRequest: string;
  originalProblem?: string;
  originalFigure?: FigureSpec | null;
  originalFigureText?: string;
}): Promise<{ item: ReconstructedItem; figureNote?: string; request: string; meta: AiResponseMeta }> {
  const current = payload.item;
  const teacherRequest = teacherWords(payload.teacherRequest, 500);
  if (!teacherRequest) throw new ApiHttpError('어떻게 고칠지 적어 주세요.', 400);
  const points = parseExamPoints(current.points);
  const currentFigure = gatedFigureOrNull(current.figure);
  const currentIllustration = !currentFigure ? sanitizeIllustration(current.illustration) : null;
  const res = await transport<{ result: { item?: unknown; illustrationNote?: unknown }; meta: AiResponseMeta }>(
    '/api/ai/revise-item',
    {
      method: 'POST',
      body: JSON.stringify({
        ...(payload.caseId ? { caseId: payload.caseId } : {}),
        unitLabel: payload.unitLabel,
        teacherRequest,
        item: {
          title: current.title,
          conceptTag: current.conceptTag,
          difficulty: current.difficulty,
          responseKind: current.responseKind,
          prompt: current.prompt,
          box: current.box ?? null,
          choices: current.choices ?? [],
          answer: current.answer,
          hint: current.hint,
          explanation: current.explanation,
          analysis: current.analysis,
          solutionSteps: current.solutionSteps,
          keptCondition: current.keptCondition ?? '',
          checkExpr: current.checkExpr ?? '',
          figureText: current.figureText ?? '',
          figure: currentFigure,
          ...(currentIllustration ? { illustration: currentIllustration } : {}),
          ...(points ? { points } : {}),
        },
        originalProblem: payload.originalProblem || undefined,
        originalFigure: gatedFigureOrNull(payload.originalFigure),
        originalFigureText: payload.originalFigureText || undefined,
      }),
    },
    { timeoutMs: clientAiTimeoutMs('reconstruct') },
  );
  const raw = res.result?.item;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ApiHttpError('AI가 수정안을 내지 못했어요. 다시 시도해 주세요.', 502);
  const drafted = itemFromServer(raw as Record<string, unknown>, {
    id: current.id,
    title: current.title,
    conceptTag: current.conceptTag,
    difficulty: current.difficulty,
    keepDifficulty: true,
    responseKind: current.responseKind,
    originalProblem: current.originalProblem,
    points,
    createdAt: current.createdAt ?? new Date().toISOString(),
    meta: res.meta,
  });
  const sameFigure = (figure: FigureSpec | null | undefined) => Boolean(figure && currentFigure && JSON.stringify(figure) === JSON.stringify(currentFigure));
  const withOwnLabels = (it: ReconstructedItem): ReconstructedItem =>
    sameFigure(it.figure) && current.figurePresentation !== undefined ? { ...it, figurePresentation: current.figurePresentation } : it;
  // A retry may bring back the figure drawn for the item as it was (old numbers): the redraw route cannot tell, so
  // it is turned down here with the reason, and the next try is told.
  const before = { numbers: statedNumbers(current.prompt, current.box), figure: currentFigure };
  let [item] = await redrawMissingFigures(transport, [withOwnLabels(drafted)], {
    caseId: payload.caseId ?? null,
    unitLabel: payload.unitLabel,
    originalFigure: gatedFigureOrNull(payload.originalFigure),
    teacherRequest: requestForRedraw(teacherRequest),
    refuse: (revisedItem, figure) => staleFigureReason(figure, before, statedNumbers(revisedItem.prompt, revisedItem.box)),
  });
  const rawRecord = raw as Record<string, unknown>;
  const serverIllustrationNote =
    typeof rawRecord.illustrationNote === 'string' && rawRecord.illustrationNote.trim()
      ? rawRecord.illustrationNote.trim().slice(0, 300)
      : typeof res.result?.illustrationNote === 'string' && res.result.illustrationNote.trim()
        ? res.result.illustrationNote.trim().slice(0, 300)
        : undefined;
  let figureNote: string | undefined = serverIllustrationNote;
  if (!item.figure && !item.illustration && item.figureRepair) {
    const reason = item.figureRepair.errors[0] || '그림이 검사를 통과하지 못했어요.';
    const sameNumbers = before.numbers.join(',') === statedNumbers(item.prompt, item.box).join(',');
    const ownStillFits =
      currentFigure && sameNumbers && !figureRevealsAnswer(currentFigure, { prompt: item.prompt, box: item.box ?? null, choices: item.choices ?? [], answer: item.answer });
    if (ownStillFits) {
      item = withOwnLabels({ ...item, figure: currentFigure, figureRepair: null, figureGuardWarning: null });
      figureNote = `고친 그림이 검사를 통과하지 못해 지금 그림을 그대로 두었어요. (${reason})`;
    } else {
      figureNote = `고친 문항에 맞는 그림을 그리지 못했어요. (${reason}) 바꾼 뒤 「그림 다시 그리기」로 다시 그려 주세요.`;
    }
  }
  return { item, ...(figureNote ? { figureNote } : {}), request: teacherRequest, meta: res.meta };
}

type ReconstructInput = Parameters<typeof callReconstructAi>[1];

export interface BatchResultSlot {
  difficulty: VariantDifficulty;
  state: 'waiting' | 'done' | 'failed';
  title?: string;
  createdItemId?: string;
  message?: string;
}

export interface AiJobExecutionOptions {
  beforeBatchSlot?: (index: number) => Promise<boolean>;
}

async function generateBatch(
  transport: AiTransport,
  input: { slots: ReconstructInput[] },
  options: AiJobExecutionOptions = {},
) {
  if (!Array.isArray(input.slots) || !input.slots.length || input.slots.length > 4) {
    throw new ApiHttpError('묶음으로 만들 문항은 1~4개를 선택해 주세요.', 400);
  }
  const slots: BatchResultSlot[] = input.slots.map(({ difficulty }) => ({ difficulty, state: 'waiting' }));
  const items: ReconstructedItem[] = [];
  const generatedSummaries: string[] = [];
  let original = input.slots[0].originalProblem;
  let meta: AiResponseMeta | undefined;
  let firstError: Error | undefined;

  for (const [index, slot] of input.slots.entries()) {
    if (options.beforeBatchSlot && !await options.beforeBatchSlot(index)) break;
    try {
      const generated = await callReconstructAi(transport, {
        ...slot,
        count: 1,
        existingSummaries: [...slot.existingSummaries, ...generatedSummaries],
      });
      const item = generated.items[0];
      if (!item) throw new ApiHttpError('생성 결과가 비어 있습니다.', 502);
      items.push(item);
      generatedSummaries.push(`${item.title}: ${item.prompt.slice(0, 90)}`);
      if (!meta) {
        meta = generated.meta;
        original = generated.original;
      }
      slots[index] = { difficulty: slot.difficulty, state: 'done', createdItemId: item.id, title: item.title };
    } catch (error) {
      if (error instanceof AiJobYield) throw error;
      const cause = error instanceof Error ? error : new Error('문항을 만들지 못했습니다.');
      slots[index] = { difficulty: slot.difficulty, state: 'failed', message: cause.message };
      firstError ??= cause;
      if ('status' in cause && [401, 402, 403].includes(Number(cause.status))) {
        if (!items.length) throw cause;
        break;
      }
    }
  }
  if (!items.length && firstError) throw firstError;
  return { original, items, meta, slots };
}

const operations = {
  scan: callScanAi,
  express: callExpressAi,
  feedback: callFeedbackAi,
  'simpler-question': callSimplerQuestionAi,
  reconstruct: callReconstructAi,
  'redraw-figure': callRedrawFigureAi,
  'revise-item': callReviseItemAi,
  batch: generateBatch,
};

type Kind = keyof typeof operations;
export type AiJobInputs = { [K in Kind]: Parameters<(typeof operations)[K]>[1] };
export type AiJobResults = { [K in Kind]: Awaited<ReturnType<(typeof operations)[K]>> };

const handlers: { [K in Kind]: (
  transport: AiTransport, input: AiJobInputs[K], options?: AiJobExecutionOptions,
) => Promise<AiJobResults[K]> } = operations;

export function executeAiJob<K extends Kind>(
  kind: K,
  input: AiJobInputs[K],
  transport: AiTransport,
  options?: AiJobExecutionOptions,
): Promise<AiJobResults[K]> {
  return handlers[kind](transport, input, options);
}

/** Database history rows use the same stable item ids that the teacher sees in the case. */
export function reconstructedItemRows(
  items: ReconstructedItem[],
  teacherId: string,
  context: Pick<ReconstructInput, 'caseId' | 'unitId' | 'standardIds'>,
) {
  return items.map((item) => ({
    id: item.id,
    case_id: context.caseId ?? null,
    teacher_id: teacherId,
    unit_id: context.unitId || null,
    standard_ids: context.standardIds || [],
    // The history table's difficulty vocabulary predates the numbers-only option.
    difficulty: item.difficulty === 'numbers' ? 'same' : item.difficulty,
    response_kind: item.responseKind,
    original_problem: item.originalProblem,
    item_payload: item,
    provider_tier: item.providerTier ?? 1,
    model_used: item.modelUsed ?? '',
  }));
}
