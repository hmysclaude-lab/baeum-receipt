import {
  BadAiRequestError,
  IncompleteAiResponseError,
  type AiImageInput,
} from '../ai/anthropic.ts';
import {
  buildExpressPrompt,
  buildFeedbackPrompt,
  buildReconstructPrompt,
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
import { gateFigure } from '../../src/lib/figure/gate.ts';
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
      return jsonResponse({ result: data, meta });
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
      return jsonResponse({ result: data, meta });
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
        rawDiff === 'similar' || rawDiff === 'harder' ? rawDiff : 'same';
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
      const prompt = buildReconstructPrompt({
        unitLabel: clip(body.unitLabel, 160),
        originalProblem,
        diagnosis: body.diagnosis ? clip(body.diagnosis, 2_000) : undefined,
        correctAnswer: body.correctAnswer ? clip(body.correctAnswer, 1_000) : undefined,
        difficulty,
        responseKind,
        count,
        existingSummaries,
      });
      const image = originalProblem ? null : parseImagePayload(body.image);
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
            const promptStr = String(item.prompt || '');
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
            if (checkWarning) item.checkWarning = checkWarning;

            if (item.figure && typeof item.figure === 'object') {
              const gated = gateFigure(item.figure);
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
                } else {
                  item.figure = gated.spec;
                }
              } else {
                item.figure = null;
                item.figureGuardWarning = '서버 도형 좌표 검증 실패로 텍스트 설명만 유지했습니다.';
              }
            }
            return item;
          })
        : [];

      return jsonResponse({ result: { ...data, items: sanitizedItems }, meta });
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
