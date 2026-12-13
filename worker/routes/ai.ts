import {
  BadAiRequestError,
  IncompleteAiResponseError,
  type AiImageInput,
} from '../ai/anthropic.ts';
import {
  buildExpressPrompt,
  buildFeedbackPrompt,
  buildIllustrationPlanPrompt,
  buildReconstructPrompt,
  buildRedrawFigurePrompt,
  buildReviseItemPrompt,
  buildScanPrompt,
  buildSimplerQuestionPrompt,
  type ReviseItemSource,
  SHARED_SYSTEM_PROMPT,
} from '../ai/prompts.ts';
import {
  AiUpstreamUnavailableError,
  getAiProviderStatus,
  loadTeacherIllustrationAuth,
  PersonalKeyFailedError,
  PersonalKeyRequiredError,
  runWaterfallJson,
  ServiceDependencyError,
} from '../ai/waterfall.ts';
import { produceCloudIllustration } from '../ai/illustration.ts';
import { isLocalWorkerSecretConfigured, tryLocalWorkerPipeline } from '../ai/localQueue.ts';
import type { WorkerEnv } from '../env.ts';
import { jsonResponse, readBodyCapped } from '../securityHeaders.ts';
import {
  AuthServiceUnavailableError,
  checkRateLimit,
  clientIpFromRequest,
  verifyTeacherAuth,
} from '../auth.ts';
import type { AiResponseMeta, ExamPoints, VariantDifficulty, VariantResponseKind } from '../../src/types/domain.ts';
import type { FigureSpec } from '../../src/lib/figure/spec.ts';
import { gateAiFigure } from '../../src/lib/figure/normalize.ts';
import { needsFigure } from '../../src/lib/figure/needsFigure.ts';
import { figureRevealsAnswer, numberTokens } from '../../src/lib/figure/variantFigureGuard.ts';
import { verifyCalculationExpr } from '../../src/lib/rationalVerify.ts';
import {
  ILLUSTRATION_UUID_RE,
  sanitizeIllustration,
  sanitizeIllustrationPlan,
  type VisualDrawMode,
} from '../../src/lib/illustration/types.ts';
import { detachFigureReference, EXPLICIT_ILLUSTRATION_REQUEST_RE } from '../../src/lib/illustration/style.ts';

const MAX_AI_BODY_BYTES = 7_000_000;
const MAX_AI_IMAGE_B64 = 5_600_000; // ~4.2 MB decoded
/** A failed figure goes back to the client (and into the next try) only up to this size of JSON. */
const MAX_FAILED_FIGURE_JSON = 20_000;

export class PayloadTooLargeError extends Error {
  override readonly name = 'PayloadTooLargeError';
}

function clip(v: unknown, max = 6_000): string {
  return String(v ?? '').slice(0, max);
}

/**
 * The teacher's own words (「그림 다시 그리기」 request: 200, 「문항 수정하기」 and the 「요청 사항」 of 「AI 동형문항
 * 만들기」: 500): control and invisible format characters out, whitespace collapsed to single spaces, cut to `max`
 * UTF-16 units without leaving half a surrogate pair. Anything that is not text, or nothing left, is "".
 */
export function cleanTeacherRequest(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/[\ud800-\udbff]$/, '')
    .trimEnd();
}

/**
 * A figure a model wrote, kept only when it passes the repairing gate (`gateAiFigure`: the form repaired, the
 * frame of a graph fitted, contradictions refused); otherwise the gate's first reasons.
 */
function gateOrReasons(raw: unknown): { figure: FigureSpec | null; errors: string[] } {
  if (!wroteFigure(raw)) return { figure: null, errors: [] };
  const gated = gateAiFigure(raw);
  return gated.ok ? { figure: gated.spec, errors: [] } : { figure: null, errors: gated.errors.slice(0, 6).map((e) => String(e).slice(0, 300)) };
}

