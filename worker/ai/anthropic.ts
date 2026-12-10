import { modelAcceptsEffort, type ClaudeEffort } from '../../src/lib/aiFeatureProfiles.ts';

export class ProviderExhaustedError extends Error {
  override readonly name = 'ProviderExhaustedError';
  constructor(
    readonly provider: string,
    readonly reason: string,
    readonly status?: number,
  ) {
    super(reason);
  }
}

export class BadAiRequestError extends Error {
  override readonly name = 'BadAiRequestError';
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export class IncompleteAiResponseError extends Error {
  override readonly name = 'IncompleteAiResponseError';
  readonly billed = true;
  constructor(
    readonly provider: string,
    readonly stopReason: string,
  ) {
    super(`AI 응답이 완결되지 않았습니다 (${stopReason}).`);
  }
}

/** A provider call that hit its own time limit (AbortController), as opposed to an HTTP error. */
export class AiTimeoutError extends Error {
  override readonly name = 'AiTimeoutError';
  constructor(
    readonly provider: string,
    readonly timeoutMs: number,
  ) {
    super(`AI 응답 대기 시간(${Math.round(timeoutMs / 1000)}초)을 초과했습니다.`);
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

export interface AiImageInput {
  base64: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
}

export interface ProviderCallResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

const EXHAUSTION_PATTERN =
  /credit balance is too low|insufficient.*credit|quota|rate_limit|billing|overloaded|exceeded.*limit|spend limit/i;

function computeTimeout(timeoutMs: number, deadlineMs?: number): number {
  if (!deadlineMs) return timeoutMs;
  const remaining = deadlineMs - Date.now();
  if (remaining <= 500) {
    throw new Error('AI 전체 요청 제한 시간을 초과했습니다.');
  }
  return Math.min(timeoutMs, remaining);
}

export async function callAnthropicMessages(params: {
  apiKey: string;
  model: string;
  system: string;
  userPrompt: string;
  image?: AiImageInput | null;
  maxTokens?: number;
  timeoutMs?: number;
  deadlineMs?: number;
  /** `output_config.effort`; dropped for models that do not accept it. Opus 5.5 always thinks, so this sets its depth. */
  effort?: ClaudeEffort;
}): Promise<ProviderCallResult> {
  const content: Array<Record<string, unknown>> = [];
  if (params.image?.base64) {
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: params.image.mimeType,
        data: params.image.base64,
      },
    });
  }
  content.push({ type: 'text', text: params.userPrompt });

  const effectiveTimeout = computeTimeout(params.timeoutMs ?? 300_000, params.deadlineMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);

  const effort = params.effort && modelAcceptsEffort(params.model) ? params.effort : undefined;

  try {
    let res: Response;
    try {
      res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'x-api-key': params.apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: params.model,
          max_tokens: params.maxTokens ?? 12288,
          system: params.system,
          messages: [{ role: 'user', content }],
          ...(effort ? { output_config: { effort } } : {}),
        }),
      });
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) throw new AiTimeoutError('anthropic', effectiveTimeout);
      throw err;
    }

    const payload = (await res.json().catch(() => ({}))) as {
      content?: Array<{ type?: string; text?: string }>;
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      error?: { type?: string; message?: string };
      model?: string;
    };

    if (!res.ok) {
      const errMsg = payload?.error?.message || `HTTP ${res.status}`;
      const errType = payload?.error?.type || '';
      if (
        res.status === 402 ||
        res.status === 429 ||
        res.status === 529 ||
        EXHAUSTION_PATTERN.test(`${errType} ${errMsg}`)
      ) {
        throw new ProviderExhaustedError('anthropic', `Claude 크레딧/한도 소진 (${res.status})`, res.status);
      }
      if (res.status === 401 || res.status === 403) {
        throw new ProviderExhaustedError('anthropic', `Claude 인증 실패 (${res.status})`, res.status);
      }
      // A custom/older model that rejects `output_config.effort`: retry once without it inside the same deadline.
      if (res.status === 400 && effort && /effort|output_config/i.test(errMsg)) {
        clearTimeout(timer);
        return await callAnthropicMessages({
          ...params,
          effort: undefined,
          deadlineMs: params.deadlineMs ?? Date.now() + effectiveTimeout,
        });
      }
      if (res.status === 400 || res.status === 413) {
        throw new BadAiRequestError('요청 형식 또는 이미지 크기를 확인해 주세요.', res.status);
      }
      throw Object.assign(new Error(`Claude API 오류 (${res.status})`), { status: res.status });
    }
    if (controller.signal.aborted) throw new AiTimeoutError('anthropic', effectiveTimeout);

    if (payload.stop_reason === 'max_tokens' || payload.stop_reason === 'refusal') {
      throw new IncompleteAiResponseError('anthropic', payload.stop_reason);
    }

    const text = (payload.content || [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('');
    if (!text.trim()) {
      throw new IncompleteAiResponseError('anthropic', 'empty');
    }

    return {
      text,
      model: payload.model || params.model,
      inputTokens: payload.usage?.input_tokens,
      outputTokens: payload.usage?.output_tokens,
    };
  } finally {
    clearTimeout(timer);
  }
}
