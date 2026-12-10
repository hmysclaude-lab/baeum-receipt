import {
  AiTimeoutError,
  BadAiRequestError,
  IncompleteAiResponseError,
  isAbortError,
  ProviderExhaustedError,
  type AiImageInput,
  type ProviderCallResult,
} from './anthropic.ts';
import { resolveVertexThinkingLevel, type VertexThinkingLevel } from '../../src/lib/aiFeatureProfiles.ts';

/**
 * 구 계정(aimataihmys@gmail.com) Vertex 프로젝트·SA 회귀 차단 목록.
 * hmysclaude 계정의 Vertex AI SA만 허용합니다.
 */
const FORBIDDEN_VERTEX_PROJECTS = new Set(['aimataihmys-oneq-260826']);
const FORBIDDEN_VERTEX_SA_EMAILS = new Set([
  'oneq-vertex@aimataihmys-oneq-260826.iam.gserviceaccount.com',
]);

export interface VertexServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

export interface ParsedVertexConfig {
  sa: VertexServiceAccount;
  project: string;
  location: string;
  primaryModel: string;
  thinkingLevel: string;
  fallbackModel: string;
  creditCutoffMs: number;
}

export function parseServiceAccountJson(raw: string): VertexServiceAccount {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new Error('GOOGLE_VERTEX_SA_KEY가 설정되지 않았습니다.');
  let jsonText = trimmed;
  if (!trimmed.startsWith('{')) {
    try {
      jsonText = atob(trimmed);
    } catch {
      throw new Error('GOOGLE_VERTEX_SA_KEY Base64 디코딩 실패');
    }
  }
  let obj: Partial<VertexServiceAccount>;
  try {
    obj = JSON.parse(jsonText) as Partial<VertexServiceAccount>;
  } catch {
    // Never propagate raw JSON.parse error (may echo fragments of secret key)
    throw new Error('GOOGLE_VERTEX_SA_KEY JSON 파싱 실패');
  }
  if (!obj || typeof obj !== 'object' || !obj.client_email || !obj.private_key) {
    throw new Error('Vertex 서비스 계정 JSON에 client_email과 private_key가 필요합니다.');
  }
  return {
    client_email: obj.client_email,
    private_key: obj.private_key,
    project_id: obj.project_id,
    token_uri: obj.token_uri || 'https://oauth2.googleapis.com/token',
  };
}

export function parseVertexEnvConfig(env: {
  GOOGLE_VERTEX_SA_KEY?: string;
  GOOGLE_VERTEX_PROJECT?: string;
  VERTEX_LOCATION?: string;
  VERTEX_PRIMARY_MODEL?: string;
  VERTEX_THINKING_LEVEL?: string;
  VERTEX_FALLBACK_MODEL?: string;
  VERTEX_CREDITS_VALID_UNTIL?: string;
}): ParsedVertexConfig | null {
  if (!env.GOOGLE_VERTEX_SA_KEY?.trim()) return null;
  const sa = parseServiceAccountJson(env.GOOGLE_VERTEX_SA_KEY);
  const project = (env.GOOGLE_VERTEX_PROJECT || sa.project_id || '').trim();
  if (!project || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(project)) {
    throw new Error('GOOGLE_VERTEX_PROJECT 형식을 확인하세요.');
  }
  if (FORBIDDEN_VERTEX_PROJECTS.has(project) || FORBIDDEN_VERTEX_SA_EMAILS.has(sa.client_email)) {
    throw new Error('구 계정(aimataihmys) Vertex AI 프로젝트·서비스 계정은 사용할 수 없습니다.');
  }
  const location = (env.VERTEX_LOCATION || 'global').trim();
  const primaryModel = (env.VERTEX_PRIMARY_MODEL || 'gemini-4-neon').trim();
  const thinkingLevel = (env.VERTEX_THINKING_LEVEL || 'XHIGH').trim().toUpperCase();
  const fallbackModel = (env.VERTEX_FALLBACK_MODEL || 'gemini-4-hydrogen').trim();
  let creditCutoffMs = Infinity;
  if (env.VERTEX_CREDITS_VALID_UNTIL?.trim()) {
    const parsed = Date.parse(env.VERTEX_CREDITS_VALID_UNTIL.trim());
    if (!Number.isNaN(parsed)) creditCutoffMs = parsed;
  }
  return { sa, project, location, primaryModel, thinkingLevel, fallbackModel, creditCutoffMs };
}

