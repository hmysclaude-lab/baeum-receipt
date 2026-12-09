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

export async function callAnthropicMessages(params: {
  apiKey: string;
  model: string;
  system: string;
  userPrompt: string;
  image?: AiImageInput | null;
  maxTokens?: number;
  timeoutMs?: number;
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 60_000);

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'x-api-key': params.apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: params.model,
        max_tokens: params.maxTokens ?? 4096,
        system: params.system,
        messages: [{ role: 'user', content }],
      }),
    });

    const payload = (await res.json().catch(() => ({}))) as {
      content?: Array<{ type?: string; text?: string }>;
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
        throw new ProviderExhaustedError('anthropic', `Claude 크레딧/한도 소진 (${errMsg})`, res.status);
      }
      if (res.status === 401 || res.status === 403) {
        throw new ProviderExhaustedError('anthropic', `Claude 키 인증 실패 (${errMsg})`, res.status);
      }
      throw new Error(`Claude API 오류 (${res.status}): ${errMsg}`);
    }

    const text = (payload.content || [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('');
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
