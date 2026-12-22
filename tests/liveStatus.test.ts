/**
 * The live connection's status as the hook reports it (useLiveSolution). A LiveClient starts in 'connecting' and
 * reports only changes, so the hook used to keep 'disabled' from before it was enabled (or 'closed' from the
 * client it had just closed) until the socket was live: the student's chip said 「꺼짐」 while connecting, the
 * answer bar was disabled meanwhile, and the pad's paper read an ended connection. These tests drive the real
 * LiveClient over a fake WebSocket; nothing leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { LiveClient, type LiveStatus } from '../src/lib/live/liveClient.ts';
import type { ClientMsg, ServerMsg } from '../src/lib/live/protocol.ts';
import { liveSolutionStatus, startLiveConnection, type ReportedLiveStatus } from '../src/lib/live/useLiveSolution.ts';

/** A WebSocket that never touches the network: the test opens, fails or feeds it by hand. */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeSocket[] = [];
  /** When set, every new socket fails before it opens (a proxy that blocks WebSockets). */
  static refuse = false;
  readonly url: string;
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
    if (FakeSocket.refuse) queueMicrotask(() => this.fail());
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(msg: ServerMsg) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  fail() {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code: 1006, reason: '' });
  }
}

const HELLO: ServerMsg = {
  t: 'hello',
  clientId: 'me',
  role: 'student',
  state: { items: {}, revealAnswers: false },
  presence: { teachers: 0, students: 1 },
};

/** One run of the hook's effect, recording what reaches the hook. */
function connect(key: string, extra: { httpExchange?: (msgs: ClientMsg[]) => Promise<ServerMsg[]> } = {}) {
  const reports: ReportedLiveStatus[] = [];
  const statuses: LiveStatus[] = [];
  const messages: ServerMsg[] = [];
  const connection = startLiveConnection({
    key,
    createClient: (handlers) => new LiveClient({ ...handlers, resolveUrl: async () => `ws://room.test/${key}`, ...extra }),
    report: (next) => reports.push(next),
    onMessage: (msg) => messages.push(msg),
    onStatus: (status) => statuses.push(status),
  });
  const last = () => reports[reports.length - 1] ?? null;
  return { connection, reports, statuses, messages, last };
}

beforeEach(() => {
  FakeSocket.all = [];
  FakeSocket.refuse = false;
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the cause: a LiveClient reports only changes of its status', () => {
  it('says nothing while it connects, because it starts in connecting', async () => {
    const seen: LiveStatus[] = [];
    const client = new LiveClient({ resolveUrl: async () => 'ws://room.test/a', onMessage: () => {}, onStatus: (s) => seen.push(s) });
    client.start();
    await Promise.resolve();
    expect(FakeSocket.all).toHaveLength(1);
    expect(client.currentStatus).toBe('connecting');
    expect(seen).toEqual([]);
    FakeSocket.all[0].open();
    expect(seen).toEqual(['live']);
    client.close();
    expect(seen).toEqual(['live', 'closed']);
  });
});

describe('the hook says connecting from the moment it is enabled (liveSolutionStatus)', () => {
  it('is disabled only while it is off, whatever was reported before', () => {
    for (const reported of [null, { key: 'k', status: 'live' as const }, { key: 'k', status: 'closed' as const }]) {
      expect(liveSolutionStatus(false, 'k', reported)).toBe('disabled');
    }
  });

  it('is connecting while this connection has reported nothing: the render that enables it, a new key', () => {
    expect(liveSolutionStatus(true, 'k', null)).toBe('connecting');
    expect(liveSolutionStatus(true, 'k2', { key: 'k', status: 'live' })).toBe('connecting');
    expect(liveSolutionStatus(true, 'k2', { key: 'k', status: 'closed' })).toBe('connecting');
  });

  it('is what the connection of this key reported once it has', () => {
    for (const status of ['connecting', 'live', 'reconnecting', 'fallback', 'closed'] as const) {
      expect(liveSolutionStatus(true, 'k', { key: 'k', status })).toBe(status);
    }
  });
});

describe('one connection of the hook (startLiveConnection)', () => {
  it('reports connecting at once, before the client says anything, then what the client says', async () => {
    const run = connect('s:abc');
    expect(run.reports).toEqual([{ key: 's:abc', status: 'connecting' }]);
    expect(liveSolutionStatus(true, 's:abc', run.last())).toBe('connecting');
    await Promise.resolve();
    expect(run.connection.client.currentStatus).toBe('connecting');
    FakeSocket.all[0].open();
    expect(run.last()).toEqual({ key: 's:abc', status: 'live' });
    expect(run.statuses).toEqual(['live']);
    FakeSocket.all[0].receive(HELLO);
    expect(run.messages).toEqual([HELLO]);
    run.connection.stop();
  });

  it('lets the client go before closing it: its closed and its late messages never reach the hook', async () => {
    const run = connect('s:abc');
    await Promise.resolve();
    const socket = FakeSocket.all[0];
    socket.open();
    run.connection.stop();
    expect(run.connection.client.currentStatus).toBe('closed');
    expect(run.statuses).toEqual(['live']);
    expect(run.reports.map((r) => r.status)).toEqual(['connecting', 'live', 'connecting']);
    socket.receive(HELLO);
    expect(run.messages).toEqual([]);
    run.connection.stop();
    expect(run.reports).toHaveLength(3);
  });

  it('turned off and on again with the same key (the return from ATIMATH) says disabled, then connecting, never closed', async () => {
    const key = 's:abc';
    const first = connect(key);
    await Promise.resolve();
    FakeSocket.all[0].open();
    let reported = first.last();
    expect(liveSolutionStatus(true, key, reported)).toBe('live');
    first.connection.stop();
    reported = first.last();
    expect(liveSolutionStatus(false, key, reported)).toBe('disabled');
    // The render that enables it again, before its effect runs: no stale 'closed' and no stale 'live'.
    expect(liveSolutionStatus(true, key, reported)).toBe('connecting');
    const second = connect(key);
    expect(liveSolutionStatus(true, key, second.last())).toBe('connecting');
    await Promise.resolve();
    FakeSocket.all[1].open();
    expect(liveSolutionStatus(true, key, second.last())).toBe('live');
    second.connection.stop();
  });

  it('a socket that gives up reports reconnecting and then the HTTP fallback, and a fallback reply after stop is dropped', async () => {
    vi.useFakeTimers();
    // Reconnects come at random moments around 500 ms and 1 s (META-39): this is the middle of both.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    onTestFinished(() => random.mockRestore());
    FakeSocket.refuse = true;
    let answer: (msgs: ServerMsg[]) => void = () => {};
    const exchange = vi.fn((_msgs: ClientMsg[]) => new Promise<ServerMsg[]>((resolve) => (answer = resolve)));
    const run = connect('s:slow', { httpExchange: exchange });
    expect(run.last()?.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(0);
    expect(run.last()?.status).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(500 + 1_000);
    expect(run.last()?.status).toBe('fallback');
    // The first exchange is due at once (fake timers count a 0 ms delay set during a tick as 1 ms).
    await vi.advanceTimersByTimeAsync(5);
    expect(exchange).toHaveBeenCalledTimes(1);
    run.connection.stop();
    // The room's reply to that exchange arrives after the hook let the client go: it is not this connection's.
    answer([HELLO]);
    await vi.advanceTimersByTimeAsync(5);
    expect(run.messages).toEqual([]);
    expect(run.reports.map((r) => r.status)).toEqual(['connecting', 'reconnecting', 'fallback', 'connecting']);
  });
});
