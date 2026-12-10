import { publisherModelPath, vertexHost, type VoiceConfig } from './config.ts';
import { VoiceUpstreamError } from './live.ts';

/**
 * Final transcript of a whole recording with a Gemini 4 model (generateContent + inline WAV).
 * Measured 2026-12-10: gemini-4-neon, thinking LOW, 10 s clip → 7.1 s, and it kept the coefficient the Live model
 * dropped ("이 괄호 와이 더하기 구" → 2(y+9)).
 */

export type VoiceMode = 'utterance' | 'answer';

export interface VoiceContext {
  /** The teacher's question the student is answering (no expected answer: it would pull the transcript). */
  question?: string;
  unit?: string;
}

const MAX_TRANSCRIPT_CHARS = 2_000;

export function buildTranscribePrompt(mode: VoiceMode, context: VoiceContext = {}): string {
  const lines = [
    '아래 녹음은 수학 수업에서 교사가 학생에게 질문한 뒤 들은 대답(또는 교사가 학생의 말을 옮겨 말한 메모)입니다.',
    '규칙:',
    '1. 들린 말을 한국어로 받아 적습니다. 학생이 틀리게 말했거나 머뭇거려도 고치거나 보태지 않습니다. 계산을 대신 하거나 정답으로 바꾸지 않습니다.',
    '2. 말로 읽은 수·식·기호는 수학 기호로 적습니다. 예: "이 괄호 와이 더하기 구" → 2(y+9), "각 엑스" → ∠x, "백이십일 도" → 121°, "삼분의 이" → 2/3, "마이너스 오" → -5.',
    '3. 알아들을 수 없는 부분은 (잘 안 들림)으로 적고 짐작해 채우지 않습니다.',
    '4. 아무 말도 들리지 않으면 아무것도 출력하지 않습니다.',
    '5. 받아 적은 글만 출력합니다. 따옴표, 머리말, 설명을 붙이지 않습니다.',
  ];
  if (mode === 'answer') {
    lines.push(
      '6. 이 칸은 답을 적는 칸입니다. 학생이 최종 답으로 말한 것만 적습니다(예: -3/2, 12, x=5). 답을 말하다 바꾸면 마지막 답만 적고, 풀이 과정 말은 뺍니다.',
    );
  }
  const unit = (context.unit || '').trim().slice(0, 120);
  const question = (context.question || '').trim().slice(0, 600);
  if (unit || question) {
    lines.push('', '참고(낱말·기호를 알아듣는 데만 쓰고, 이 내용을 받아 적은 글에 덧붙이지 마세요):');
    if (unit) lines.push(`- 단원: ${unit}`);
    if (question) lines.push(`- 교사가 한 질문: ${question}`);
  }
  return lines.join('\n');
}

/** Strips wrappers a model sometimes adds (code fences, quotes, "전사:" labels) and caps the length. */
export function cleanTranscript(text: string): string {
  let t = text.trim();
  t = t.replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '');
  t = t.replace(/^(전사|받아\s*적은\s*글|transcript)\s*[:：]\s*/i, '');
  if (/^["“'‘].*["”'’]$/s.test(t) && t.length > 2) t = t.slice(1, -1).trim();
  if (/^\(?\s*(말\s*없음|무음|silence)\s*\)?$/i.test(t)) return '';
  return t.slice(0, MAX_TRANSCRIPT_CHARS);
}

export interface TranscribeResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  /** How many requests were sent (2 when the hedge started). */
  attempts: number;
  /** Which request answered (0 = first, 1 = hedge). */
  winner: number;
}

/**
 * Gemini 4 Neon usually answers in 6–9 s but sometimes takes ~50 s (measured 2026-12-10: 52.9 / 8.0 / 6.2 / 6.6 s,
 * same text each time). So when the first request is still running after `hedgeAfterMs`, or fails early, one more
 * identical request starts and the first answer wins; the other is aborted. `reserveExtraAttempt` must agree
 * (usage ledger row) before the second request is sent.
 */
