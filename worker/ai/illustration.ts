import type { WorkerEnv } from '../env.ts';
import { isSafeModelName } from '../../src/lib/modelCatalog.ts';
import {
  sniffImageDimensions,
  type IllustrationPlan,
  type IllustrationSource,
  type ItemIllustration,
} from '../../src/lib/illustration/types.ts';
import {
  buildIllustrationGenerationPrompt,
  buildIllustrationReviewPrompt,
  guardIllustrationPlanAgainstAnswerLeak,
  ILLUSTRATION_REVIEW_SYSTEM,
} from '../../src/lib/illustration/style.ts';
import { STYLE_REF_G3A11I_BASE64, STYLE_REF_G3A11I_MIME } from '../../src/lib/illustration/styleRefAsset.ts';
import { base64ToBytes, bytesToBase64 } from '../../src/lib/voice/pcm.ts';
import { getVertexAccessToken, parseVertexEnvConfig } from './vertex.ts';
import { loadTeacherIllustrationAuth, runWaterfallJson } from './waterfall.ts';
import { MAX_ILLUSTRATION_BYTES, storeIllustrationBytes } from '../routes/illustrations.ts';

export const DEFAULT_VERTEX_IMAGE_MODEL = 'gemini-nano-banana-3';
export const VERTEX_IMAGE_FALLBACK_CHAIN = [
  'gemini-3.1-flash-image',
  'gemini-3-pro-image',
  'gemini-2.5-flash-image',
] as const;
export const BYOK_GEMINI_IMAGE_CHAIN = [
  'gemini-nano-banana-3',
  'gemini-3.1-flash-image',
  'gemini-2.5-flash-image',
] as const;

const IMAGE_GEN_TIMEOUT_MS = 45_000;

interface GeminiImageApiResponse {
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: Array<{
        text?: string;
        inlineData?: { mimeType?: string; data?: string };
        inline_data?: { mime_type?: string; data?: string };
      }>;
    };
  }>;
  modelVersion?: string;
  error?: { message?: string; status?: string; code?: number };
}

