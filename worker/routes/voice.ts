import type { WorkerEnv } from '../env.ts';
import {
  AuthServiceUnavailableError,
  checkRateLimit,
  clientIpFromRequest,
  verifyTeacherAuth,
  type AuthUser,
} from '../auth.ts';
import { jsonResponse, readBodyCapped } from '../securityHeaders.ts';
import { getVertexAccessToken } from '../ai/vertex.ts';
import { signLiveTicket, verifyLiveTicket } from '../live/ticket.ts';
import { parseVoiceConfig, VoiceConfigError, type VoiceConfig } from '../voice/config.ts';
import { reserveVoiceSlot, settleVoiceSlot, type VoiceErrorCode } from '../voice/ledger.ts';
import {
  buildLiveAudioMessage,
  LIVE_AUDIO_STREAM_END,
  messageText,
  openVertexLive,
  parseLiveServerMessage,
  VoiceUpstreamError,
} from '../voice/live.ts';
import { transcribeWithGemini, type VoiceContext, type VoiceMode } from '../voice/transcribe.ts';
import {
  base64ToBytes,
  bytesToBase64,
  parseWav,
  VOICE_BYTES_PER_SECOND,
  VOICE_MAX_FRAME_BYTES,
  VOICE_MIN_SECONDS,
  VOICE_SAMPLE_RATE,
} from '../../src/lib/voice/pcm.ts';

/**
 * Voice input for teacher screens (학생 응답 칸 음성 녹음·전사), Vertex AI service account only.
 *
 *   POST /api/voice/ticket      (teacher)  → { wsUrl, expiresAt, maxSeconds }  60 s ticket for the caption socket
 *   GET  /api/voice/live?ticket (socket)   live captions: browser PCM16 frames → Vertex Live → caption events
 *   POST /api/voice/transcribe  (teacher)  whole recording (WAV) → Gemini 4 final transcript
 *
 * Audio is never stored: frames are relayed, the WAV is decoded in memory and dropped after the call.
 */

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_TRANSCRIBE_BODY_BYTES = 6_500_000; // 120 s of 16 kHz PCM16 as base64 JSON is ~5.2 MB
const SILENCE_TAIL = new Uint8Array(Math.round(VOICE_BYTES_PER_SECOND * 0.6)); // lets server VAD close the last turn

type Role = 'master' | 'teacher';
const ticketScope = (role: Role) => `voice-live:${role}`;

/** ws(s):// URL on this Worker's own host (re.atimath.app is a Vercel rewrite that cannot carry WebSockets). */
function socketUrl(request: Request, path: string): string {
  const u = new URL(request.url);
  return `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}${path}`;
}