function base64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const clean = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, '')
    .replace(/-----END [A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function computeTimeout(timeoutMs: number, deadlineMs?: number): number {
  if (!deadlineMs) return timeoutMs;
  const remaining = deadlineMs - Date.now();
  if (remaining <= 500) {
    throw new Error('AI 전체 요청 제한 시간을 초과했습니다.');
  }
  return Math.min(timeoutMs, remaining);
}

// Per-isolate OAuth token cache
let cachedToken: { email: string; token: string; expiresAt: number } | null = null;

export async function getVertexAccessToken(sa: VertexServiceAccount, deadlineMs?: number): Promise<string> {
  if (cachedToken && cachedToken.email === sa.client_email && Date.now() < cachedToken.expiresAt - 60_000) {
    return cachedToken.token;
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    }),
  );
  const signingInput = `${header}.${claim}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput));
  const assertion = `${signingInput}.${base64Url(new Uint8Array(sig))}`;

  const tokenTimeout = computeTimeout(10_000, deadlineMs);
  const res = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    signal: AbortSignal.timeout(tokenTimeout),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!res.ok || !data.access_token) {
    throw new ProviderExhaustedError('vertex', `Vertex 액세스 토큰 발급 실패 (${res.status})`, res.status);
  }
  cachedToken = {
    email: sa.client_email,
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
  };
  return data.access_token;
}

function buildVertexEndpoint(project: string, location: string, model: string): string {
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`;
}

const VERTEX_BILLING_OR_QUOTA =
  /RESOURCE_EXHAUSTED|BILLING_DISABLED|QUOTA_EXCEEDED|limit exceeded|billing account|requires billing to be enabled|free trial|insufficient.*credit/i;
const BAD_FINISH_REASONS = new Set(['MAX_TOKENS', 'SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII']);