function dedupeModels(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of models) {
    const trimmed = m.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function resolveVertexImageModelChain(env: WorkerEnv): string[] {
  const raw = (env.VERTEX_IMAGE_MODEL || '').trim();
  const primary = raw && isSafeModelName(raw) ? raw : DEFAULT_VERTEX_IMAGE_MODEL;
  return dedupeModels([primary, ...VERTEX_IMAGE_FALLBACK_CHAIN]);
}

function resolveImageLocation(env: WorkerEnv): string {
  const raw = (env.VERTEX_IMAGE_LOCATION || 'global').trim();
  return /^[a-z0-9-]+$/i.test(raw) ? raw : 'global';
}

export function buildVertexImageEndpoint(project: string, location: string, model: string): string {
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  const apiVersion = /^gemini-nano-banana-/i.test(model) ? 'v1beta1' : 'v1';
  return `https://${host}/${apiVersion}/projects/${project}/locations/${location}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

function buildImageRequestBody(promptText: string, includeImageConfig: boolean): Record<string, unknown> {
  // responseModalities MUST be ['IMAGE'] only: gemini-nano-banana-3 returns text-only when 'TEXT' is included.
  const generationConfig: Record<string, unknown> = {
    responseModalities: ['IMAGE'],
    ...(includeImageConfig ? { imageConfig: { aspectRatio: '3:2' } } : {}),
  };
  return {
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: 'Style reference image ONLY (match its Korean textbook black-and-white line-art style, line weight, character style and pure white background; do NOT copy its scene):',
          },
          {
            inlineData: {
              mimeType: STYLE_REF_G3A11I_MIME,
              data: STYLE_REF_G3A11I_BASE64,
            },
          },
          {
            text: promptText,
          },
        ],
      },
    ],
    generationConfig,
  };
}

function extractImageFromGeminiResponse(
  data: GeminiImageApiResponse,
): { bytes: Uint8Array; mimeType: 'image/png' | 'image/webp' | 'image/jpeg'; width: number; height: number } | null {
  const parts = data.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return null;
  for (const part of parts) {
    const rawB64 = part?.inlineData?.data ?? part?.inline_data?.data;
    if (typeof rawB64 !== 'string' || !rawB64.trim()) continue;
    const cleaned = rawB64.replace(/\s+/g, '');
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(cleaned);
    } catch {
      continue;
    }
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ILLUSTRATION_BYTES) continue;
    const info = sniffImageDimensions(bytes);
    if (info) {
      return { bytes, mimeType: info.mimeType, width: info.width, height: info.height };
    }
  }
  return null;
}

class ImageModelCallError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly fatalAuth?: boolean,
  ) {
    super(message);
  }
}

async function callGeminiImageEndpoint(params: {
  url: string;
  headers: Record<string, string>;
  promptText: string;
  model: string;
  providerLabel: string;
}): Promise<{
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/webp' | 'image/jpeg';
  width: number;
  height: number;
  modelUsed: string;
}> {
  const invoke = async (includeImageConfig: boolean): Promise<Response> =>
    fetch(params.url, {
      method: 'POST',
      signal: AbortSignal.timeout(IMAGE_GEN_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        ...params.headers,
      },
      body: JSON.stringify(buildImageRequestBody(params.promptText, includeImageConfig)),
    });

  let res = await invoke(true);
  let data = (await res.json().catch(() => ({}))) as GeminiImageApiResponse;

  // Some Gemini Image endpoints/models reject `imageConfig.aspectRatio`; automatically retry once without it.
  if (res.status === 400 && /imageConfig|aspectRatio/i.test(data?.error?.message || '')) {
    res = await invoke(false);
    data = (await res.json().catch(() => ({}))) as GeminiImageApiResponse;
  }

  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    const fatalAuth =
      res.status === 401 || (res.status === 400 && /API_KEY_INVALID|API key not valid/i.test(msg));
    throw new ImageModelCallError(
      `${params.providerLabel} (${params.model}) 이미지 생성 실패 (${res.status}): ${msg.slice(0, 200)}`,
      res.status,
      fatalAuth,
    );
  }

  const extracted = extractImageFromGeminiResponse(data);
  if (!extracted) {
    const reason = data.candidates?.[0]?.finishReason || 'no_image_part';
    throw new ImageModelCallError(
      `${params.providerLabel} (${params.model}) 응답에 유효한 이미지가 없습니다 (${reason}).`,
      200,
    );
  }
  return {
    ...extracted,
    modelUsed: typeof data.modelVersion === 'string' && data.modelVersion.trim() ? data.modelVersion.trim() : params.model,
  };
}

async function generateCloudImageBytes(
  env: WorkerEnv,
  teacherId: string,
  promptText: string,
): Promise<
  | {
      ok: true;
      bytes: Uint8Array;
      mimeType: 'image/png' | 'image/webp' | 'image/jpeg';
      width: number;
      height: number;
      source: IllustrationSource;
      modelUsed: string;
    }
  | { ok: false; error: string; noProvider?: boolean }
> {
  const vertexModels = resolveVertexImageModelChain(env);
  const location = resolveImageLocation(env);
  const auth = await loadTeacherIllustrationAuth(env, teacherId);

  let vertexCfg = null;
  try {
    vertexCfg = parseVertexEnvConfig(env);
  } catch (err) {
    console.error('illustration_vertex_config_error', err);
    vertexCfg = null;
  }
  const vertexUsable = Boolean(vertexCfg && Date.now() < vertexCfg.creditCutoffMs);
  const byokUsable = Boolean(auth.personalGeminiKey);

  if (!vertexUsable && !byokUsable) {
    return {
      ok: false,
      noProvider: true,
      error: '클라우드 이미지 생성 모델(Vertex AI 또는 개인 Gemini 키)이 설정되어 있지 않습니다.',
    };
  }

  const tryVertex = async () => {
    if (!vertexCfg || !vertexUsable) return null;
    const token = await getVertexAccessToken(vertexCfg.sa);
    let lastErr: unknown = null;
    for (const model of vertexModels) {
      try {
        const url = buildVertexImageEndpoint(vertexCfg.project, location, model);
        const img = await callGeminiImageEndpoint({
          url,
          headers: { Authorization: `Bearer ${token}` },
          promptText,
          model,
          providerLabel: 'Vertex Gemini Image',
        });
        console.log('illustration_image_generated', {
          provider: 'vertex-gemini-image',
          requestedModel: model,
          modelUsed: img.modelUsed,
          location,
          mimeType: img.mimeType,
          width: img.width,
          height: img.height,
          bytes: img.bytes.byteLength,
        });
        return { ...img, source: 'vertex-gemini-image' as const };
      } catch (err) {
        lastErr = err;
        console.warn('illustration_vertex_model_fallback', {
          model,
          status: err instanceof ImageModelCallError ? err.status : undefined,
          error: err instanceof Error ? err.message : String(err),
        });
        if (err instanceof ImageModelCallError && err.fatalAuth) {
          break;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Vertex AI 이미지 생성에 실패했습니다.');
  };

  const tryByokGemini = async () => {
    if (!auth.personalGeminiKey) return null;
    let lastErr: unknown = null;
    for (const model of BYOK_GEMINI_IMAGE_CHAIN) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        const img = await callGeminiImageEndpoint({
          url,
          headers: { 'x-goog-api-key': auth.personalGeminiKey },
          promptText,
          model,
          providerLabel: 'BYOK Gemini Image',
        });
        console.log('illustration_image_generated', {
          provider: 'byok-gemini-image',
          requestedModel: model,
          modelUsed: img.modelUsed,
          mimeType: img.mimeType,
          width: img.width,
          height: img.height,
          bytes: img.bytes.byteLength,
        });
        return { ...img, source: 'byok-gemini-image' as const };
      } catch (err) {
        lastErr = err;
        console.warn('illustration_byok_model_fallback', {
          model,
          status: err instanceof ImageModelCallError ? err.status : undefined,
          error: err instanceof Error ? err.message : String(err),
        });
        if (err instanceof ImageModelCallError && err.fatalAuth) {
          break;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('BYOK Gemini 이미지 생성에 실패했습니다.');
  };

  const order: Array<'byok' | 'vertex'> =
    auth.personalKeyFirst && byokUsable
      ? auth.allowFallback && vertexUsable
        ? ['byok', 'vertex']
        : ['byok']
      : vertexUsable
        ? byokUsable
          ? ['vertex', 'byok']
          : ['vertex']
        : ['byok'];

  let lastError = '삽화 이미지를 생성하지 못했습니다.';
  for (const step of order) {
    try {
      const out = step === 'vertex' ? await tryVertex() : await tryByokGemini();
      if (out) return { ok: true, ...out };
    } catch (err) {
      console.error(`illustration_generate_${step}_failed`, err);
      lastError = err instanceof Error ? err.message : lastError;
    }
  }
  return { ok: false, error: lastError };
}

export interface ReviewIllustrationResult {
  ok: boolean;
  issues: string[];
  skipped: boolean;
}

/**
 * Lightweight 1-pass Vision QA check on a generated CSAT monochrome illustration.
 * Never throws or crashes item generation: if the vision review call errors/times out,
 * accepts the already header-validated image conservatively and marks `skipped: true`.
 */
export async function reviewIllustration(
  env: WorkerEnv,
  params: {
    teacherId: string;
    userRole?: 'master' | 'teacher';
    bytes: Uint8Array;
    mimeType: 'image/png' | 'image/webp' | 'image/jpeg';
    stem: string;
    scene: string;
    allowedText?: string;
    comprehensionGoal?: string;
    mustShow?: readonly string[];
    mustHide?: readonly string[];
    answerCanonical?: string;
    waitUntil?: (p: Promise<unknown>) => void;
  },
): Promise<ReviewIllustrationResult> {
  try {
    const base64 = bytesToBase64(params.bytes);
    const { data } = await runWaterfallJson<{ ok?: unknown; issues?: unknown }>({
      env,
      teacherId: params.teacherId,
      userRole: params.userRole,
      feature: 'reconstruct',
      system: ILLUSTRATION_REVIEW_SYSTEM,
      userPrompt: buildIllustrationReviewPrompt({
        stem: params.stem,
        scene: params.scene,
        allowedText: params.allowedText,
        comprehensionGoal: params.comprehensionGoal,
        mustShow: params.mustShow,
        mustHide: params.mustHide,
        answerCanonical: params.answerCanonical,
      }),
      image: { base64, mimeType: params.mimeType },
      maxTokens: 1024,
      waitUntil: params.waitUntil,
    });
    const ok = data?.ok === true;
    const issues = Array.isArray(data?.issues)
      ? data.issues
          .map((item) => String(item ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 220))
          .filter(Boolean)
          .slice(0, 5)
      : [];
    return { ok, issues, skipped: false };
  } catch (err) {
    console.warn('illustration_review_skipped', err);
    return { ok: true, issues: [], skipped: true };
  }
}

export interface ProduceCloudIllustrationParams {
  teacherId: string;
  userRole?: 'master' | 'teacher';
  caseId?: string | null;
  stem: string;
  plan: IllustrationPlan;
  answerCanonical?: string;
  teacherRequest?: string;
  waitUntil?: (p: Promise<unknown>) => void;
}

export type ProduceCloudIllustrationResult =
  | { ok: true; illustration: ItemIllustration; modelUsed: string; reviewSkipped?: boolean; attempts: number }
  | { ok: false; issues: string[]; error: string; attempts: number };

/**
 * Generates, reviews (1-pass Vision QA + at most 1 targeted retry), and stores a CSAT-style monochrome
 * textbook illustration using Vertex AI Gemini Image (default `gemini-nano-banana-3` with fallback chain
 * `gemini-3-pro-image` -> `gemini-3.1-flash-image` -> `gemini-2.5-flash-image`) or BYOK Gemini Image,
 * anchored to the bundled g3A_11i style reference.
 */
export async function produceCloudIllustration(
  env: WorkerEnv,
  params: ProduceCloudIllustrationParams,
): Promise<ProduceCloudIllustrationResult> {
  const safePlan = guardIllustrationPlanAgainstAnswerLeak(params.plan, params.stem, params.answerCanonical);
  let prevIssues: string[] = [];

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const promptText = buildIllustrationGenerationPrompt(safePlan.scene, {
      allowedText: safePlan.allowedText,
      comprehensionGoal: safePlan.comprehensionGoal,
      mustShow: safePlan.mustShow,
      mustHide: safePlan.mustHide,
      issues: prevIssues.length ? prevIssues : undefined,
      teacherRequest: params.teacherRequest,
    });

    const gen = await generateCloudImageBytes(env, params.teacherId, promptText);
    if (!gen.ok) {
      return { ok: false, issues: prevIssues, error: gen.error, attempts: attempt };
    }

    const review = await reviewIllustration(env, {
      teacherId: params.teacherId,
      userRole: params.userRole,
      bytes: gen.bytes,
      mimeType: gen.mimeType,
      stem: params.stem,
      scene: safePlan.scene,
      allowedText: safePlan.allowedText,
      comprehensionGoal: safePlan.comprehensionGoal,
      mustShow: safePlan.mustShow,
      mustHide: safePlan.mustHide,
      answerCanonical: params.answerCanonical,
      waitUntil: params.waitUntil,
    });

    if (review.ok) {
      try {
        const illustration = await storeIllustrationBytes(env, {
          teacherId: params.teacherId,
          caseId: params.caseId,
          bytes: gen.bytes,
          alt: safePlan.alt,
          prompt: safePlan.scene,
          source: gen.source,
        });
        return {
          ok: true,
          illustration,
          modelUsed: gen.modelUsed,
          ...(review.skipped ? { reviewSkipped: true } : {}),
          attempts: attempt,
        };
      } catch (err) {
        console.error('illustration_store_failed', err);
        return {
          ok: false,
          issues: prevIssues,
          error: err instanceof Error ? err.message : '삽화 저장에 실패했습니다.',
          attempts: attempt,
        };
      }
    }

    prevIssues = review.issues.length
      ? review.issues
      : ['Match the pure monochrome Korean textbook line-art style on a solid #FFFFFF white background with zero unintended text.'];
  }

  return {
    ok: false,
    issues: prevIssues,
    error: '삽화 검수를 통과하지 못했습니다.',
    attempts: 2,
  };
}