function originAllowed(request: Request, env: WorkerEnv): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  const self = new URL(request.url);
  const allowed = new Set<string>([self.origin]);
  if (env.PUBLIC_RECEIPT_ORIGIN) {
    try {
      allowed.add(new URL(env.PUBLIC_RECEIPT_ORIGIN).origin);
    } catch {
      // ignore bad config
    }
  }
  if (allowed.has(origin)) return true;
  const local = /^(localhost|127\.0\.0\.1)$/;
  try {
    return local.test(self.hostname) && local.test(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function loadConfig(env: WorkerEnv): { config: VoiceConfig } | { error: Response } {
  let config: VoiceConfig | null;
  try {
    config = parseVoiceConfig(env);
  } catch (err) {
    console.error('voice_config_error', err instanceof VoiceConfigError ? err.message : 'unknown');
    return { error: jsonResponse({ error: '음성 입력 설정을 확인해야 합니다. 관리자에게 알려 주세요.' }, 503, NO_STORE) };
  }
  if (!config) {
    return { error: jsonResponse({ error: '운영 Vertex AI가 연결되어 있지 않아 음성 입력을 쓸 수 없습니다.' }, 503, NO_STORE) };
  }
  if (Date.now() > config.vertex.creditCutoffMs) {
    return { error: jsonResponse({ error: '운영 Vertex AI 사용 기간이 끝나 음성 입력을 쓸 수 없습니다.' }, 503, NO_STORE) };
  }
  return { config };
}

const LEDGER_UNAVAILABLE = '음성 입력 사용 기록을 남기지 못해 시작하지 않았습니다. 잠시 후 다시 시도해 주세요.';

/* ------------------------------------------------------------------ live captions socket */

export async function handleVoiceLiveSocket(
  request: Request,
  env: WorkerEnv,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Response> {
  if (request.headers.get('Upgrade') !== 'websocket' || request.method !== 'GET') {
    return jsonResponse({ error: 'WebSocket 요청이 필요합니다.' }, 426, NO_STORE);
  }
  if (!originAllowed(request, env)) return jsonResponse({ error: '허용되지 않은 출처입니다.' }, 403, NO_STORE);
  const secret = env.KEY_ENCRYPTION_SECRET || '';
  if (secret.length < 16) return jsonResponse({ error: '음성 입력 서버가 설정되지 않았습니다.' }, 503, NO_STORE);

  const ticket = new URL(request.url).searchParams.get('ticket') || '';
  let role: Role = 'teacher';
  let teacherId = await verifyLiveTicket(secret, ticket, ticketScope('teacher'));
  if (!teacherId) {
    teacherId = await verifyLiveTicket(secret, ticket, ticketScope('master'));
    role = 'master';
  }
  if (!teacherId) return jsonResponse({ error: '입장권이 만료되었습니다. 다시 눌러 주세요.' }, 401, NO_STORE);
  if (!checkRateLimit(`voice:live:${teacherId}`, 40, 10 * 60_000)) {
    return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429, NO_STORE);
  }

  const loaded = loadConfig(env);
  if ('error' in loaded) return loaded.error;
  const { config } = loaded;

  const slotId = await reserveVoiceSlot(env, { teacherId, role, feature: 'voice_live', model: config.liveModel });
  if (!slotId) return jsonResponse({ error: LEDGER_UNAVAILABLE }, 503, NO_STORE);

  let upstream: WebSocket;
  try {
    const token = await getVertexAccessToken(config.vertex.sa, Date.now() + 10_000);
    upstream = await openVertexLive(config, token);
  } catch (err) {
    const code: VoiceErrorCode = err instanceof VoiceUpstreamError ? err.code : 'upstream';
    console.error('voice_live_open_failed', err instanceof Error ? err.message : 'unknown');
    const settle = settleVoiceSlot(env, slotId, { status: 'error', errorCode: code });
    if (waitUntil) waitUntil(settle);
    else await settle;
    return jsonResponse({ error: '실시간 자막을 시작하지 못했습니다.' }, 502, NO_STORE);
  }

  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  server.accept();
  runLiveSession({
    server,
    upstream,
    maxBytes: config.maxSeconds * VOICE_BYTES_PER_SECOND,
    maxSeconds: config.maxSeconds,
    onFinish: (result) => {
      const settle = settleVoiceSlot(env, slotId, {
        status: result.audioBytes > 0 ? 'ok' : 'error',
        model: config.liveModel,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        errorCode: result.audioBytes > 0 ? (result.errorCode ?? null) : 'client_gone',
      });
      if (waitUntil) waitUntil(settle);
      console.log('voice_live_session', {
        seconds: Math.round(result.audioBytes / VOICE_BYTES_PER_SECOND),
        captions: result.captions,
        reason: result.reason,
      });
    },
  });
  return new Response(null, { status: 101, webSocket: client });
}

function setArrayBufferMode(ws: WebSocket): void {
  try {
    (ws as unknown as { binaryType?: string }).binaryType = 'arraybuffer';
  } catch {
    // runtimes without binaryType keep their default; Blob frames are still handled
  }
}

interface LiveSessionResult {
  audioBytes: number;
  captions: number;
  inputTokens?: number;
  outputTokens?: number;
  errorCode?: VoiceErrorCode;
  reason: string;
}

/** Relays browser PCM to Vertex Live and caption events back until the browser ends, leaves, or time runs out. */
export function runLiveSession(params: {
  server: WebSocket;
  upstream: WebSocket;
  maxBytes: number;
  maxSeconds: number;
  onFinish: (result: LiveSessionResult) => void;
  /** After `end`: how long to wait for the last caption (reset shorter by each late caption). */
  flushMs?: number;
}): void {
  const { server, upstream } = params;
  const flushMs = params.flushMs ?? 3_500;
  const result: LiveSessionResult = { audioBytes: 0, captions: 0, reason: '' };
  let ended = false;
  let closed = false;
  let newTurn = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const clearFlush = () => {
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = null;
  };

  const sendClient = (msg: Record<string, unknown>) => {
    try {
      server.send(JSON.stringify(msg));
    } catch {
      // browser already gone
    }
  };

  const finish = (reason: string, errorCode?: VoiceErrorCode) => {
    if (closed) return;
    closed = true;
    result.reason = reason;
    if (errorCode) result.errorCode = errorCode;
    clearFlush();
    clearTimeout(hardTimer);
    sendClient({ type: 'closed' });
    try {
      server.close(1000, 'done');
    } catch {
      // ignore
    }
    try {
      upstream.close(1000, 'done');
    } catch {
      // ignore
    }
    params.onFinish(result);
  };

  const end = () => {
    if (ended || closed) return;
    ended = true;
    try {
      upstream.send(buildLiveAudioMessage(bytesToBase64(SILENCE_TAIL)));
      upstream.send(LIVE_AUDIO_STREAM_END);
    } catch {
      finish('upstream_gone_on_end', 'upstream');
      return;
    }
    flushTimer = setTimeout(() => finish('flushed'), flushMs);
  };

  const hardTimer = setTimeout(() => finish('max_duration', 'timeout'), (params.maxSeconds + 20) * 1000);

  // With newer compatibility dates workerd hands binary frames over as Blob unless asked for ArrayBuffer.
  setArrayBufferMode(server);
  setArrayBufferMode(upstream);

  const handleClientMessage = (data: string | Uint8Array) => {
    if (closed) return;
    if (typeof data === 'string') {
      let msg: { type?: unknown } | null = null;
      try {
        msg = JSON.parse(data) as { type?: unknown };
      } catch {
        msg = null;
      }
      if (msg?.type === 'end') end();
      return;
    }
    if (ended) return;
    const bytes = data;
    if (bytes.length === 0 || bytes.length > VOICE_MAX_FRAME_BYTES || bytes.length % 2 !== 0) return;
    if (result.audioBytes + bytes.length > params.maxBytes) {
      sendClient({ type: 'error', code: 'max_length', message: `한 번에 ${params.maxSeconds}초까지 녹음할 수 있어요.` });
      end();
      return;
    }
    result.audioBytes += bytes.length;
    try {
      upstream.send(buildLiveAudioMessage(bytesToBase64(bytes)));
    } catch {
      sendClient({ type: 'error', code: 'upstream', message: '실시간 자막 연결이 끊겼어요. 멈추면 녹음 전체를 다시 받아 적어요.' });
      finish('upstream_send_failed', 'upstream');
    }
  };

  // Frames are handled strictly in arrival order (a Blob needs an await), so `end` never overtakes audio.
  let inbound: Promise<void> = Promise.resolve();
  server.addEventListener('message', (event: MessageEvent) => {
    if (closed) return;
    const data = event.data as string | ArrayBuffer | ArrayBufferView | Blob;
    inbound = inbound
      .then(async () => {
        if (typeof data === 'string') return handleClientMessage(data);
        if (data instanceof ArrayBuffer) return handleClientMessage(new Uint8Array(data));
        if (ArrayBuffer.isView(data)) return handleClientMessage(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        return handleClientMessage(new Uint8Array(await data.arrayBuffer()));
      })
      .catch(() => {});
  });
  server.addEventListener('close', () => finish(ended ? 'client_closed_after_end' : 'client_closed', ended ? undefined : 'client_gone'));
  server.addEventListener('error', () => finish('client_error', 'client_gone'));

  upstream.addEventListener('message', async (event: MessageEvent) => {
    if (closed) return;
    const ev = parseLiveServerMessage(await messageText(event.data as string | ArrayBuffer));
    if (ev.inputTokens !== undefined) result.inputTokens = ev.inputTokens;
    if (ev.outputTokens !== undefined) result.outputTokens = ev.outputTokens;
    if (ev.caption) {
      result.captions += 1;
      sendClient({ type: 'caption', text: ev.caption, newTurn });
      newTurn = false;
      if (ended) {
        clearFlush();
        flushTimer = setTimeout(() => finish('flushed'), 1_200);
      }
    }
    if (ev.turnEnded && result.captions > 0) newTurn = true;
    if (ev.goAway) finish('upstream_go_away', 'upstream');
  });
  upstream.addEventListener('close', () => {
    if (closed) return;
    if (!ended) {
      sendClient({ type: 'error', code: 'upstream', message: '실시간 자막 연결이 끊겼어요. 멈추면 녹음 전체를 다시 받아 적어요.' });
    }
    finish(ended ? 'upstream_closed_after_end' : 'upstream_closed', ended ? undefined : 'upstream');
  });
  upstream.addEventListener('error', () => finish('upstream_error', 'upstream'));

  sendClient({ type: 'ready', maxSeconds: params.maxSeconds, sampleRate: VOICE_SAMPLE_RATE });
}

/* ------------------------------------------------------------------ teacher HTTP routes */

function parseMode(value: unknown): VoiceMode {
  return value === 'answer' ? 'answer' : 'utterance';
}

function parseContext(value: unknown): VoiceContext {
  if (!value || typeof value !== 'object') return {};
  const v = value as Record<string, unknown>;
  return {
    question: typeof v.question === 'string' ? v.question.slice(0, 600) : undefined,
    unit: typeof v.unit === 'string' ? v.unit.slice(0, 120) : undefined,
  };
}

export async function handleVoiceRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Response> {
  let user: AuthUser | null;
  try {
    user = await verifyTeacherAuth(request, env);
  } catch (err) {
    if (err instanceof AuthServiceUnavailableError) return jsonResponse({ error: err.message }, 503, NO_STORE);
    return jsonResponse({ error: '인증 처리 중 오류가 발생했습니다.' }, 500, NO_STORE);
  }
  if (!user) {
    return jsonResponse({ error: '승인된 교사 계정으로 로그인해야 음성 입력을 쓸 수 있습니다.' }, 401, NO_STORE);
  }
  if (request.method !== 'POST') return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405, NO_STORE);
  const ip = clientIpFromRequest(request);

  if (subpath === '/ticket') {
    if (!checkRateLimit(`voice:ticket:${user.id}`, 40, 60_000)) {
      return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429, NO_STORE);
    }
    const secret = env.KEY_ENCRYPTION_SECRET || '';
    if (secret.length < 16) return jsonResponse({ error: '음성 입력 서버가 설정되지 않았습니다.' }, 503, NO_STORE);
    const loaded = loadConfig(env);
    if ('error' in loaded) return loaded.error;
    const { ticket, expiresAt } = await signLiveTicket(secret, { receiptId: ticketScope(user.role), teacherId: user.id });
    const wsUrl = socketUrl(request, `/api/voice/live?ticket=${encodeURIComponent(ticket)}`);
    return jsonResponse({ wsUrl, expiresAt, maxSeconds: loaded.config.maxSeconds }, 200, NO_STORE);
  }

  if (subpath === '/transcribe') {
    if (!checkRateLimit(`voice:tx:${user.id}`, 20, 60_000) || !checkRateLimit(`voice:ip:${ip}`, 120, 60_000)) {
      return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429, NO_STORE);
    }
    const loaded = loadConfig(env);
    if ('error' in loaded) return loaded.error;
    const { config } = loaded;

    const bodyRes = await readBodyCapped(request, MAX_TRANSCRIBE_BODY_BYTES);
    if (!bodyRes.ok) return jsonResponse({ error: '녹음이 너무 깁니다.' }, 413, NO_STORE);
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(bodyRes.text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      body = null;
    }
    if (!body || typeof body.audio !== 'string') return jsonResponse({ error: '잘못된 요청입니다.' }, 400, NO_STORE);

    let wavBytes: Uint8Array;
    try {
      wavBytes = base64ToBytes(body.audio);
    } catch {
      return jsonResponse({ error: '녹음 파일을 읽지 못했습니다.' }, 400, NO_STORE);
    }
    const wav = parseWav(wavBytes);
    if (!wav || wav.channels !== 1 || wav.sampleRate !== VOICE_SAMPLE_RATE) {
      return jsonResponse({ error: '녹음 형식이 올바르지 않습니다.' }, 400, NO_STORE);
    }
    if (wav.seconds < VOICE_MIN_SECONDS) return jsonResponse({ error: '녹음이 너무 짧습니다.' }, 400, NO_STORE);
    if (wav.seconds > config.maxSeconds + 2) {
      return jsonResponse({ error: `한 번에 ${config.maxSeconds}초까지 받아 적을 수 있습니다.` }, 413, NO_STORE);
    }

    const slotId = await reserveVoiceSlot(env, {
      teacherId: user.id,
      role: user.role,
      feature: 'voice_transcribe',
      model: config.transcribeModel,
    });
    if (!slotId) return jsonResponse({ error: LEDGER_UNAVAILABLE }, 503, NO_STORE);

    const startedAt = Date.now();
    // The hedge (second identical request when the first is slow) gets its own ledger row, reserved first.
    let extraSlotId: string | null = null;
    const reserveExtraAttempt = async (): Promise<boolean> => {
      extraSlotId = await reserveVoiceSlot(env, {
        teacherId: user.id,
        role: user.role,
        feature: 'voice_transcribe',
        model: config.transcribeModel,
      });
      return extraSlotId !== null;
    };
    const settleAll = (settles: Array<Promise<void>>) => {
      const all = Promise.all(settles);
      if (waitUntil) waitUntil(all);
      return waitUntil ? Promise.resolve() : all.then(() => undefined);
    };
    try {
      const token = await getVertexAccessToken(config.vertex.sa, Date.now() + 10_000);
      const out = await transcribeWithGemini({
        config,
        accessToken: token,
        wavBase64: body.audio,
        mode: parseMode(body.mode),
        context: parseContext(body.context),
        timeoutMs: 50_000,
        reserveExtraAttempt,
      });
      const slots = [slotId, extraSlotId];
      await settleAll(
        slots.flatMap((id, index) =>
          id
            ? [
                index === out.winner
                  ? settleVoiceSlot(env, id, {
                      status: 'ok',
                      model: out.model,
                      inputTokens: out.inputTokens,
                      outputTokens: out.outputTokens,
                      errorCode: out.text ? null : 'empty',
                    })
                  : settleVoiceSlot(env, id, { status: 'error', model: config.transcribeModel, errorCode: 'timeout' }),
              ]
            : [],
        ),
      );
      console.log('voice_transcribe', {
        ms: Date.now() - startedAt,
        seconds: Math.round(wav.seconds),
        chars: out.text.length,
        attempts: out.attempts,
        winner: out.winner,
      });
      return jsonResponse({ text: out.text, model: out.model, ms: Date.now() - startedAt }, 200, NO_STORE);
    } catch (err) {
      const code: VoiceErrorCode = err instanceof VoiceUpstreamError ? err.code : 'upstream';
      console.error('voice_transcribe_failed', err instanceof Error ? err.message : 'unknown');
      await settleAll(
        [slotId, extraSlotId].flatMap((id) =>
          id ? [settleVoiceSlot(env, id, { status: 'error', model: config.transcribeModel, errorCode: code })] : [],
        ),
      );
      return jsonResponse(
        { error: code === 'timeout' ? '받아 적기가 오래 걸려 멈췄습니다.' : '받아 적기에 실패했습니다.' },
        502,
        NO_STORE,
      );
    }
  }

  return jsonResponse({ error: '알 수 없는 음성 입력 경로입니다.' }, 404, NO_STORE);
}