/** Did the model write a figure at all (an object, or a figure as JSON text)? "없음" or "" is no figure. */
function wroteFigure(raw: unknown): boolean {
  return Boolean(raw) && (typeof raw === 'object' || (typeof raw === 'string' && /[{[]/.test(raw)));
}

/** The figure that failed, to send back for the next try: only when its JSON is small enough. */
function failedFigure(raw: unknown): { failed?: unknown } {
  if (!wroteFigure(raw)) return {};
  try {
    const json = JSON.stringify(raw);
    return json && json.length <= MAX_FAILED_FIGURE_JSON ? { failed: raw } : {};
  } catch {
    return {};
  }
}

/**
 * The numbers a problem states (stem and box), in a form to compare: what `figureRevealsAnswer` counts as a number,
 * without its sign. A 수능 "(단, …)" note (원주율은 3.14, 단위) is a convention, not something drawn, and is left out.
 * Used by 「문항 수정하기」 to tell a figure that still fits from one left with the old numbers.
 * (src/lib/api.ts keeps the same lines for its fallback to the item's own figure.)
 */
function statedNumbers(stem: string, box: { items: string[] } | null): string[] {
  const text = [stem, ...(box?.items ?? [])].join('\n').replace(/\(\s*단\s*[,，][^()]*\)/g, ' ');
  return numberTokens(text).map((t) => String(Math.abs(Number(t)))).filter((t) => t !== 'NaN').sort();
}

/** Numbers drawn on a figure (caption, labels, texts, level lines). */
function figureNumbers(figure: FigureSpec): Set<string> {
  const texts = [figure.caption, ...figure.points.map((p) => p.label), ...figure.functions.map((f) => f.label), ...figure.items.map((i) => i.text)];
  for (const i of figure.items) if (i.type === 'hline' || i.type === 'vline') texts.push(...i.values.map(String));
  return new Set(numberTokens(texts.filter(Boolean).join('\n')).map((t) => String(Math.abs(Number(t)))));
}

/**
 * Why a figure cannot stand for a revised item (「문항 수정하기」): it still shows a number the item stated before and
 * no longer states, or it is the item's own figure unchanged although a stated number changed (a figure drawn with
 * no number on it is still drawn to the old sizes). Null when it may stand. src/lib/api.ts applies the same rule to
 * the figures its retries bring back.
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

/**
 * What AI read from the attached photo (`sourceProblem`), cleaned. Only when a photo was attached: without one the
 * model has nothing to read and anything it wrote would be made up.
 */
function cleanSourceProblem(raw: unknown, hadPhoto: boolean): Record<string, unknown> | null {
  if (!hadPhoto || !raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const text = typeof r.text === 'string' ? r.text.trim().slice(0, 6_000) : '';
  const { figure, errors } = gateOrReasons(r.figure);
  const figureText = typeof r.figureText === 'string' ? r.figureText.trim().slice(0, 1_000) : '';
  if (!text && !figure && !figureText) return null;
  return {
    text,
    figure,
    figureText,
    ...(errors.length ? { figureNote: `사진의 그림을 그림으로 옮기지 못했어요: ${errors[0]}` } : {}),
  };
}

/**
 * 배점 2·3·4 as a model may write it: the number, or that digit as text ("3", "3점"). Anything else is not a 배점.
 * The same rule as `parseExamPoints` in src/lib/variant.ts (that file needs DOM types, so the Worker keeps its own).
 */
function readExamPoints(raw: unknown): 2 | 3 | 4 | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*[234]\s*점?\s*$/.test(raw) ? parseInt(raw, 10) : NaN;
  return n === 2 || n === 3 || n === 4 ? n : undefined;
}

/**
 * A 수능 stem ends in "[3점]", and a model copies that into the text. The mark is taken off the end of the stem:
 * the item's 배점 lives in `points` (printed once, after the stem) or nowhere.
 */
function splitPointsMark(stem: string): { stem: string; points: 2 | 3 | 4 | undefined } {
  const m = /\[\s*([234])\s*점\s*\]\s*$/.exec(stem);
  return m ? { stem: stem.slice(0, m.index).trimEnd(), points: readExamPoints(m[1]) } : { stem, points: undefined };
}

/** (가)(나) conditions or a <보기>: 1~5 entries, or null. */
function cleanExamBox(raw: unknown): { kind: 'conditions' | 'statements'; items: string[] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind === 'statements' ? 'statements' : r.kind === 'conditions' ? 'conditions' : null;
  const items = Array.isArray(r.items) ? r.items.map((x) => (typeof x === 'string' ? x.trim().slice(0, 500) : '')).filter(Boolean).slice(0, 5) : [];
  return kind && items.length ? { kind, items } : null;
}

/** Stem, box and choices as one text (what the figure is drawn for). */
function variantProblemText(prompt: string, box: ReturnType<typeof cleanExamBox>, choices: Array<{ text: string }>): string {
  const marks = box?.kind === 'statements' ? ['ㄱ.', 'ㄴ.', 'ㄷ.', 'ㄹ.', 'ㅁ.'] : ['(가)', '(나)', '(다)', '(라)', '(마)'];
  const boxLines = box ? [box.kind === 'statements' ? '<보기>' : '', ...box.items.map((t, i) => `${marks[i]} ${t}`)].filter(Boolean) : [];
  const choiceLines = choices.length ? [choices.map((c, i) => `${'①②③④⑤⑥⑦⑧'[i] ?? i + 1} ${c.text}`).join('  ')] : [];
  return [prompt, ...boxLines, ...choiceLines].join('\n');
}

const DIFFICULTIES: readonly VariantDifficulty[] = ['numbers', 'same', 'similar', 'harder'];
const RESPONSE_KINDS: readonly VariantResponseKind[] = ['multiple-choice', 'math-input', 'text-input', 'essay'];
const isDifficulty = (v: unknown): v is VariantDifficulty => (DIFFICULTIES as readonly unknown[]).includes(v);
const isResponseKind = (v: unknown): v is VariantResponseKind => (RESPONSE_KINDS as readonly unknown[]).includes(v);

/** What the item check needs beyond the item itself: 「AI 동형문항 만들기」 and 「문항 수정하기」 differ only here. */
type ExamItemCheck = {
  /** A figure is wanted whatever the words say: the original problem had one (new items), the item had one (revision). */
  figureExpected: boolean;
  /** The teacher asked for the figure to go (revision): none is kept and none is asked for, whatever the words say. */
  figureUnwanted?: boolean;
  /** The item's 배점 from what the model wrote and a [n점] taken off the end of the stem; undefined = none. */
  points: (written: unknown, stemMark: ExamPoints | undefined) => ExamPoints | undefined;
  /** 「문항 수정하기」: what the item stated before, so a figure still showing numbers it no longer states is refused. */
  before?: { numbers: string[]; figure: FigureSpec | null };
};

/**
 * The server's checks of one item a model wrote — the same for every new item and every revised one: the [n점]
 * mark off the stem, the calculation check, five choices, the box, 배점, and the figure. A figure goes through the
 * repairing gate, then (revision) the stale-number check, then the answer guard with the box; when one was expected
 * and none passed, `figureRepair` carries the reasons and the figure that failed so the client can ask again.
 */
function checkExamItem(raw: Record<string, unknown>, check: ExamItemCheck): Record<string, unknown> {
  const item: Record<string, unknown> = { ...raw };
  const marked = splitPointsMark(String(item.prompt || ''));
  const promptStr = marked.stem;
  if (marked.points) item.prompt = promptStr;
  const ansObj = (item.answer && typeof item.answer === 'object' ? item.answer : {}) as Record<string, unknown>;
  const canonical = String(ansObj.canonical || '');
  const choices = Array.isArray(item.choices)
    ? item.choices.map((c: Record<string, unknown>, ci: number) => ({
        id: String(c?.id || ci + 1),
        text: String(c?.text || ''),
      }))
    : [];
  const answer = {
    choiceId: ansObj.choiceId ? String(ansObj.choiceId) : '',
    canonical,
    acceptable: Array.isArray(ansObj.acceptable) ? ansObj.acceptable.map(String) : [],
  };

  const checkWarning = verifyCalculationExpr(item.checkExpr ? String(item.checkExpr) : '', canonical, promptStr);
  const warnings = [checkWarning].filter(Boolean) as string[];
  if (item.responseKind === 'multiple-choice' && choices.length !== 5) {
    warnings.push(`보기가 ${choices.length}개예요. 수능형은 5개이니 편집에서 맞춰 주세요.`);
  }
  if (warnings.length) item.checkWarning = warnings.join(' ');
  const box = cleanExamBox(item.box);
  item.box = box;
  const points = check.points(item.points, marked.points);
  if (points) item.points = points;
  else delete item.points;

  // Preserve sanitized illustration / illustrationPlan unless the teacher explicitly dropped visuals.
  const illustration = !check.figureUnwanted ? sanitizeIllustration(item.illustration) : null;
  if (illustration) item.illustration = illustration;
  else delete item.illustration;

  const illustrationPlan =
    !check.figureUnwanted && !illustration ? sanitizeIllustrationPlan(item.illustrationPlan) : null;
  if (illustrationPlan) item.illustrationPlan = illustrationPlan;
  else delete item.illustrationPlan;

  const hasIllustrationOrPlan = Boolean(illustration || illustrationPlan);

  // Expected: the problem had a figure, or its words name something drawn that the pipeline can draw (a figure
  // described only in figureText counts too). Do NOT trigger figureRepair when the item has a valid illustration
  // or illustrationPlan and figure is null.
  const figureText = typeof item.figureText === 'string' ? item.figureText : '';
  const wantsFigure =
    !check.figureUnwanted &&
    !hasIllustrationOrPlan &&
    needsFigure({ stem: promptStr, box, figureText, hasOriginalFigure: check.figureExpected });
  const rawFigure = !check.figureUnwanted && wroteFigure(item.figure) ? item.figure : null;
  const repairWith = (errors: string[]) => {
    item.figure = null;
    item.figureRepair = { errors, ...failedFigure(rawFigure) };
  };
  if (!rawFigure) {
    item.figure = null;
    if (wantsFigure) repairWith(['문항에 그림이 필요한데 그림이 없었어요.']);
    return item;
  }
  const gated = gateAiFigure(rawFigure);
  if (!gated.ok) {
    item.figureGuardWarning = '서버 도형 좌표 검증 실패로 텍스트 설명만 유지했습니다.';
    repairWith(gated.errors.slice(0, 6).map((e) => String(e).slice(0, 300)));
    return item;
  }
  // Revised: a figure drawn for the item before the change (old numbers on it, or the old figure kept while the
  // numbers changed) is not the revised item's figure.
  const stale = check.before ? staleFigureReason(gated.spec, check.before, statedNumbers(promptStr, box)) : null;
  if (stale) {
    repairWith([stale]);
    return item;
  }
  const leak = figureRevealsAnswer(gated.spec, { prompt: promptStr, box, choices, answer });
  if (leak) {
    item.figureGuardWarning = `서버 정답 노출 차단: ${leak} (그림 자동 제외)`;
    repairWith([`그림에 정답이 드러나 뺐어요: ${leak}`]);
    return item;
  }
  item.figure = gated.spec;
  // A valid ati-figure/1 math figure always supersedes any simultaneous illustrationPlan.
  delete item.illustrationPlan;
  return item;
}

/**
 * Turns a planned illustration (`illustrationPlan`) into a stored `ItemIllustration` via cloud Gemini Image,
 * preserves already-uploaded illustrations (e.g. from local Mac mini worker), and applies clean text-complete
 * fallback (`detachFigureReference`) if generation/review fails on a non-required illustration.
 */
async function materializeItemIllustration(
  env: WorkerEnv,
  params: {
    teacherId: string;
    userRole: 'master' | 'teacher';
    caseId?: string | null;
    item: Record<string, unknown>;
    teacherRequest?: string;
    waitUntil?: (p: Promise<unknown>) => void;
  },
): Promise<Record<string, unknown>> {
  const item: Record<string, unknown> = { ...params.item };
  const existing = sanitizeIllustration(item.illustration);
  if (existing) {
    item.illustration = existing;
    delete item.illustrationPlan;
    delete item.illustrationNeedsCloud;
    return item;
  }
  if (item.figure) {
    delete item.illustrationPlan;
    delete item.illustrationNeedsCloud;
    return item;
  }
  const plan = sanitizeIllustrationPlan(item.illustrationPlan);
  delete item.illustrationPlan;
  delete item.illustrationNeedsCloud;
  if (!plan) {
    return item;
  }

  const stem = String(item.prompt || '');
  const ansObj = item.answer && typeof item.answer === 'object' ? (item.answer as Record<string, unknown>) : {};
  const answerCanonical = typeof ansObj.canonical === 'string' ? ansObj.canonical : '';
  const generated = await produceCloudIllustration(env, {
    teacherId: params.teacherId,
    userRole: params.userRole,
    caseId: params.caseId,
    stem,
    plan,
    answerCanonical,
    teacherRequest: params.teacherRequest,
    waitUntil: params.waitUntil,
  });

  if (generated.ok) {
    item.illustration = generated.illustration;
    delete item.figureRepair;
    delete item.figureGuardWarning;
    return item;
  }

  if (!plan.required) {
    const detached = detachFigureReference(stem);
    if (detached) item.prompt = detached;
  }
  item.illustrationNote =
    '삽화를 자동으로 만들지 못해 텍스트 문항으로 정리했어요. 필요하면 「일러스트 만들기」로 다시 시도해 주세요.';
  return item;
}

/** Materializes illustrations across a batch of items with bounded concurrency (default 2). */
async function materializeIllustrationsBatch(
  env: WorkerEnv,
  items: Array<Record<string, unknown>>,
  ctx: {
    teacherId: string;
    userRole: 'master' | 'teacher';
    caseId?: string | null;
    teacherRequest?: string;
    waitUntil?: (p: Promise<unknown>) => void;
  },
  maxConcurrency = 2,
): Promise<Array<Record<string, unknown>>> {
  const out = [...items];
  let next = 0;
  const worker = async () => {
    while (next < out.length) {
      const idx = next++;
      out[idx] = await materializeItemIllustration(env, { ...ctx, item: out[idx] });
    }
  };
  await Promise.all(Array.from({ length: Math.min(maxConcurrency, out.length) }, () => worker()));
  return out;
}

function buildLocalWorkerMeta(workerId?: string, rawModel?: unknown): AiResponseMeta {
  const base =
    typeof rawModel === 'string' && rawModel.trim()
      ? rawModel.trim().slice(0, 80)
      : workerId
        ? `local:${workerId}`
        : 'local:mac-mini';
  return {
    tier: 1,
    provider: 'anthropic',
    model: base.startsWith('local:') ? base : `local:${base}`,
  };
}

function parseOptionalCaseId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return ILLUSTRATION_UUID_RE.test(trimmed) ? trimmed : null;
}

/** The item 「문항 수정하기」 sends, cleaned for the prompt and as the fallback for what the answer leaves out. Null without a stem. */
function cleanReviseSource(raw: unknown): ReviseItemSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const prompt = text(r.prompt, 3_000);
  if (!prompt.trim()) return null;
  const ans = (r.answer && typeof r.answer === 'object' ? r.answer : {}) as Record<string, unknown>;
  const analysis = (r.analysis && typeof r.analysis === 'object' ? r.analysis : {}) as Record<string, unknown>;
  const points = readExamPoints(r.points);
  return {
    title: text(r.title, 120),
    conceptTag: text(r.conceptTag, 120),
    difficulty: isDifficulty(r.difficulty) ? r.difficulty : 'same',
    responseKind: isResponseKind(r.responseKind) ? r.responseKind : 'math-input',
    prompt,
    box: cleanExamBox(r.box),
    choices: Array.isArray(r.choices)
      ? r.choices
          .slice(0, 8)
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
          .map((c, i) => ({ id: text(c.id, 12) || String(i + 1), text: text(c.text, 300) }))
      : [],
    answer: {
      choiceId: text(ans.choiceId, 12),
      canonical: text(ans.canonical, 500),
      acceptable: Array.isArray(ans.acceptable) ? ans.acceptable.slice(0, 8).map((a) => text(a, 200)) : [],
    },
    hint: text(r.hint, 1_000),
    explanation: text(r.explanation, 4_000),
    analysis: { strategy: text(analysis.strategy, 1_000), commonMistake: text(analysis.commonMistake, 1_000) },
    solutionSteps: Array.isArray(r.solutionSteps) ? r.solutionSteps.slice(0, 8).map((s) => text(s, 600)) : [],
    keptCondition: text(r.keptCondition, 300),
    checkExpr: text(r.checkExpr, 300),
    figureText: text(r.figureText, 1_000),
    figure: gateOrReasons(r.figure).figure,
    illustration: sanitizeIllustration(r.illustration),
    ...(points ? { points } : {}),
  };
}

