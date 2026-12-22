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
/** At most two exchanges a second from one tab, however fast the student writes (worker/publicLimits.ts counts on it). */
const FALLBACK_MIN_GAP_MS = 500;
const FALLBACK_RETRY_MAX_MS = 30_000;
/** The server takes 200 messages and 512 KB at once. */
const FALLBACK_BATCH = 200;
const FALLBACK_BATCH_BYTES = 400 * 1024;

/** Around `ms` (half to one and a half), so a school that lost its connection together does not come back together. */
const spread = (ms: number) => ms * (0.5 + Math.random());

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
  /** Exchanges that failed in a row; while there are any, new edits wait for the next try. */
  private fallbackFailures = 0;
  private lastExchangeAt = 0;
  /** Halved each time the server finds a batch too large (413), and grows back. */
  private batchLimit = FALLBACK_BATCH;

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
        if (!this.fallbackFailures) this.scheduleFallback(this.untilNextExchange());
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
        this.end(ev.reason || 'closed');
        return;
      }
      if (!opened) this.onFailure();
      else this.later(() => void this.open(), spread(BACKOFF_MS[0]));
    };
  }

  /** The server let this client go for good. */
  private end(reason: string): void {
    this.closed = true;
    this.clearTimers();
    this.setStatus('closed');
    this.opts.onMessage({ t: 'error', reason });
  }

  private onFailure(): void {
    if (this.closed) return;
    this.failures += 1;
    if (this.opts.httpExchange && this.failures >= FALLBACK_AFTER_FAILURES) {
      this.setStatus('fallback');
      this.scheduleFallback(this.fallbackFailures ? this.fallbackRetryDelay() : 0);
      // Keep trying the socket in the background; it wins as soon as it opens.
      this.later(() => {
        if (this.status === 'fallback') void this.tryUpgradeFromFallback();
      }, 30_000);
      return;
    }
    const delay = BACKOFF_MS[Math.min(this.failures - 1, BACKOFF_MS.length - 1)];
    this.setStatus('reconnecting');
    this.later(() => void this.open(), spread(delay));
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

  private untilNextExchange(): number {
    return Math.max(0, this.lastExchangeAt + FALLBACK_MIN_GAP_MS - Date.now());
  }

  private fallbackRetryDelay(): number {
    return spread(Math.min(FALLBACK_RETRY_MAX_MS, 1_000 * 2 ** this.fallbackFailures));
  }

  private takeBatch(): ClientMsg[] {
    const batch: ClientMsg[] = [];
    let bytes = 0;
    while (this.queue.length && batch.length < this.batchLimit) {
      bytes += new TextEncoder().encode(JSON.stringify(this.queue[0])).length + 1;
      if (batch.length && bytes > FALLBACK_BATCH_BYTES) break;
      batch.push(this.queue.shift()!);
    }
    return batch;
  }

  private async runFallback(): Promise<void> {
    this.fallbackTimer = null;
    if (this.closed || this.status !== 'fallback' || !this.opts.httpExchange) return;
    if (this.fallbackBusy) {
      this.scheduleFallback(FALLBACK_MIN_GAP_MS);
      return;
    }
    this.fallbackBusy = true;
    this.lastExchangeAt = Date.now();
    const batch = this.takeBatch();
    try {
      const replies = await this.opts.httpExchange(batch);
      this.fallbackFailures = 0;
      this.batchLimit = Math.min(FALLBACK_BATCH, this.batchLimit * 2);
      for (const r of replies) this.opts.onMessage(r);
    } catch (err) {
      this.queue.unshift(...batch);
      const status = (err as { status?: unknown } | null)?.status;
      if (status === 403 || status === 404 || status === 410) {
        // The pad was turned off, or the receipt is no longer shared: asking again cannot change that.
        this.end(status === 403 ? 'disabled' : 'expired');
      } else if (status === 413 && batch.length > 1) {
        this.batchLimit = Math.floor(batch.length / 2);
      } else if (status === 413 && batch.length) {
        // Too large even alone: it can never be saved, and must not hold back what was written after it.
        this.queue.shift();
        const cid = cidOf(batch[0]);
        this.opts.onMessage(cid ? { t: 'reject', cid, reason: 'too_big' } : { t: 'error', reason: 'too_big' });
      } else {
        this.fallbackFailures += 1;
        this.opts.onMessage({ t: 'error', reason: 'busy' });
      }
    } finally {
      this.fallbackBusy = false;
    }
    if (this.status !== 'fallback') return;
    // A server that is down or over its limit is asked less and less often, each tab at its own moment.
    if (this.fallbackFailures) this.scheduleFallback(this.fallbackRetryDelay());
    else this.scheduleFallback(this.queue.length ? this.untilNextExchange() : FALLBACK_POLL_MS * (0.8 + 0.4 * Math.random()));
  }
}
