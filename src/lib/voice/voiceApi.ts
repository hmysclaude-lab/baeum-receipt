import { getAccessToken } from '../supabase.ts';
import { appendCaption, bytesToBase64 } from './pcm.ts';

/**
 * Teacher voice input API: `/api/voice/ticket`, the caption socket, and `/api/voice/transcribe`.
 * (Kept apart from src/lib/api.ts so it can ship without touching the shared API client.)
 */

export type VoiceMode = 'utterance' | 'answer';

export interface VoiceContext {
  question?: string;
  unit?: string;
}

export class VoiceApiError extends Error {
  override readonly name = 'VoiceApiError';
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const token = await getAccessToken();
  if (!token) throw new VoiceApiError('음성 입력은 교사 계정으로 로그인한 뒤 쓸 수 있어요.', 401);
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const controller = new AbortController();
  const timer = init.timeoutMs ? setTimeout(() => controller.abort(), init.timeoutMs) : null;
  const outer = init.signal;
  const onOuterAbort = () => controller.abort();
  outer?.addEventListener('abort', onOuterAbort);
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers, signal: controller.signal });
  } catch {
    if (outer?.aborted) throw new VoiceApiError('취소했어요.', 0);
    if (controller.signal.aborted) throw new VoiceApiError('받아 적기가 오래 걸려 멈췄어요.', 0);
    throw new VoiceApiError('서버와 연결이 끊어졌어요. 네트워크를 확인해 주세요.', 0);
  } finally {
    if (timer) clearTimeout(timer);
    outer?.removeEventListener('abort', onOuterAbort);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new VoiceApiError(String(data.error || `요청 실패 (${res.status})`), res.status);
  return data as T;
}

export function fetchVoiceTicket(): Promise<{ wsUrl: string; expiresAt: number; maxSeconds: number }> {
  return call('/api/voice/ticket', { method: 'POST', body: '{}' });
}

/** Final transcript of the whole recording (Gemini 4 on Vertex). */
export function transcribeRecording(params: {
  wav: Uint8Array;
  mode: VoiceMode;
  context?: VoiceContext;
  signal?: AbortSignal;
}): Promise<{ text: string; model: string; ms: number }> {
  return call('/api/voice/transcribe', {
    method: 'POST',
    body: JSON.stringify({ audio: bytesToBase64(params.wav), mode: params.mode, context: params.context || {} }),
    signal: params.signal,
    timeoutMs: 65_000,
  });
}

export interface CaptionSocketHandlers {
  onCaption: (fullText: string) => void;
  onNotice?: (message: string) => void;
  onClosed?: () => void;
}

/**
 * Live caption socket. Frames recorded before the socket is open are queued (up to ~8 s) and flushed on open,
 * so the first words are not lost while the ticket and the Vertex session start.
 */
export class CaptionSocket {
  private ws: WebSocket | null = null;
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private open = false;
  private ended = false;
  private closed = false;
  private text = '';

  constructor(private readonly handlers: CaptionSocketHandlers) {}

  connect(wsUrl: string): void {
    if (this.closed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this.fail('실시간 자막을 열지 못했어요. 멈추면 녹음 전체를 받아 적어요.');
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let msg: { type?: string; text?: string; newTurn?: boolean; message?: string } = {};
      try {
        msg = JSON.parse(event.data) as typeof msg;
      } catch {
        return;
      }
      if (msg.type === 'ready') {
        this.open = true;
        for (const frame of this.queue) ws.send(frame);
        this.queue = [];
        this.queuedBytes = 0;
        if (this.ended) ws.send(JSON.stringify({ type: 'end' }));
      } else if (msg.type === 'caption' && typeof msg.text === 'string') {
        this.text = appendCaption(this.text, msg.text, !!msg.newTurn);
        this.handlers.onCaption(this.text);
      } else if (msg.type === 'error' && msg.message) {
        this.handlers.onNotice?.(msg.message);
      } else if (msg.type === 'closed') {
        this.finish();
      }
    };
    ws.onerror = () => {
      if (!this.open) this.fail('실시간 자막을 열지 못했어요. 멈추면 녹음 전체를 받아 적어요.');
    };
    ws.onclose = () => this.finish();
  }

  get captionText(): string {
    return this.text;
  }

  send(frame: Uint8Array): void {
    if (this.closed || this.ended) return;
    if (this.open && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(frame);
      return;
    }
    if (this.queuedBytes < 8 * 32_000) {
      this.queue.push(frame);
      this.queuedBytes += frame.length;
    }
  }

  /** No more audio: the server flushes the last caption, then closes. */
  end(): void {
    if (this.ended || this.closed) return;
    this.ended = true;
    if (this.open && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'end' }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    try {
      this.ws?.close(1000, 'bye');
    } catch {
      // ignore
    }
  }

  private fail(message: string): void {
    this.handlers.onNotice?.(message);
    this.finish();
  }

  private finish(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.queue = [];
    try {
      this.ws?.close(1000, 'bye');
    } catch {
      // ignore
    }
    this.handlers.onClosed?.();
  }
}