/** What a revision leaves out is copied from the item (the prompt asks to change only what was asked). */
const REVISE_COPIED_KEYS = ['title', 'conceptTag', 'responseKind', 'prompt', 'box', 'choices', 'answer', 'hint', 'explanation', 'analysis', 'solutionSteps', 'keptCondition', 'checkExpr', 'figureText'] as const;
/** The model's way of saying "the figure stays as it is" (the prompt asks for "keep"). */
const KEEP_FIGURE = /^\s*["']?\s*(?:keep|same|unchanged|유지|그대로)\s*["']?\s*$/i;
/**
 * The teacher asked for the figure/illustration to go ("그림은 빼고", "일러스트 없이", "삽화 삭제"): then no figure
 * or illustration is kept or asked for. Not "그림은 빼지 말고", "그림 없이도 풀 수 있게" (a hint about the figure).
 */
const FIGURE_REMOVAL = /(?:그림|일러스트|삽화)\s*(?:을|은|는|도|를)?\s*(?:빼|없애|지우|지워|삭제)(?![가-힣]*\s*(?:말|마|않))|(?:그림|일러스트|삽화)\s*없이(?!도)|(?:그림|일러스트|삽화)(?:이|가)?\s*필요\s*없/;

function parseImagePayload(raw: unknown): AiImageInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { base64?: unknown; mimeType?: unknown };
  if (typeof obj.base64 !== 'string' || !obj.base64.trim()) return null;
  const cleaned = obj.base64.replace(/\s+/g, '');
  if (cleaned.length > MAX_AI_IMAGE_B64) {
    throw new PayloadTooLargeError('이미지 크기가 너무 큽니다(최대 4MB). 자르기 후 다시 시도해 주세요.');
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    throw new BadAiRequestError('이미지 Base64 형식이 올바르지 않습니다.', 400);
  }
  const mime = obj.mimeType;
  const mimeType: AiImageInput['mimeType'] =
    mime === 'image/png' || mime === 'image/webp' ? mime : 'image/jpeg';
  return { base64: cleaned, mimeType };
}

