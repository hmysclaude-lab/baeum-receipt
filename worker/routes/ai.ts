import {
  BadAiRequestError,
  IncompleteAiResponseError,
  type AiImageInput,
} from '../ai/anthropic.ts';
import {
  buildExpressPrompt,
  buildFeedbackPrompt,
  buildReconstructPrompt,
  buildRedrawFigurePrompt,
  buildScanPrompt,
  buildSimplerQuestionPrompt,
  SHARED_SYSTEM_PROMPT,
} from '../ai/prompts.ts';
import {
  AiUpstreamUnavailableError,
  getAiProviderStatus,
  PersonalKeyFailedError,
  PersonalKeyRequiredError,
  runWaterfallJson,
  ServiceDependencyError,
} from '../ai/waterfall.ts';
import type { WorkerEnv } from '../env.ts';
import { jsonResponse, readBodyCapped } from '../securityHeaders.ts';
import {
  AuthServiceUnavailableError,
  checkRateLimit,
  clientIpFromRequest,
  verifyTeacherAuth,
} from '../auth.ts';
import type { VariantDifficulty } from '../../src/types/domain.ts';
import type { FigureSpec } from '../../src/lib/figure/spec.ts';
import { gateFigure } from '../../src/lib/figure/gate.ts';
import { completeFigureDraft } from '../../src/lib/figure/draft.ts';
import { figureRevealsAnswer } from '../../src/lib/figure/variantFigureGuard.ts';
import { verifyCalculationExpr } from '../../src/lib/rationalVerify.ts';

const MAX_AI_BODY_BYTES = 7_000_000;
const MAX_AI_IMAGE_B64 = 5_600_000; // ~4.2 MB decoded

export class PayloadTooLargeError extends Error {
  override readonly name = 'PayloadTooLargeError';
}

function clip(v: unknown, max = 6_000): string {
  return String(v ?? '').slice(0, max);
}