export async function transcribeWithGemini(params: {
  config: Pick<VoiceConfig, 'vertex' | 'transcribeLocation' | 'transcribeModel'>;
  accessToken: string;
  wavBase64: string;
  mode: VoiceMode;
  context?: VoiceContext;
  timeoutMs?: number;
  hedgeAfterMs?: number;
  reserveExtraAttempt?: () => Promise<boolean>;
}): Promise<TranscribeResult> {
  const { config } = params;
  const url = `https://${vertexHost(config.transcribeLocation)}/v1/${publisherModelPath(
    config.vertex.project,
    config.transcribeLocation,
    config.transcribeModel,
  )}:generateContent`;
  const deadline = Date.now() + (params.timeoutMs ?? 45_000);
  const body = (withThinking: boolean) =>
    JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'audio/wav', data: params.wavBase64 } },
            { text: buildTranscribePrompt(params.mode, params.context) },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 4096,
        ...(withThinking ? { thinkingConfig: { thinkingLevel: 'LOW' } } : {}),
      },
    });

  const post = async (withThinking: boolean, signal: AbortSignal): Promise<Response> => {
    try {
      return await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${params.accessToken}`, 'Content-Type': 'application/json' },
        body: body(withThinking),
        signal,
      });
    } catch {
      throw new VoiceUpstreamError('transcribe_timeout', 'timeout');
    }
  };

  const attemptOnce = async (signal: AbortSignal): Promise<Omit<TranscribeResult, 'attempts' | 'winner'>> => {
    let res = await post(true, signal);
    if (res.status === 400) {
      // A model without thinkingLevel support rejects the field: retry once without it.
      const errText = await res.text().catch(() => '');
      if (/thinking/i.test(errText)) res = await post(false, signal);
      else throw new VoiceUpstreamError('transcribe_status_400', 'upstream');
    }
    if (!res.ok) throw new VoiceUpstreamError(`transcribe_status_${res.status}`, 'upstream');
    const data = (await res.json().catch(() => null)) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
      modelVersion?: string;
    } | null;
    if (!data) throw new VoiceUpstreamError('transcribe_bad_json', 'upstream');
    const parts = data.candidates?.[0]?.content?.parts || [];
    const usage = data.usageMetadata;
    return {
      text: cleanTranscript(parts.filter((p) => !p.thought).map((p) => p.text || '').join('')),
      model: data.modelVersion || config.transcribeModel,
      inputTokens: usage?.promptTokenCount,
      outputTokens:
        usage?.candidatesTokenCount !== undefined ? usage.candidatesTokenCount + (usage.thoughtsTokenCount || 0) : undefined,
    };
  };

  const controllers: AbortController[] = [];
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  return await new Promise<TranscribeResult>((resolve, reject) => {
    let settled = false;
    let attempts = 0;
    let failures = 0;
    let extraAsked = false;
    let lastError: unknown = new VoiceUpstreamError('transcribe_timeout', 'timeout');

    const cleanup = () => {
      timers.forEach((t) => clearTimeout(t));
      controllers.forEach((c) => c.abort());
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(lastError);
    };
    const launch = () => {
      const index = attempts;
      attempts += 1;
      const ctl = new AbortController();
      controllers.push(ctl);
      timers.push(setTimeout(() => ctl.abort(), Math.max(1, deadline - Date.now())));
      attemptOnce(ctl.signal).then(
        (r) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ ...r, attempts, winner: index });
        },
        (err: unknown) => {
          if (settled) return;
          lastError = err;
          failures += 1;
          if (failures < attempts) return; // the other request is still running
          void tryExtra().then((started) => {
            if (!started && failures >= attempts) fail();
          });
        },
      );
    };
    const tryExtra = async (): Promise<boolean> => {
      if (settled || extraAsked || deadline - Date.now() < 3_000) return false;
      extraAsked = true;
      const ok = params.reserveExtraAttempt ? await params.reserveExtraAttempt().catch(() => false) : true;
      if (!ok || settled) return false;
      launch();
      return true;
    };

    launch();
    timers.push(setTimeout(() => void tryExtra(), params.hedgeAfterMs ?? 12_000));
  });
}