export async function handleAiRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Response> {
  let user;
  try {
    user = await verifyTeacherAuth(request, env);
  } catch (err) {
    if (err instanceof AuthServiceUnavailableError) {
      return jsonResponse({ error: err.message }, 503);
    }
    return jsonResponse({ error: '인증 처리 중 오류가 발생했습니다.' }, 500);
  }

  if (!user) {
    return jsonResponse({ error: '승인된 교사 계정으로 로그인해야 AI 기능을 사용할 수 있습니다.' }, 401);
  }
  const teacherId = user.id;
  const ip = clientIpFromRequest(request);

  if (subpath === '/status' && request.method === 'GET') {
    if (!checkRateLimit(`ai:st:${teacherId}`, 30, 60_000)) {
      return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
    }
    try {
      const status = await getAiProviderStatus(env, teacherId, user.role, user.email);
      return jsonResponse(status);
    } catch (err) {
      console.error('ai_status_error', err);
      return jsonResponse({ error: 'AI 상태를 불러오지 못했습니다.' }, 503);
    }
  }

  if (request.method !== 'POST') {
    return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405);
  }

  // Per-teacher & per-IP burst anti-abuse guard (school NAT-friendly for approved teachers)
  if (!checkRateLimit(`ai:t:${teacherId}`, 30, 60_000) || !checkRateLimit(`ai:ip:${ip}`, 120, 60_000)) {
    return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
  }

  const bodyRes = await readBodyCapped(request, MAX_AI_BODY_BYTES);
  if (!bodyRes.ok) {
    return jsonResponse({ error: '요청 본문이 너무 큽니다(최대 7MB).' }, 413);
  }
  const rawBody = bodyRes.text;

  let body: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(rawBody);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = null;
  }
  if (!body) {
    return jsonResponse({ error: '잘못된 JSON 요청입니다.' }, 400);
  }

  return processAiOperation(env, teacherId, user.role, subpath, body, waitUntil);
}

