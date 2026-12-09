import { ProviderExhaustedError, type AiImageInput, type ProviderCallResult } from './anthropic.ts';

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
    jsonText = atob(trimmed);
  }
  const obj = JSON.parse(jsonText) as Partial<VertexServiceAccount>;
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

// Per-isolate OAuth token cache
let cachedToken: { email: string; token: string; expiresAt: number } | null = null;

async function getVertexAccessToken(sa: VertexServiceAccount): Promise<string> {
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

  const res = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !data.access_token) {
    throw new ProviderExhaustedError('vertex', `Vertex 액세스 토큰 발급 실패 (${data.error_description || res.status})`, res.status);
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

const VERTEX_EXHAUSTION = /RESOURCE_EXHAUSTED|quota|billing|credit|429|limit exceeded/i;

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
    maxOutputTokens: params.maxOutputTokens ?? 8192,
  };
  if (params.thinkingLevel) {
    generationConfig.thinkingConfig = {
      thinkingLevel: params.thinkingLevel,
      includeThoughts: false,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 85_000);
  try {
    const res = await fetch(buildVertexEndpoint(params.config.project, params.config.location, params.model), {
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

    const data = (await res.json().catch(() => ({}))) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      modelVersion?: string;
      error?: { status?: string; message?: string };
    };

    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      const st = data?.error?.status || '';
      // If XHIGH thinkingLevel isn't accepted by the publisher model, retry with HIGH
      if (res.status === 400 && params.thinkingLevel === 'XHIGH' && /thinking/i.test(msg)) {
        return callSingleVertexModel({ ...params, thinkingLevel: 'HIGH' });
      }
      if (res.status === 429 || res.status === 403 || VERTEX_EXHAUSTION.test(`${st} ${msg}`)) {
        throw new ProviderExhaustedError('vertex', `Vertex AI 크레딧/한도 소진 (${msg})`, res.status);
      }
      throw new Error(`Vertex AI 오류 (${res.status}): ${msg}`);
    }

    const replyParts = data.candidates?.[0]?.content?.parts || [];
    const text = replyParts
      .filter((p) => p && p.thought !== true && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('');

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
}): Promise<ProviderCallResult> {
  if (Date.now() >= params.config.creditCutoffMs) {
    throw new ProviderExhaustedError('vertex', 'Vertex AI 크레딧 사용 기한이 만료되었습니다.');
  }
  const token = await getVertexAccessToken(params.config.sa);
  try {
    return await callSingleVertexModel({
      ...params,
      token,
      model: params.config.primaryModel,
      thinkingLevel: params.config.thinkingLevel,
    });
  } catch (err) {
    if (err instanceof ProviderExhaustedError) throw err;
    // Secondary model retry inside Tier 2 (e.g., gemini-4-neon -> gemini-4-hydrogen)
    if (params.config.fallbackModel && params.config.fallbackModel !== params.config.primaryModel) {
      return callSingleVertexModel({
        ...params,
        token,
        model: params.config.fallbackModel,
        thinkingLevel: 'HIGH',
      });
    }
    throw err;
  }
}

/**
 * Tier 3 BYOK Gemini (Google AI Studio personal API key)
 */
export async function callPersonalGeminiApi(params: {
  apiKey: string;
  model?: string;
  system: string;
  userPrompt: string;
  image?: AiImageInput | null;
}): Promise<ProviderCallResult> {
  const model = params.model || 'gemini-2.5-pro';
  const parts: Array<Record<string, unknown>> = [{ text: params.userPrompt }];
  if (params.image?.base64) {
    parts.push({ inlineData: { mimeType: params.image.mimeType, data: params.image.base64 } });
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(params.apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { role: 'system', parts: [{ text: params.system }] },
      contents: [{ role: 'user', parts }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.35, maxOutputTokens: 8192 },
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(`개인 Gemini API 키 오류 (${res.status}): ${data?.error?.message || '요청 실패'}`);
  }
  const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  return { text, model };
}
