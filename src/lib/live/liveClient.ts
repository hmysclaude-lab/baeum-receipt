import type { ClientMsg, ServerMsg } from './protocol.ts';

/**
 * WebSocket client for one live room: reconnects with backoff, queues edits while offline, heartbeats,
 * and (students only) falls back to HTTP batches when WebSockets are blocked (school proxies).
 */

export type LiveStatus = 'connecting' | 'live' | 'reconnecting' | 'fallback' | 'closed';

export interface LiveClientOptions {
  /** Resolves the ws(s):// URL for each (re)connect — teachers fetch a fresh ticket every time. */
  resolveUrl: () => Promise<string>;
  onMessage: (msg: ServerMsg) => void;
  onStatus: (status: LiveStatus) => void;
  /**
   * HTTP fallback: send queued messages, get back the messages the server would have pushed
   * (at least a `hello` with the full state). Omit to disable the fallback.
   */
  httpExchange?: (msgs: ClientMsg[]) => Promise<ServerMsg[]>;
}

const BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000];
const HEARTBEAT_MS = 25_000;
const SILENCE_LIMIT_MS = 60_000;
const FALLBACK_AFTER_FAILURES = 3;
const FALLBACK_POLL_MS = 3_000;

/**
 * Messages worth keeping while offline (cursor moves are not). Numbered ones (ops, a student's answers and
 * submissions) are owned by the hook's pending list, which re-sends anything unacknowledged after each `hello`;
 * they are idempotent on the server. A sheet
 * proposal is too (the room answers a repeated one with the sheet it already decided), and it has to be queueable
 * to travel over the HTTP fallback at all.
 */
const QUEUEABLE = new Set<ClientMsg['t']>(['op', 'sheet', 'answer', 'submit', 'verdict', 'reveal']);

const cidOf = (msg: ClientMsg): string | undefined => ('cid' in msg ? msg.cid : undefined);

export class LiveClient {
  private ws: WebSocket | null = null;
  private queue: ClientMsg[] = [];
  private failures = 0;
  private closed = false;
  private status: LiveStatus = 'connecting';
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private lastMessageAt = 0;
  private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackBusy = false;

  constructor(private readonly opts: LiveClientOptions) {}

  start(): void {
    this.closed = false;
    void this.open();
  }

  close(): void {
    this.closed = true;
    this.clearTimers();
    if (this.ws) {
      this.ws.onclose = null;
      try {
        this.ws.close(1000, 'bye');
      } catch {
        // ignore
      }
    }
    this.ws = null;
    this.setStatus('closed');
  }

  send(msg: ClientMsg): void {
    if (this.status === 'fallback') {
      if (QUEUEABLE.has(msg.t)) {
        const cid = cidOf(msg);
        if (!cid || !this.queue.some((m) => cidOf(m) === cid)) this.queue.push(msg);
        this.scheduleFallback(0);
      }
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return;
    }
    if (QUEUEABLE.has(msg.t)) this.queue.push(msg);
  }

  get currentStatus(): LiveStatus {
    return this.status;
  }

  private setStatus(s: LiveStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.opts.onStatus(s);
  }

  private later(fn: () => void, ms: number): void {
    const id = setTimeout(() => {
      this.timers.delete(id);
      fn();
    }, ms);
    this.timers.add(id);
  }

  private clearTimers(): void {
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    this.fallbackTimer = null;
  }

  private async open(): Promise<void> {
    if (this.closed) return;
    this.setStatus(this.failures === 0 ? 'connecting' : 'reconnecting');
    let url: string;
    try {
      url = await this.opts.resolveUrl();
    } catch {
      this.onFailure();
      return;
    }
    if (this.closed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.onFailure();
      return;
    }
    this.ws = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.failures = 0;
      this.lastMessageAt = Date.now();
      this.setStatus('live');
      // Numbered messages left over from the fallback go out again after `hello`; sent here too they would count twice
      // on a server that does not know their numbers.
      const pending = this.queue.splice(0).filter((m) => !cidOf(m));
      for (const m of pending) ws.send(JSON.stringify(m));
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastMessageAt > SILENCE_LIMIT_MS) {
          try {
            ws.close(4000, 'silent');
          } catch {
            // ignore
          }
          return;
        }
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'ping' } satisfies ClientMsg));
      }, HEARTBEAT_MS);
    };
    ws.onmessage = (ev) => {
      this.lastMessageAt = Date.now();
      let msg: ServerMsg;
      try {
        msg = JSON.parse(String(ev.data)) as ServerMsg;
      } catch {
        return;
      }
      this.opts.onMessage(msg);
    };
    ws.onclose = (ev) => {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
      this.ws = null;
      if (this.closed) return;
      // 4401/4403/4410: auth refused, receipt disabled or expired — do not hammer the server.
      if (ev.code === 4401 || ev.code === 4403 || ev.code === 4410) {
        this.closed = true;
        this.setStatus('closed');
        this.opts.onMessage({ t: 'error', reason: ev.reason || 'closed' });
        return;
      }
      if (!opened) this.onFailure();
      else this.later(() => void this.open(), BACKOFF_MS[0]);
    };
  }

  private onFailure(): void {
    if (this.closed) return;
    this.failures += 1;
    if (this.opts.httpExchange && this.failures >= FALLBACK_AFTER_FAILURES) {
      this.setStatus('fallback');
      this.scheduleFallback(0);
      // Keep trying the socket in the background; it wins as soon as it opens.
      this.later(() => {
        if (this.status === 'fallback') void this.tryUpgradeFromFallback();
      }, 30_000);
      return;
    }
    const delay = BACKOFF_MS[Math.min(this.failures - 1, BACKOFF_MS.length - 1)];
    this.setStatus('reconnecting');
    this.later(() => void this.open(), delay);
  }

  private async tryUpgradeFromFallback(): Promise<void> {
    if (this.closed) return;
    this.failures = 0;
    await this.open();
  }

  private scheduleFallback(delay: number): void {
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    this.fallbackTimer = setTimeout(() => void this.runFallback(), delay);
  }

  private async runFallback(): Promise<void> {
    this.fallbackTimer = null;
    if (this.closed || this.status !== 'fallback' || !this.opts.httpExchange) return;
    if (this.fallbackBusy) {
      this.scheduleFallback(500);
      return;
    }
    this.fallbackBusy = true;
    const batch = this.queue.splice(0, 200);
    try {
      const replies = await this.opts.httpExchange(batch);
      for (const r of replies) this.opts.onMessage(r);
    } catch {
      this.queue.unshift(...batch);
    } finally {
      this.fallbackBusy = false;
    }
    if (this.status === 'fallback') this.scheduleFallback(this.queue.length ? 300 : FALLBACK_POLL_MS);
  }
}
