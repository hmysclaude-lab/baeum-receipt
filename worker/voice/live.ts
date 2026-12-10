import { publisherModelPath, vertexHost, type VoiceConfig } from './config.ts';

/**
 * Vertex AI Live API (BidiGenerateContent over WebSocket) used only for live captions while a teacher records.
 *
 * Measured behaviour (gemini-3.8-live, 2026-12-10): input transcription arrives once per voice-activity turn,
 * about a second after the speaker pauses. With automatic activity detection turned off no transcription comes
 * at all, so the default VAD stays on and the model's short spoken reply is simply dropped.
 */

const LIVE_SYSTEM_PROMPT =
  '당신은 수학 수업의 받아쓰기 보조입니다. 들은 말에 대답하거나 설명하지 마세요. 꼭 말해야 하면 "네" 한 마디만 하세요.';

export class VoiceUpstreamError extends Error {
  override readonly name = 'VoiceUpstreamError';
  constructor(
    message: string,
    readonly code: 'timeout' | 'upstream',
  ) {
    super(message);
  }
}

export function buildLiveSetupMessage(config: Pick<VoiceConfig, 'vertex' | 'liveLocation' | 'liveModel'>): string {
  return JSON.stringify({
    setup: {
      model: publisherModelPath(config.vertex.project, config.liveLocation, config.liveModel),
      generationConfig: { responseModalities: ['AUDIO'] },
      inputAudioTranscription: {},
      systemInstruction: { parts: [{ text: LIVE_SYSTEM_PROMPT }] },
    },
  });
}

export function buildLiveAudioMessage(pcmBase64: string): string {
  return JSON.stringify({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: pcmBase64 } } });
}

export const LIVE_AUDIO_STREAM_END = JSON.stringify({ realtimeInput: { audioStreamEnd: true } });

export interface LiveServerEvent {
  setupComplete?: boolean;
  /** A piece of the speaker's words (input transcription). */
  caption?: string;
  /** The speaker paused (end of a voice-activity turn): the next caption starts a new utterance. */
  turnEnded?: boolean;
  goAway?: boolean;
  inputTokens?: number;
  outputTokens?: number;
}

/** Reads one Live API server message. Model audio and anything unknown come back as an empty event. */
export function parseLiveServerMessage(raw: string): LiveServerEvent {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
  const ev: LiveServerEvent = {};
  if (msg.setupComplete) ev.setupComplete = true;
  if (msg.goAway) ev.goAway = true;
  const sc = msg.serverContent as
    | { inputTranscription?: { text?: unknown }; turnComplete?: unknown; interrupted?: unknown }
    | undefined;
  if (sc) {
    const text = sc.inputTranscription?.text;
    if (typeof text === 'string' && text.length > 0) ev.caption = text;
    if (sc.turnComplete || sc.interrupted) ev.turnEnded = true;
  }
  const va = msg.voiceActivity as { type?: unknown } | undefined;
  if (va && va.type === 'ACTIVITY_END') ev.turnEnded = true;
  const usage = msg.usageMetadata as { promptTokenCount?: unknown; responseTokenCount?: unknown } | undefined;
  if (usage) {
    if (typeof usage.promptTokenCount === 'number') ev.inputTokens = usage.promptTokenCount;
    if (typeof usage.responseTokenCount === 'number') ev.outputTokens = usage.responseTokenCount;
  }
  return ev;
}

export async function messageText(data: string | ArrayBuffer | ArrayBufferView | Blob): Promise<string> {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return await data.text();
}

/**
 * Opens the upstream Live session from the Worker (outbound WebSocket via fetch Upgrade) and waits for
 * `setupComplete`. The returned socket is accepted and ready for audio.
 */
export async function openVertexLive(
  config: Pick<VoiceConfig, 'vertex' | 'liveLocation' | 'liveModel'>,
  accessToken: string,
  timeoutMs = 8_000,
): Promise<WebSocket> {
  const url = `https://${vertexHost(config.liveLocation)}/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent`;
  // The abort applies to the handshake only: a signal that fires later would tear down the open socket
  // (seen as close 1006 exactly `timeoutMs` after connecting), so the timer is cleared once upgraded.
  const handshake = new AbortController();
  const handshakeTimer = setTimeout(() => handshake.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Upgrade: 'websocket', Authorization: `Bearer ${accessToken}` },
      signal: handshake.signal,
    });
  } catch {
    throw new VoiceUpstreamError('live_connect_failed', 'timeout');
  } finally {
    clearTimeout(handshakeTimer);
  }
  const ws = res.webSocket;
  if (!ws) throw new VoiceUpstreamError(`live_connect_status_${res.status}`, 'upstream');
  try {
    (ws as unknown as { binaryType?: string }).binaryType = 'arraybuffer';
  } catch {
    // keep the runtime default; messageText() reads Blob too
  }
  ws.accept();
  return await new Promise<WebSocket>((resolve, reject) => {
    let done = false;
    const finish = (err?: VoiceUpstreamError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
      if (err) {
        try {
          ws.close(1000, 'setup failed');
        } catch {
          // already closed
        }
        reject(err);
      } else {
        resolve(ws);
      }
    };
    const onMessage = async (event: MessageEvent) => {
      const text = await messageText(event.data as string | ArrayBuffer);
      if (parseLiveServerMessage(text).setupComplete) finish();
    };
    // 1008 here usually means the publisher model is not available in this project/location.
    const onClose = (event: CloseEvent) => finish(new VoiceUpstreamError(`live_closed_${event.code}`, 'upstream'));
    const timer = setTimeout(() => finish(new VoiceUpstreamError('live_setup_timeout', 'timeout')), timeoutMs);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    ws.send(buildLiveSetupMessage(config));
  });
}