async function callSingleVertexModel(params: {
  config: ParsedVertexConfig;
  token: string;
  model: string;
  thinkingLevel?: string;
  system: string;
  userPrompt: string;
  image?: AiImageInput | null;
  maxOutputTokens?: number;
  timeoutMs?: number;
  deadlineMs?: number;
}): Promise<ProviderCallResult> {
  const parts: Array<Record<string, unknown>> = [{ text: params.userPrompt }];
  if (params.image?.base64) {
    parts.push({
      inlineData: {
        mimeType: params.image.mimeType,
        data: params.image.base64,
      },
    });
  }

  const generationConfig: Record<string, unknown> = {
    responseMimeType: 'application/json',
    temperature: 0.35,
    maxOutputTokens: params.maxOutputTokens ?? 16384,
  };
  if (params.thinkingLevel) {
    generationConfig.thinkingConfig = {
      thinkingLevel: params.thinkingLevel,
      includeThoughts: false,
    };
  }

  const effectiveTimeout = computeTimeout(params.timeoutMs ?? 300_000, params.deadlineMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    let res: Response;
    try {
      res = await fetch(buildVertexEndpoint(params.config.project, params.config.location, params.model), {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${params.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          systemInstruction: { role: 'system', parts: [{ text: params.system }] },
          contents: [{ role: 'user', parts }],
          generationConfig,
        }),
      });
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) throw new AiTimeoutError('vertex', effectiveTimeout);
      throw err;
    }

    const data = (await res.json().catch(() => ({}))) as {
      candidates?: Array<{
        finishReason?: string;
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      modelVersion?: string;
      error?: { status?: string; message?: string; details?: Array<{ reason?: string }> };
    };

    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      const st = data?.error?.status || '';
      const detailReasons = Array.isArray(data?.error?.details)
        ? data.error.details.map((d) => d?.reason || '').join(' ')
        : '';
      // If thinkingLevel isn't accepted by the publisher model, step down XHIGH -> HIGH -> none
      if (res.status === 400 && params.thinkingLevel && /thinking/i.test(msg)) {
        return callSingleVertexModel({
          ...params,
          thinkingLevel: params.thinkingLevel === 'XHIGH' ? 'HIGH' : undefined,
        });
      }
      if (res.status === 400 || res.status === 413) {
        throw new BadAiRequestError('요청 형식 또는 이미지 크기를 확인해 주세요.', res.status);
      }
      // Classify exhaustion strictly on structured status/fields so per-model 403/404 never trips isolate-wide cooldown
      if (
        res.status === 429 ||
        st === 'RESOURCE_EXHAUSTED' ||
        (res.status === 403 && VERTEX_BILLING_OR_QUOTA.test(`${st} ${detailReasons} ${msg}`))
      ) {
        throw new ProviderExhaustedError('vertex', `Vertex AI 크레딧/한도 소진 (${res.status})`, res.status);
      }
      throw Object.assign(new Error(`Vertex AI 오류 (${res.status})`), { status: res.status });
    }

    if (controller.signal.aborted) throw new AiTimeoutError('vertex', effectiveTimeout);
    const first = data.candidates?.[0];
    if (first?.finishReason && BAD_FINISH_REASONS.has(first.finishReason)) {
      throw new IncompleteAiResponseError('vertex', first.finishReason);
    }

    const replyParts = first?.content?.parts || [];
    const text = replyParts
      .filter((p) => p && p.thought !== true && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('');
    if (!text.trim()) {
      throw new IncompleteAiResponseError('vertex', 'empty');
    }

    return {
      text,
      model: data.modelVersion || params.model,
      inputTokens: data.usageMetadata?.promptTokenCount,
      outputTokens: data.usageMetadata?.candidatesTokenCount,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function callVertexGemini(params: {
  config: ParsedVertexConfig;
  system: string;
  userPrompt: string;
  image?: AiImageInput | null;
  maxOutputTokens?: number;
  deadlineMs?: number;
  /** Per-attempt cap; the waterfall passes the feature's attempt budget. */
  timeoutMs?: number;
  /** Feature thinking level (already capped by VERTEX_THINKING_LEVEL); omitted = env level. */
  thinkingLevel?: VertexThinkingLevel;
}): Promise<ProviderCallResult> {
  if (Date.now() >= params.config.creditCutoffMs) {
    throw new ProviderExhaustedError('vertex', 'Vertex AI 크레딧 사용 기한이 만료되었습니다.', 402);
  }
  const token = await getVertexAccessToken(params.config.sa, params.deadlineMs);
  const primaryLevel = params.thinkingLevel ?? params.config.thinkingLevel;
  try {
    return await callSingleVertexModel({
      ...params,
      token,
      model: params.config.primaryModel,
      thinkingLevel: primaryLevel,
    });
  } catch (err) {
    if (err instanceof BadAiRequestError || err instanceof IncompleteAiResponseError) throw err;
    const status = (err as { status?: number }).status;
    // Try sibling fallback model on per-model 429, 403/404 (model entitlement/unavailable), or 5xx — never on timeout (status === undefined)
    const retryable =
      err instanceof ProviderExhaustedError
        ? status === 429
        : status === 429 || status === 403 || status === 404 || (status !== undefined && status >= 500);
    const fb = params.config.fallbackModel;
    if (!retryable || !fb || fb === params.config.primaryModel) throw err;
    return callSingleVertexModel({
      ...params,
      token,
      model: fb,
      // Sibling model never thinks deeper than HIGH, nor deeper than the feature asked for.
      thinkingLevel: params.thinkingLevel ? resolveVertexThinkingLevel(params.thinkingLevel, 'HIGH') : 'HIGH',
    });
  }
}

/**
 * Tier 3 BYOK Gemini (Google AI Studio personal API key)
 * Sends API key via `x-goog-api-key` header (never in URL query string).
 */
export async function callPersonalGeminiApi(params: {
  apiKey: string;
  model?: string;
  system: string;
  userPrompt: string;
  image?: AiImageInput | null;
  timeoutMs?: number;
  deadlineMs?: number;
  /** Feature thinking level; sent only to models that take `thinkingLevel` (Gemini 3 and later). */
  thinkingLevel?: VertexThinkingLevel;
  maxOutputTokens?: number;
}): Promise<ProviderCallResult> {
  const model = params.model || 'gemini-2.5-pro';
  const parts: Array<Record<string, unknown>> = [{ text: params.userPrompt }];
  if (params.image?.base64) {
    parts.push({ inlineData: { mimeType: params.image.mimeType, data: params.image.base64 } });
  }
  const generationConfig: Record<string, unknown> = {
    responseMimeType: 'application/json',
    temperature: 0.35,
    maxOutputTokens: params.maxOutputTokens ?? 8192,
  };
  if (params.thinkingLevel && /^gemini-(?:[3-9]|\d{2,})/.test(model)) {
    generationConfig.thinkingConfig = { thinkingLevel: params.thinkingLevel, includeThoughts: false };
  }
  const effectiveTimeout = computeTimeout(params.timeoutMs ?? 45_000, params.deadlineMs);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(effectiveTimeout),
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': params.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { role: 'system', parts: [{ text: params.system }] },
        contents: [{ role: 'user', parts }],
        generationConfig,
      }),
    });
  } catch (err) {
    if (isAbortError(err)) throw new AiTimeoutError('byok_gemini', effectiveTimeout);
    throw err;
  }
  const data = (await res.json().catch(() => ({}))) as {
    candidates?: Array<{
      finishReason?: string;
      content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    }>;
    error?: { message?: string };
  };
  if (!res.ok) {
    if (res.status === 400 && generationConfig.thinkingConfig && /thinking/i.test(data.error?.message || '')) {
      return callPersonalGeminiApi({ ...params, thinkingLevel: undefined });
    }
    if (res.status === 400 || res.status === 413) {
      throw new BadAiRequestError('요청 형식 또는 이미지 크기를 확인해 주세요.', res.status);
    }
    throw Object.assign(new Error(`개인 Gemini API 호출 실패 (${res.status})`), { status: res.status });
  }
  const first = data.candidates?.[0];
  if (first?.finishReason && BAD_FINISH_REASONS.has(first.finishReason)) {
    throw new IncompleteAiResponseError('byok_gemini', first.finishReason);
  }
  const text = (first?.content?.parts || [])
    .filter((p) => p.thought !== true)
    .map((p) => p.text || '')
    .join('');
  if (!text.trim()) {
    throw new IncompleteAiResponseError('byok_gemini', 'empty');
  }
  return { text, model };
}
