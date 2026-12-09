import type { AiImageInput } from '../ai/anthropic.ts';
import {
  buildExpressPrompt,
  buildFeedbackPrompt,
  buildReconstructPrompt,
  buildScanPrompt,
  buildSimplerQuestionPrompt,
  SHARED_SYSTEM_PROMPT,
} from '../ai/prompts.ts';
import { getAiProviderStatus, PersonalKeyRequiredError, runWaterfallJson } from '../ai/waterfall.ts';
import type { WorkerEnv } from '../env.ts';
import { jsonResponse } from '../securityHeaders.ts';
import { verifyTeacherAuth } from '../auth.ts';
import type { VariantDifficulty } from '../../src/types/domain.ts';

function parseImagePayload(raw: unknown): AiImageInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { base64?: unknown; mimeType?: unknown };
  if (typeof obj.base64 !== 'string' || !obj.base64.trim()) return null;
  if (obj.base64.length > 6_000_000) {
    throw new Error('이미지 크기가 너무 큽니다(최대 4MB). 자르기 후 다시 시도해 주세요.');
  }
  const mime = obj.mimeType;
  const mimeType: AiImageInput['mimeType'] =
    mime === 'image/png' || mime === 'image/webp' ? mime : 'image/jpeg';
  return { base64: obj.base64, mimeType };
}

export async function handleAiRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
): Promise<Response> {
  const user = await verifyTeacherAuth(request, env);
  const teacherId = user?.id ?? null;

  if (subpath === '/status' && request.method === 'GET') {
    const status = await getAiProviderStatus(env, teacherId);
    return jsonResponse(status);
  }

  if (request.method !== 'POST') {
    return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405);
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) {
    return jsonResponse({ error: '잘못된 JSON 요청입니다.' }, 400);
  }

  try {
    if (subpath === '/scan') {
      const prompt = buildScanPrompt({
        unitLabel: String(body.unitLabel || ''),
        unitId: String(body.unitId || ''),
        standardsText: String(body.standardsText || ''),
        problem: String(body.problem || ''),
        prereqCatalog: String(body.prereqCatalog || ''),
        bankReference: String(body.bankReference || ''),
      });
      const image = parseImagePayload(body.image);
      const { data, meta } = await runWaterfallJson({
        env,
        teacherId,
        feature: 'scan',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image,
      });
      return jsonResponse({ result: data, meta });
    }

    if (subpath === '/express') {
      const prompt = buildExpressPrompt({
        unitLabel: String(body.unitLabel || ''),
        unitId: String(body.unitId || ''),
        standardsText: String(body.standardsText || ''),
        problem: String(body.problem || ''),
        memo: String(body.memo || ''),
        fixedTranscript: body.fixedTranscript ? String(body.fixedTranscript) : undefined,
        scanSummary: body.scanSummary ? String(body.scanSummary) : undefined,
        prereqCatalog: String(body.prereqCatalog || ''),
      });
      const image = body.fixedTranscript ? null : parseImagePayload(body.image);
      const { data, meta } = await runWaterfallJson({
        env,
        teacherId,
        feature: 'express',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image,
      });
      return jsonResponse({ result: data, meta });
    }

    if (subpath === '/feedback') {
      const prompt = buildFeedbackPrompt({
        unitLabel: String(body.unitLabel || ''),
        problem: String(body.problem || ''),
        transcript: String(body.transcript || ''),
        diagnosis: String(body.diagnosis || ''),
        errorType: String(body.errorType || ''),
        remedy: String(body.remedy || ''),
        studentAnswer: String(body.studentAnswer || ''),
        correctAnswer: String(body.correctAnswer || ''),
        memo: String(body.memo || ''),
        scanMarksSummary: String(body.scanMarksSummary || ''),
        supportSummary: String(body.supportSummary || ''),
      });
      const { data, meta } = await runWaterfallJson({
        env,
        teacherId,
        feature: 'feedback',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
      });
      return jsonResponse({ result: data, meta });
    }

    if (subpath === '/simpler-question') {
      const prompt = buildSimplerQuestionPrompt({
        unitLabel: String(body.unitLabel || ''),
        originalQuestion: String(body.originalQuestion || ''),
        studentResponse: String(body.studentResponse || ''),
        prereqCatalog: String(body.prereqCatalog || ''),
        depth: Math.max(1, Math.min(2, Number(body.depth) || 1)),
      });
      const { data, meta } = await runWaterfallJson({
        env,
        teacherId,
        feature: 'simpler_question',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
      });
      return jsonResponse({ result: data, meta });
    }

    if (subpath === '/reconstruct') {
      const rawDiff = String(body.difficulty || 'same');
      const difficulty: VariantDifficulty =
        rawDiff === 'similar' || rawDiff === 'harder' ? rawDiff : 'same';
      const count = Math.max(1, Math.min(5, Number(body.count) || 1));
      const existingSummaries = Array.isArray(body.existingSummaries)
        ? body.existingSummaries.map((s) => String(s).slice(0, 180)).slice(0, 8)
        : [];
      const prompt = buildReconstructPrompt({
        unitLabel: String(body.unitLabel || ''),
        originalProblem: String(body.originalProblem || ''),
        diagnosis: body.diagnosis ? String(body.diagnosis) : undefined,
        correctAnswer: body.correctAnswer ? String(body.correctAnswer) : undefined,
        difficulty,
        count,
        existingSummaries,
      });
      const image = body.originalProblem ? null : parseImagePayload(body.image);
      const { data, meta } = await runWaterfallJson({
        env,
        teacherId,
        feature: 'reconstruct',
        system: SHARED_SYSTEM_PROMPT,
        userPrompt: prompt,
        image,
        maxTokens: 8192,
      });
      return jsonResponse({ result: data, meta });
    }

    return jsonResponse({ error: '알 수 없는 AI 경로입니다.' }, 404);
  } catch (err) {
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
    return jsonResponse(
      { error: err instanceof Error ? err.message : 'AI 처리 중 오류가 발생했습니다.' },
      500,
    );
  }
}