/** A figure kept only when it passes the gate; otherwise the gate's first reasons. */
function gateOrReasons(raw: unknown): { figure: FigureSpec | null; errors: string[] } {
  if (!raw || typeof raw !== 'object') return { figure: null, errors: [] };
  try {
    // What the model left out because it does not apply (axes of a plane figure, empty lists) is filled in first.
    const gated = gateFigure(completeFigureDraft(raw));
    return gated.ok ? { figure: gated.spec, errors: [] } : { figure: null, errors: gated.errors.slice(0, 6).map((e) => String(e).slice(0, 300)) };
  } catch {
    return { figure: null, errors: ['그림을 읽지 못했습니다.'] };
  }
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
        userRole: user.role,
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
        userRole: user.role,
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
        userRole: user.role,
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
        userRole: user.role,
        feature: 'simpler_question',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        maxTokens: 12288,
        waitUntil,
      });
      return jsonResponse({ result: data, meta });
    }

    if (subpath === '/reconstruct') {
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
      });
      // The photo is sent only when the words are missing or the figure could only be kept as words
      // (src/lib/coreProblem.ts photoForProblem); it is the original problem, never the variants.
      const image = parseImagePayload(body.image);
      const { data, meta } = await runWaterfallJson<{ original?: string; items?: Array<Record<string, unknown>> }>({
        env,
        teacherId,
        userRole: user.role,
        feature: 'reconstruct',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image,
        maxTokens: 16384,
        waitUntil,
      });

      // Server-side deterministic verification: gateFigure + figureRevealsAnswer + BigInt verifyCalculationExpr
      const sanitizedItems = Array.isArray(data?.items)
        ? data.items.map((raw) => {
            const item = { ...raw };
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

            const checkWarning = verifyCalculationExpr(
              item.checkExpr ? String(item.checkExpr) : '',
              canonical,
              promptStr,
            );
            const warnings = [checkWarning].filter(Boolean) as string[];
            if (item.responseKind === 'multiple-choice' && choices.length !== 5) {
              warnings.push(`보기가 ${choices.length}개예요. 수능형은 5개이니 편집에서 맞춰 주세요.`);
            }
            if (warnings.length) item.checkWarning = warnings.join(' ');
            const box = cleanExamBox(item.box);
            item.box = box;
            // 배점 only when the teacher asked for it; otherwise none, whatever the model wrote.
            if (includePoints) item.points = readExamPoints(item.points) ?? marked.points ?? (difficulty === 'harder' ? 4 : 3);
            else delete item.points;
            // A figure was expected: the original had one, or the stem points at one. The client asks once more.
            const wantsFigure = Boolean(originalFigure) || /그림|그래프|좌표평면/.test(promptStr);
            const rawFigure = item.figure && typeof item.figure === 'object' ? item.figure : null;
            const repairWith = (errors: string[]) => {
              const failedJson = rawFigure ? JSON.stringify(rawFigure) : '';
              item.figureRepair = { errors, ...(failedJson && failedJson.length <= 20_000 ? { failed: rawFigure } : {}) };
            };

            if (item.figure && typeof item.figure === 'object') {
              const gated = gateFigure(completeFigureDraft(item.figure));
              if (gated.ok) {
                const leak = figureRevealsAnswer(gated.spec, {
                  prompt: promptStr,
                  choices,
                  answer: {
                    choiceId: ansObj.choiceId ? String(ansObj.choiceId) : '',
                    canonical,
                    acceptable: Array.isArray(ansObj.acceptable) ? ansObj.acceptable.map(String) : [],
                  },
                });
                if (leak) {
                  item.figure = null;
                  item.figureGuardWarning = `서버 정답 노출 차단: ${leak} (그림 자동 제외)`;
                  repairWith([`그림에 정답이 드러나 뺐어요: ${leak}`]);
                } else {
                  item.figure = gated.spec;
                }
              } else {
                item.figure = null;
                item.figureGuardWarning = '서버 도형 좌표 검증 실패로 텍스트 설명만 유지했습니다.';
                repairWith(gated.errors.slice(0, 6).map((e) => String(e).slice(0, 300)));
              }
            } else if (wantsFigure && !(typeof item.figureText === 'string' && item.figureText.trim() && !originalFigure)) {
              item.figure = null;
              repairWith(['문항에 그림이 필요한데 그림이 없었어요.']);
            }
            return item;
          })
        : [];

      return jsonResponse({ result: { ...data, items: sanitizedItems }, meta });
    }

    // 「그림 다시 그리기」 (and the client's one automatic retry): one variant's figure, checked like the others.
    // Metered as `reconstruct` (the same AI budget; a new feature name would need a database change).
    if (subpath === '/redraw-figure') {
      const rawDiff = clip(body.difficulty || 'same', 20);
      const difficulty: VariantDifficulty =
        rawDiff === 'numbers' || rawDiff === 'similar' || rawDiff === 'harder' ? rawDiff : 'same';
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
      const prompt = buildRedrawFigurePrompt({
        unitLabel: clip(body.unitLabel, 160),
        difficulty,
        problem: variantProblemText(promptText, box, choices),
        figureText: body.figureText ? clip(body.figureText, 600) : '',
        originalFigure: gateOrReasons(body.originalFigure).figure,
        failed: body.failed && typeof body.failed === 'object' ? body.failed : null,
        errors,
      });
      const { data, meta } = await runWaterfallJson<{ figure?: unknown; note?: unknown }>({
        env,
        teacherId,
        userRole: user.role,
        feature: 'reconstruct',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image: null,
        maxTokens: 8192,
        waitUntil,
      });
      const drawn = gateOrReasons(data?.figure);
      if (drawn.figure) {
        const leak = figureRevealsAnswer(drawn.figure, { prompt: promptText, choices, answer });
        if (leak) return jsonResponse({ result: { figure: null, note: `그림에 정답이 드러나 쓰지 않았어요: ${leak}` }, meta });
        return jsonResponse({ result: { figure: drawn.figure, note: '' }, meta });
      }
      const note = drawn.errors.length
        ? `다시 그린 그림도 검사를 통과하지 못했어요: ${drawn.errors[0]}`
        : typeof data?.note === 'string' && data.note.trim()
          ? clip(data.note, 300)
          : '그림을 그리지 못했어요.';
      return jsonResponse({ result: { figure: null, note }, meta });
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
