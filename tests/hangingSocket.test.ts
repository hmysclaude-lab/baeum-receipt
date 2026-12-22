/**
 * META-66: 학교 방화벽이 WebSocket 을 거절하지 않고 조용히 버리면, 제출이 예비 길로 나가기까지 10분이 넘게 걸렸다.
 * 가짜 시계로 매달리는 소켓을 흉내 내고, 다시 올려 보는 동안에도 예비 길이 도는지 본다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveClient, type LiveStatus } from '../src/lib/live/liveClient.ts';
import { exchangeStudentLive } from '../src/lib/liveApi.ts';
import type { ClientMsg, ServerMsg } from '../src/lib/live/protocol.ts';

type Mode = 'refuse' | 'hang' | 'open';
let mode: Mode = 'hang';
class Sock {
  static readonly OPEN = 1;
  static all: Sock[] = [];
  readyState = 0;
  sent: ClientMsg[] = [];
  closedByClient = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  constructor() {
    Sock.all.push(this);
    // A dropped connection: the browser itself gives up only after minutes.
    if (mode === 'refuse') setTimeout(() => this.fail(), 1);
    else if (mode === 'hang') setTimeout(() => this.fail(), 240_000);
    else setTimeout(() => this.open(), 50);
  }
  open() {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.onopen?.();
  }
  fail() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: '' });
  }
  send(text: string) {
    this.sent.push(JSON.parse(text) as ClientMsg);
  }
  close() {
    this.closedByClient = true;
    if (this.readyState === 3) return;
    // As in a browser: closing a socket that never opened ends it with 1006.
    this.readyState = 3;
    setTimeout(() => this.onclose?.({ code: 1006, reason: '' }), 0);
  }
}

let at: number[] = [];
let got: string[] = [];
let statuses: LiveStatus[] = [];
let client: LiveClient;
let t0 = 0;
function start() {
  t0 = Date.now();
  client = new LiveClient({
    resolveUrl: async () => 'wss://x.test',
    onMessage: () => {},
    onStatus: (s) => statuses.push(s),
    httpExchange: async (msgs): Promise<ServerMsg[]> => {
      at.push(Date.now() - t0);
      for (const m of msgs) got.push(m.t === 'submit' ? m.cid! : m.t);
      return [];
    },
  });
  client.start();
}
const submit = (cid: string) => client.send({ t: 'submit', item: 'problem', cid });
const run = async (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1_000);

beforeEach(() => {
  mode = 'hang';
  Sock.all = [];
  at = [];
  got = [];
  statuses = [];
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Sock);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterEach(() => {
  client.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('WebSocket 이 매달릴 때 (META-66)', () => {
  it('40초 안에 예비 길로 바꾸고, 그때부터 저장이 나간다', async () => {
    start();
    await run(40);
    expect(statuses).toContain('fallback');
    submit('s1');
    await run(5);
    expect(got).toContain('s1');
  });

  it('다시 올려 보는 동안에도 예비 길은 쉬지 않고, 화면의 상태도 흔들리지 않는다', async () => {
    start();
    await run(40);
    expect(client.currentStatus).toBe('fallback');
    const seen = statuses.length;
    const from = at.length;
    const sockets = Sock.all.length;
    await run(180);
    expect(Sock.all.length).toBeGreaterThan(sockets); // it does keep trying the socket
    const times = at.slice(from);
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(5_000);
    expect(statuses.slice(seen)).toEqual([]);
    submit('later');
    await run(2);
    expect(got).toContain('later');
  });

  it('소켓이 다시 열리면 그리로 옮기고 예비 길을 멈춘다', async () => {
    start();
    await run(40);
    mode = 'open';
    await run(90);
    expect(client.currentStatus).toBe('live');
    const polls = at.length;
    await run(30);
    expect(at.length).toBe(polls);
    submit('on-socket');
    expect(Sock.all.at(-1)!.sent.some((m) => m.t === 'submit')).toBe(true);
  });

  it('느리게 열리는 소켓은 버리지 않는다', async () => {
    mode = 'hang';
    start();
    await run(7);
    Sock.all[0].open();
    await run(30);
    expect(client.currentStatus).toBe('live');
    expect(Sock.all).toHaveLength(1);
    expect(Sock.all[0].closedByClient).toBe(false);
  });

  it('매달린 저장 요청 하나가 예비 길을 막지 않게 시간 한도를 둔다', async () => {
    vi.useRealTimers();
    const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new DOMException('timed out', 'TimeoutError')));
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => new Promise((_resolve, reject) => (init?.signal?.aborted ? reject(init.signal.reason) : undefined)));
    client = new LiveClient({ resolveUrl: async () => 'wss://x.test', onMessage: () => {}, onStatus: () => {} });
    await expect(exchangeStudentLive('ABC234', [])).rejects.toMatchObject({ status: 0 });
    expect(limit).toHaveBeenCalledWith(20_000);
  });

  it('예비 길이 없는 교사 화면도 매달린 소켓을 버리고 다시 이어 본다', async () => {
    t0 = Date.now();
    client = new LiveClient({ resolveUrl: async () => 'wss://x.test', onMessage: () => {}, onStatus: (s) => statuses.push(s) });
    client.start();
    await run(60);
    expect(Sock.all.length).toBeGreaterThanOrEqual(4);
  });
});
