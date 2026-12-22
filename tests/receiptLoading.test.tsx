/**
 * META-39(화면): 접속이 몰려 거절됐거나 연결이 끊겼을 때 「영수증을 찾을 수 없습니다, 새 QR 을 요청하세요」라고
 * 하면 안 된다. 잠시 뒤 스스로 다시 열고, 다시 여는 시도는 흩어지고 끝이 있어야 한다.
 */
import { document, tick } from './helpers/dom.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { PublicReceiptPage, RECEIPT_RETRIES, receiptRetryDelay } from '../src/components/PublicReceiptPage.tsx';
import { LiveClient } from '../src/lib/live/liveClient.ts';
import { LiveApiError, exchangeStudentLive } from '../src/lib/liveApi.ts';
import type { ClientMsg, ServerMsg } from '../src/lib/live/protocol.ts';

let root: Root | null = null;
let host: HTMLElement;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  host?.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const RECEIPT = {
  serialNo: 'S-1',
  stage: 'scan',
  snapshot: { stage: 'scan', serialNo: 'S-1', studentLabel: '7번', unitLabel: '정수', problemText: '1+1', prereqs: [], questions: [], strategies: [], issuedAt: '2026.12.22' },
  studentChecks: {},
  expiresAt: '2027-01-20T00:00:00Z',
};

async function openPage(answer: () => Response | Promise<Response>) {
  const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer());
  vi.spyOn(Math, 'random').mockReturnValue(0);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  flushSync(() => root!.render(<PublicReceiptPage token="ABC234" />));
  await tick(30);
  return fetched;
}
const text = () => host.textContent ?? '';