/** Execute one validated provider operation after its caller established the teacher identity. */
export async function processAiOperation(
  env: WorkerEnv, teacherId: string, role: 'master' | 'teacher', subpath: string, body: Record<string, unknown>,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Response> {
  try {
    if (subpath === '/scan') {
      const prompt = buildScanPrompt({
        unitLabel: clip(body.unitLabel, 160),
        unitId: clip(body.unitId, 64),
        standardsText: clip(body.standardsText, 3_000),
        problem: clip(body.problem, 6_000),
        prereqCatalog: clip(body.prereqCatalog, 6_000),
        bankReference: clip(body.bankReference, 12_000),
      });
      const image = parseImagePayload(body.image);
      const { data, meta } = await runWaterfallJson({
        env,
        teacherId,
        userRole: role,
        feature: 'scan',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image,
        maxTokens: 12288,
        waitUntil,
      });
      const scanData = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
      return jsonResponse({ result: { ...scanData, sourceProblem: cleanSourceProblem(scanData.sourceProblem, Boolean(image)) }, meta });
    }

    if (subpath === '/express') {
      const fixedTranscript = body.fixedTranscript ? clip(body.fixedTranscript, 8_000) : undefined;
      const prompt = buildExpressPrompt({
        unitLabel: clip(body.unitLabel, 160),
        unitId: clip(body.unitId, 64),
        standardsText: clip(body.standardsText, 3_000),
        problem: clip(body.problem, 6_000),
        memo: clip(body.memo, 4_000),
        fixedTranscript,
        scanSummary: body.scanSummary ? clip(body.scanSummary, 4_000) : undefined,
        prereqCatalog: clip(body.prereqCatalog, 6_000),
      });
      const image = fixedTranscript ? null : parseImagePayload(body.image);
      const { data, meta } = await runWaterfallJson({
        env,
        teacherId,
        userRole: role,
        feature: 'express',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image,
        maxTokens: 12288,
        waitUntil,
      });
      const expressData = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
      return jsonResponse({ result: { ...expressData, sourceProblem: cleanSourceProblem(expressData.sourceProblem, Boolean(image)) }, meta });
    }

    if (subpath === '/feedback') {
      const prompt = buildFeedbackPrompt({
        unitLabel: clip(body.unitLabel, 160),
        problem: clip(body.problem, 6_000),
        transcript: clip(body.transcript, 8_000),
        diagnosis: clip(body.diagnosis, 2_000),
        errorType: clip(body.errorType, 80),
        remedy: clip(body.remedy, 2_000),
        studentAnswer: clip(body.studentAnswer, 1_000),
        correctAnswer: clip(body.correctAnswer, 1_000),
        memo: clip(body.memo, 4_000),
        scanMarksSummary: clip(body.scanMarksSummary, 3_000),
        supportSummary: clip(body.supportSummary, 3_000),
      });
      const { data, meta } = await runWaterfallJson({
        env,
        teacherId,
        userRole: role,
        feature: 'feedback',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        maxTokens: 12288,
        waitUntil,
      });
      return jsonResponse({ result: data, meta });
    }

    if (subpath === '/simpler-question') {
      const prompt = buildSimplerQuestionPrompt({
        unitLabel: clip(body.unitLabel, 160),
        originalQuestion: clip(body.originalQuestion, 2_000),
        studentResponse: clip(body.studentResponse, 3_000),
        prereqCatalog: clip(body.prereqCatalog, 6_000),
        depth: Math.max(1, Math.min(2, Number(body.depth) || 1)),
      });
      const { data, meta } = await runWaterfallJson({
        env,
        teacherId,
        userRole: role,
        feature: 'simpler_question',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        maxTokens: 12288,
        waitUntil,
      });
      return jsonResponse({ result: data, meta });
    }

    if (subpath === '/reconstruct') {
      const caseId = parseOptionalCaseId(body.caseId);
      const rawDiff = clip(body.difficulty || 'same', 20);
      const difficulty: VariantDifficulty =
        rawDiff === 'numbers' || rawDiff === 'similar' || rawDiff === 'harder' ? rawDiff : 'same';
      const rawKind = clip(body.responseKind || 'auto', 30);
      const responseKind =
        rawKind === 'multiple-choice' || rawKind === 'math-input' || rawKind === 'text-input' || rawKind === 'essay'
          ? rawKind
          : 'auto';
      const count = Math.max(1, Math.min(5, Number(body.count) || 1));
      const existingSummaries = Array.isArray(body.existingSummaries)
        ? body.existingSummaries.map((s) => clip(s, 180)).slice(0, 8)
        : [];
      const originalProblem = clip(body.originalProblem, 6_000);
      const originalFigure = gateOrReasons(body.originalFigure).figure;
      const originalFigureText = body.originalFigureText ? clip(body.originalFigureText, 1_000) : '';
      // 「배점 넣기」: off unless the request says true. Off means no item leaves here with a 배점.
      const includePoints = body.includePoints === true;
      // 「요청 사항」: cleaned like every request of the teacher's (cleanTeacherRequest), 500 like 「문항 수정하기」.
      const teacherRequest = cleanTeacherRequest(body.teacherRequest, 500);
      // The photo is sent only when the words are missing or the figure could only be kept as words
      // (src/lib/coreProblem.ts photoForProblem); it is the original problem, never the variants.
      const image = parseImagePayload(body.image);

      const finishReconstruct = async (
        baseData: Record<string, unknown>,
        rawItems: unknown,
        meta: AiResponseMeta,
        allowPrebuiltIllustration: boolean,
      ): Promise<Response> => {
        const sanitizedItems = Array.isArray(rawItems)
          ? rawItems
              .filter((raw): raw is Record<string, unknown> => Boolean(raw && typeof raw === 'object' && !Array.isArray(raw)))
              .map((raw) => {
                const prepared = allowPrebuiltIllustration ? raw : { ...raw, illustration: null };
                return checkExamItem(prepared, {
                  figureExpected: Boolean(originalFigure),
                  // 배점 only when the teacher asked for it; otherwise none, whatever the model wrote.
                  points: (written, stemMark) =>
                    includePoints ? (readExamPoints(written) ?? stemMark ?? (difficulty === 'harder' ? 4 : 3)) : undefined,
                });
              })
          : [];
        const materializedItems = await materializeIllustrationsBatch(
          env,
          sanitizedItems,
          { teacherId, userRole: role, caseId, teacherRequest, waitUntil },
          2,
        );
        return jsonResponse({ result: { ...baseData, items: materializedItems }, meta });
      };

      // Hybrid local-first pipeline (Mac mini worker with GPT Image 2 + g3A_11i style ref + blind verify)
      if (isLocalWorkerSecretConfigured(env)) {
        const auth = await loadTeacherIllustrationAuth(env, teacherId);
        const localRes = await tryLocalWorkerPipeline<{
          original?: string;
          items?: Array<Record<string, unknown>>;
          model?: unknown;
        }>(env, {
          teacherId,
          kind: 'reconstruct',
          personalKeyFirst: auth.personalKeyFirst,
          payload: {
            ...(caseId ? { caseId } : {}),
            unitLabel: clip(body.unitLabel, 160),
            originalProblem,
            ...(body.diagnosis ? { diagnosis: clip(body.diagnosis, 2_000) } : {}),
            ...(body.correctAnswer ? { correctAnswer: clip(body.correctAnswer, 1_000) } : {}),
            difficulty,
            responseKind,
            count,
            existingSummaries,
            originalFigure,
            originalFigureText,
            includePoints,
            ...(teacherRequest ? { teacherRequest } : {}),
            ...(image ? { image } : {}),
          },
        });
        if (localRes.usedLocal && Array.isArray(localRes.result?.items) && localRes.result.items.length > 0) {
          return finishReconstruct(
            localRes.result as Record<string, unknown>,
            localRes.result.items,
            buildLocalWorkerMeta(localRes.workerId, localRes.result.model),
            true,
          );
        }
      }

      const prompt = buildReconstructPrompt({
        unitLabel: clip(body.unitLabel, 160),
        originalProblem,
        diagnosis: body.diagnosis ? clip(body.diagnosis, 2_000) : undefined,
        correctAnswer: body.correctAnswer ? clip(body.correctAnswer, 1_000) : undefined,
        difficulty,
        responseKind,
        count,
        existingSummaries,
        originalFigure,
        originalFigureText,
        includePoints,
        ...(teacherRequest ? { teacherRequest } : {}),
      });
      const { data, meta } = await runWaterfallJson<{ original?: string; items?: Array<Record<string, unknown>> }>({
        env,
        teacherId,
        userRole: role,
        feature: 'reconstruct',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image,
        maxTokens: 16384,
        waitUntil,
      });

      // Server-side deterministic verification of every item (checkExamItem) + cloud illustration materialization
      return finishReconstruct((data && typeof data === 'object' ? data : {}) as Record<string, unknown>, data?.items, meta, false);
    }

    // 「그림 다시 그리기」 / 「그림 만들기」 / 「일러스트 만들기」 (and the client's automatic retries, at most two):
    // draws either an ati-figure/1 math figure or a CSAT monochrome textbook illustration depending on drawMode & request.
    if (subpath === '/redraw-figure') {
      const caseId = parseOptionalCaseId(body.caseId);
      const rawDiff = clip(body.difficulty || 'same', 20);
      const difficulty: VariantDifficulty =
        rawDiff === 'numbers' || rawDiff === 'similar' || rawDiff === 'harder' ? rawDiff : 'same';
      const rawMode = clip(body.drawMode || 'auto', 20);
      const drawMode: VisualDrawMode =
        rawMode === 'figure' || rawMode === 'illustration' ? rawMode : 'auto';
      const promptText = clip(body.prompt, 3_000);
      if (!promptText.trim()) return jsonResponse({ error: '그림을 그릴 문항이 없습니다.' }, 400);
      const box = cleanExamBox(body.box);
      const choices = Array.isArray(body.choices)
        ? body.choices
            .slice(0, 8)
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
            .map((c, i) => ({ id: clip(c.id, 12) || String(i + 1), text: clip(c.text, 300) }))
        : [];
      const ans = (body.answer && typeof body.answer === 'object' ? body.answer : {}) as Record<string, unknown>;
      const answer = {
        choiceId: ans.choiceId ? clip(ans.choiceId, 12) : '',
        canonical: clip(ans.canonical, 500),
        acceptable: Array.isArray(ans.acceptable) ? ans.acceptable.slice(0, 8).map((a) => clip(a, 200)) : [],
      };
      const errors = Array.isArray(body.errors) ? body.errors.slice(0, 8).map((e) => clip(e, 300)) : [];
      const teacherRequest = cleanTeacherRequest(body.teacherRequest, 200);
      const originalFigure = gateOrReasons(body.originalFigure).figure;
      const currentFigure = teacherRequest ? gateOrReasons(body.currentFigure).figure : null;
      const currentIllustration = sanitizeIllustration(body.currentIllustration);
      const figureText = body.figureText ? clip(body.figureText, 600) : '';
      const unitLabel = clip(body.unitLabel, 160);
      const problemText = variantProblemText(promptText, box, choices);

      // Hybrid local-first pipeline for redraw-figure / illustration
      if (isLocalWorkerSecretConfigured(env)) {
        const auth = await loadTeacherIllustrationAuth(env, teacherId);
        const localRes = await tryLocalWorkerPipeline<{
          figure?: unknown;
          illustration?: unknown;
          illustrationPlan?: unknown;
          note?: unknown;
          model?: unknown;
        }>(env, {
          teacherId,
          kind: 'redraw-figure',
          personalKeyFirst: auth.personalKeyFirst,
          payload: {
            ...(caseId ? { caseId } : {}),
            unitLabel,
            difficulty,
            drawMode,
            prompt: promptText,
            box,
            choices,
            answer,
            figureText,
            originalFigure,
            ...(currentFigure ? { currentFigure } : {}),
            ...(currentIllustration ? { currentIllustration } : {}),
            failed: body.failed && typeof body.failed === 'object' ? body.failed : null,
            errors,
            ...(teacherRequest ? { teacherRequest } : {}),
          },
        });
        if (localRes.usedLocal && localRes.result && typeof localRes.result === 'object') {
          const localMeta = buildLocalWorkerMeta(localRes.workerId, localRes.result.model);
          const localNote = typeof localRes.result.note === 'string' ? clip(localRes.result.note, 300) : '';
          const localIll = sanitizeIllustration(localRes.result.illustration);
          if (localIll && drawMode !== 'figure') {
            return jsonResponse({ result: { figure: null, illustration: localIll, note: localNote }, meta: localMeta });
          }
          const localPlan = drawMode !== 'figure' ? sanitizeIllustrationPlan(localRes.result.illustrationPlan) : null;
          if (localPlan) {
            const gen = await produceCloudIllustration(env, {
              teacherId,
              userRole: role,
              caseId,
              stem: promptText,
              plan: localPlan,
              answerCanonical: answer.canonical,
              teacherRequest,
              waitUntil,
            });
            if (gen.ok) {
              return jsonResponse({ result: { figure: null, illustration: gen.illustration, note: localNote }, meta: localMeta });
            }
            return jsonResponse({
              result: { figure: null, illustration: null, note: gen.error || '일러스트를 생성하지 못했어요.' },
              meta: localMeta,
            });
          }
          const drawn = gateOrReasons(localRes.result.figure);
          if (drawn.figure) {
            const leak = figureRevealsAnswer(drawn.figure, { prompt: promptText, box, choices, answer });
            if (leak) {
              return jsonResponse({
                result: {
                  figure: null,
                  note: `그림에 정답이 드러나 쓰지 않았어요: ${leak}`,
                  ...failedFigure(localRes.result.figure),
                  errors: [`그림에 정답이 드러났어요: ${leak}`.slice(0, 300)],
                },
                meta: localMeta,
              });
            }
            return jsonResponse({ result: { figure: drawn.figure, note: '' }, meta: localMeta });
          }
          if (drawn.errors.length) {
            return jsonResponse({
              result: {
                figure: null,
                note: `다시 그린 그림도 검사를 통과하지 못했어요: ${drawn.errors[0]}`,
                ...failedFigure(localRes.result.figure),
                errors: drawn.errors,
              },
              meta: localMeta,
            });
          }
          if (localNote) {
            return jsonResponse({ result: { figure: null, note: localNote }, meta: localMeta });
          }
        }
      }

      const wantsIllustrationMode =
        drawMode === 'illustration' ||
        (drawMode === 'auto' &&
          (EXPLICIT_ILLUSTRATION_REQUEST_RE.test(teacherRequest) ||
            (Boolean(currentIllustration) && !/도형|그래프|좌표/.test(teacherRequest))));

      if (wantsIllustrationMode) {
        const planPrompt = buildIllustrationPlanPrompt({
          unitLabel,
          difficulty,
          problem: problemText,
          answerCanonical: answer.canonical,
          figureText,
          ...(teacherRequest ? { teacherRequest } : {}),
          ...(currentIllustration ? { currentIllustration } : {}),
        });
        const { data, meta } = await runWaterfallJson<{ illustrationPlan?: unknown; note?: unknown }>({
          env,
          teacherId,
          userRole: role,
          feature: 'reconstruct',
          system: SHARED_SYSTEM_PROMPT,
          userPrompt: planPrompt,
          image: null,
          maxTokens: 4096,
          waitUntil,
        });
        const plan = sanitizeIllustrationPlan(data?.illustrationPlan);
        const note = typeof data?.note === 'string' && data.note.trim() ? clip(data.note, 300) : '';
        if (!plan) {
          return jsonResponse({
            result: {
              figure: null,
              illustration: null,
              note: note || '일러스트 장면을 구성하지 못했어요. 요청을 조금 더 구체적으로 적어 주세요.',
            },
            meta,
          });
        }
        const gen = await produceCloudIllustration(env, {
          teacherId,
          userRole: role,
          caseId,
          stem: promptText,
          plan,
          answerCanonical: answer.canonical,
          teacherRequest,
          waitUntil,
        });
        if (gen.ok) {
          return jsonResponse({ result: { figure: null, illustration: gen.illustration, note }, meta });
        }
        return jsonResponse({
          result: {
            figure: null,
            illustration: null,
            note: gen.error || '일러스트를 생성하지 못했어요. 잠시 후 다시 시도해 주세요.',
          },
          meta,
        });
      }

      const prompt = buildRedrawFigurePrompt({
        unitLabel,
        difficulty,
        problem: problemText,
        figureText,
        originalFigure,
        failed: body.failed && typeof body.failed === 'object' ? body.failed : null,
        errors,
        drawMode,
        ...(currentIllustration ? { currentIllustration } : {}),
        ...(teacherRequest ? { teacherRequest, currentFigure } : {}),
      });
      const { data, meta } = await runWaterfallJson<{ figure?: unknown; illustrationPlan?: unknown; note?: unknown }>({
        env,
        teacherId,
        userRole: role,
        feature: 'reconstruct',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image: null,
        maxTokens: 8192,
        waitUntil,
      });
      const drawn = gateOrReasons(data?.figure);
      if (drawn.figure) {
        const leak = figureRevealsAnswer(drawn.figure, { prompt: promptText, box, choices, answer });
        if (leak) {
          return jsonResponse({
            result: { figure: null, note: `그림에 정답이 드러나 쓰지 않았어요: ${leak}`, ...failedFigure(data?.figure), errors: [`그림에 정답이 드러났어요: ${leak}`.slice(0, 300)] },
            meta,
          });
        }
        return jsonResponse({ result: { figure: drawn.figure, note: '' }, meta });
      }
      if (drawMode !== 'figure') {
        const plan = sanitizeIllustrationPlan(data?.illustrationPlan);
        if (plan) {
          const gen = await produceCloudIllustration(env, {
            teacherId,
            userRole: role,
            caseId,
            stem: promptText,
            plan,
            answerCanonical: answer.canonical,
            teacherRequest,
            waitUntil,
          });
          if (gen.ok) {
            const note = typeof data?.note === 'string' && data.note.trim() ? clip(data.note, 300) : '';
            return jsonResponse({ result: { figure: null, illustration: gen.illustration, note }, meta });
          }
          return jsonResponse({
            result: { figure: null, illustration: null, note: gen.error || '일러스트를 생성하지 못했어요.' },
            meta,
          });
        }
      }
      if (drawn.errors.length) {
        return jsonResponse({
          result: { figure: null, note: `다시 그린 그림도 검사를 통과하지 못했어요: ${drawn.errors[0]}`, ...failedFigure(data?.figure), errors: drawn.errors },
          meta,
        });
      }
      const note = typeof data?.note === 'string' && data.note.trim() ? clip(data.note, 300) : '그림을 그리지 못했어요.';
      return jsonResponse({ result: { figure: null, note }, meta });
    }

    // 「문항 수정하기」: the whole item changed the way the teacher asked, checked exactly like a new item
    // (checkExamItem), with its kind (difficulty) and 배점 kept. Same sign-in, limits, personal-key rules and metering
    // (`reconstruct`) as 「AI 동형문항 만들기」: everything above this point and runWaterfallJson are shared.
    if (subpath === '/revise-item') {
      const caseId = parseOptionalCaseId(body.caseId);
      const teacherRequest = cleanTeacherRequest(body.teacherRequest, 500);
      if (!teacherRequest) return jsonResponse({ error: '어떻게 고칠지 적어 주세요.' }, 400);
      const current = cleanReviseSource(body.item);
      if (!current) return jsonResponse({ error: '고칠 문항이 없습니다.' }, 400);
      const unitLabel = clip(body.unitLabel, 160);
      const originalProblem = clip(body.originalProblem, 6_000);
      const originalFigure = gateOrReasons(body.originalFigure).figure;
      const originalFigureText = body.originalFigureText ? clip(body.originalFigureText, 1_000) : '';

      const finalizeRevision = async (
        answered: Record<string, unknown>,
        meta: AiResponseMeta,
        allowPrebuiltIllustration: boolean,
      ): Promise<Response> => {
        const raw: Record<string, unknown> = allowPrebuiltIllustration
          ? { ...answered }
          : { ...answered, illustration: null };
        for (const key of REVISE_COPIED_KEYS) if (raw[key] === undefined) raw[key] = current[key];
        if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
          return jsonResponse({ error: 'AI가 수정안을 내지 못했어요. 요청을 조금 바꿔 다시 시도해 주세요.' }, 502);
        }
        // The figure & illustration: keep existing unless dropped or replaced.
        const dropFigure = FIGURE_REMOVAL.test(teacherRequest);
        const hasReplacementIll = Boolean(
          sanitizeIllustration(raw.illustration) || sanitizeIllustrationPlan(raw.illustrationPlan),
        );
        if (raw.figure === undefined || raw.figure === null || (typeof raw.figure === 'string' && KEEP_FIGURE.test(raw.figure))) {
          raw.figure = dropFigure || hasReplacementIll ? null : current.figure;
        }
        if (!dropFigure && !wroteFigure(raw.figure) && !hasReplacementIll && current.illustration) {
          raw.illustration = current.illustration;
        }
        raw.difficulty = current.difficulty;
        if (!isResponseKind(raw.responseKind)) raw.responseKind = current.responseKind;
        const checked = checkExamItem(raw, {
          figureExpected: Boolean(current.figure) && !dropFigure && !hasReplacementIll,
          figureUnwanted: dropFigure,
          points: () => current.points,
          before: { numbers: statedNumbers(splitPointsMark(current.prompt).stem, current.box), figure: current.figure },
        });
        const item = await materializeItemIllustration(env, {
          teacherId,
          userRole: role,
          caseId,
          item: checked,
          teacherRequest,
          waitUntil,
        });
        return jsonResponse({ result: { item }, meta });
      };

      // Hybrid local-first pipeline for revise-item
      if (isLocalWorkerSecretConfigured(env)) {
        const auth = await loadTeacherIllustrationAuth(env, teacherId);
        const localRes = await tryLocalWorkerPipeline<{ item?: unknown; items?: unknown; model?: unknown }>(env, {
          teacherId,
          kind: 'revise-item',
          personalKeyFirst: auth.personalKeyFirst,
          payload: {
            ...(caseId ? { caseId } : {}),
            unitLabel,
            teacherRequest,
            item: current,
            originalProblem,
            originalFigure,
            originalFigureText,
          },
        });
        if (localRes.usedLocal && localRes.result && typeof localRes.result === 'object') {
          const answered =
            localRes.result.item ?? (Array.isArray(localRes.result.items) ? localRes.result.items[0] : null);
          if (answered && typeof answered === 'object' && !Array.isArray(answered)) {
            return finalizeRevision(
              answered as Record<string, unknown>,
              buildLocalWorkerMeta(localRes.workerId, localRes.result.model),
              true,
            );
          }
        }
      }

      const prompt = buildReviseItemPrompt({
        unitLabel,
        teacherRequest,
        item: current,
        originalProblem,
        originalFigure,
        originalFigureText,
      });
      const { data, meta } = await runWaterfallJson<{ item?: unknown; items?: unknown }>({
        env,
        teacherId,
        userRole: role,
        feature: 'reconstruct',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image: null,
        maxTokens: 12288,
        waitUntil,
      });
      const answered = data?.item ?? (Array.isArray(data?.items) ? data.items[0] : null);
      if (!answered || typeof answered !== 'object' || Array.isArray(answered)) {
        return jsonResponse({ error: 'AI가 수정안을 내지 못했어요. 요청을 조금 바꿔 다시 시도해 주세요.' }, 502);
      }
      return finalizeRevision(answered as Record<string, unknown>, meta, false);
    }

    return jsonResponse({ error: '알 수 없는 AI 경로입니다.' }, 404);
  } catch (err) {
    console.error('handleAiRoute_error', subpath, err);
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ error: err.message }, 413);
    }
    if (err instanceof BadAiRequestError) {
      return jsonResponse({ error: err.message }, err.status === 413 ? 413 : 400);
    }
    if (err instanceof AiUpstreamUnavailableError) {
      return jsonResponse(
        {
          code: 'AI_UPSTREAM_TIMEOUT',
          error: err.message,
          retryable: true,
        },
        504,
      );
    }
    if (err instanceof PersonalKeyRequiredError) {
      return jsonResponse(
        {
          code: 'PERSONAL_KEY_REQUIRED',
          error: err.message,
          tiersAttempted: err.tiersAttempted,
        },
        402,
      );
    }
    if (err instanceof PersonalKeyFailedError) {
      return jsonResponse(
        {
          code: 'PERSONAL_KEY_FAILED',
          error: err.message,
          tiersAttempted: err.tiersAttempted,
        },
        502,
      );
    }
    if (err instanceof ServiceDependencyError) {
      return jsonResponse({ error: err.message }, 503);
    }
    if (err instanceof IncompleteAiResponseError) {
      return jsonResponse(
        { error: 'AI 응답이 길거나 안전 정책으로 중단되었습니다. 문항 수를 줄이거나 입력을 간단히 해 다시 시도해 주세요.' },
        502,
      );
    }
    return jsonResponse({ error: 'AI 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' }, 500);
  }
}