describe('영수증을 바로 열지 못했을 때 (META-39)', { timeout: 20_000 }, () => {
  it('접속이 몰려 거절되면 새 QR 을 받으라고 하지 않고, 잠시 뒤 스스로 다시 연다', async () => {
    let calls = 0;
    await openPage(() => {
      calls += 1;
      return calls === 1 ? Response.json({ error: '요청이 너무 많습니다.' }, { status: 429 }) : Response.json(RECEIPT);
    });
    expect(text()).not.toContain('찾을 수 없습니다');
    expect(text()).not.toContain('QR 코드를 요청');
    expect(text()).toContain('영수증을 아직 열지 못했습니다');
    expect(text()).toContain('접속이 몰려');
    const end = Date.now() + 6_000;
    while (!text().includes('1+1') && Date.now() < end) await tick(50);
    expect(calls).toBe(2);
    expect(text()).toContain('S-1');
  });

  it('인터넷이 끊긴 것도 없는 영수증이 아니다. [다시 시도]를 누르면 바로 다시 연다', async () => {
    let online = false;
    await openPage(() => {
      if (!online) throw new TypeError('Failed to fetch');
      return Response.json(RECEIPT);
    });
    expect(text()).toContain('인터넷 연결');
    expect(text()).not.toContain('QR 코드를 요청');
    online = true;
    const retry = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('다시 시도'))!;
    flushSync(() => retry.dispatchEvent(new Event('click', { bubbles: true, cancelable: true })));
    await tick(30);
    expect(text()).toContain('S-1');
  });

  it('정말 없는 영수증은 지금처럼 알리고 다시 묻지 않는다', async () => {
    const fetched = await openPage(() => Response.json({ error: '만료' }, { status: 404 }));
    expect(text()).toContain('영수증을 찾을 수 없습니다');
    await tick(2_500);
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('스스로 다시 여는 시도는 흩어지고, 점점 뜸해지고, 네 번에서 멈춘다', () => {
    expect(RECEIPT_RETRIES).toBe(4);
    for (let n = 0; n < RECEIPT_RETRIES; n += 1) {
      const delays = Array.from({ length: 200 }, () => receiptRetryDelay(n));
      expect(Math.max(...delays) - Math.min(...delays)).toBeGreaterThan(2_000 * 2 ** n);
      expect(Math.min(...delays)).toBeGreaterThanOrEqual(2_000 * 2 ** n);
      expect(Math.max(...delays)).toBeLessThanOrEqual(6_000 * 2 ** n);
    }
  });
});

describe('예비 길로 저장하다 거절당했을 때 (META-39)', () => {
  class Blocked {
    static readonly OPEN = 1;
    readyState = 0;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    constructor() {
      setTimeout(() => this.onclose?.({ code: 1006, reason: '' }), 1);
    }
    close() {}
    send() {}
  }
  const run = async (exchange: (msgs: ClientMsg[], at: number) => ServerMsg[] | never, seconds: number, each?: (c: LiveClient, s: number) => void) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    Object.defineProperty(globalThis, 'WebSocket', { value: Blocked, configurable: true, writable: true });
    const from = Date.now();
    const at: number[] = [];
    const heard: ServerMsg[] = [];
    const client = new LiveClient({
      resolveUrl: async () => 'wss://x.test',
      onMessage: (m) => heard.push(m),
      onStatus: () => {},
      httpExchange: async (msgs) => {
        at.push(Date.now() - from);
        return exchange(msgs, Date.now() - from);
      },
    });
    client.start();
    for (let s = 0; s < seconds * 10; s += 1) {
      each?.(client, s / 10);
      await vi.advanceTimersByTimeAsync(100);
    }
    client.close();
    return { at, heard };
  };
  const stroke = (id: string): ClientMsg => ({ t: 'answer', item: 'problem', answer: { text: id }, cid: id });

  it('거절이 이어지면 점점 뜸하게 다시 보내고, 그동안 더 써도 앞당기지 않는다', async () => {
    let n = 0;
    const { at, heard } = await run(
      () => {
        throw new LiveApiError('접속이 몰려 있습니다.', 429);
      },
      60,
      (c) => c.send(stroke(`n${(n += 1)}`)),
    );
    // Before: every 0.3 s, about 180 requests in this minute.
    expect(at.length).toBeLessThanOrEqual(8);
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    expect(gaps[0]).toBeGreaterThanOrEqual(1_500);
    expect(Math.max(...gaps)).toBeGreaterThan(10_000);
    expect(heard).toContainEqual({ t: 'error', reason: 'busy' });
  });

  it('공유가 끝난 영수증이면 더 묻지 않고 끝났다고 알린다', async () => {
    const { at, heard } = await run(() => {
      throw new LiveApiError('만료되었거나 비공개로 전환된 영수증입니다.', 404, true);
    }, 60);
    expect(at).toHaveLength(1);
    expect(heard).toEqual([{ t: 'error', reason: 'expired' }]);
  });

  it('학교 방화벽이 끼워 넣은 403 은 메모장이 꺼진 것이 아니다. 들고 있다가 다시 보낸다 (P4B-09)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<html>Blocked by school firewall</html>', { status: 403, headers: { 'Content-Type': 'text/html' } }));
    const blocked = await exchangeStudentLive('ABC234', []).catch((err: LiveApiError) => err);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ error: '이 영수증은 풀이 메모장이 꺼져 있습니다.' }, { status: 403 }));
    const ours = await exchangeStudentLive('ABC234', []).catch((err: LiveApiError) => err);

    const got: string[] = [];
    let n = 0;
    const { heard } = await run(
      (msgs) => {
        n += 1;
        if (n <= 2) throw blocked;
        got.push(...msgs.map((m) => (m.t === 'answer' ? m.cid! : '')).filter(Boolean));
        return [];
      },
      40,
      (c, s) => {
        if (s === 5) c.send(stroke('kept'));
      },
    );
    expect(got).toEqual(['kept']);
    expect(heard).not.toContainEqual({ t: 'error', reason: 'disabled' });
    vi.useRealTimers();
    const off = await run(() => {
      throw ours;
    }, 40);
    expect(off.at).toHaveLength(1);
    expect(off.heard).toEqual([{ t: 'error', reason: 'disabled' }]);
  });

  it('쓰는 동안에도 한 탭은 1분에 120번보다 많이 보내지 않고, 보낸 것은 빠짐없이 도착한다', async () => {
    const got: string[] = [];
    let n = 0;
    const { at } = await run(
      (msgs) => {
        for (const m of msgs) if (m.t === 'answer') got.push(m.cid!);
        return [];
      },
      60,
      (c, s) => {
        if (s > 5 && s < 55) c.send(stroke(`n${(n += 1)}`));
      },
    );
    expect(at.length).toBeLessThanOrEqual(120);
    expect(got).toEqual(Array.from({ length: n }, (_, i) => `n${i + 1}`));
  });
});
