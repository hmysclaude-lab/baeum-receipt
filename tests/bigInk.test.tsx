/**
 * META-42: 큰 필기(펜을 떼지 않고 오래 칠한 획, 많은 획을 한꺼번에 옮기기)가 조용히 거절되지 않고 저장되는지,
 * 하나가 거절돼도 뒤의 필기를 막지 않는지 본다.
 */
import { document, pointer, tick } from './helpers/dom.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { VariantScratchpadCanvas } from '../src/components/hsteps/VariantScratchpadCanvas.tsx';
import { LiveClient } from '../src/lib/live/liveClient.ts';
import { LiveApiError } from '../src/lib/liveApi.ts';
import { useLiveSolution, type LiveSolutionApi } from '../src/lib/live/useLiveSolution.ts';
import { LIVE_MAX_POINTS_PER_STROKE, parseClientMsg, type ClientMsg, type LiveRoomMeta, type ServerMsg } from '../src/lib/live/protocol.ts';
import type { VariantStroke } from '../src/types/domain.ts';
import { handlePublicLiveRoute } from '../worker/routes/live.ts';
import { makeBackend } from './helpers/fakeBackend.ts';
import { callRoom, makeRoom, postRoom, sendTo } from './helpers/fakeRoom.ts';
import { installLiveWire } from './helpers/liveWire.ts';

let root: Root | null = null;
let host: HTMLElement | undefined;
function render(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  flushSync(() => root!.render(node));
}
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  host?.remove();
  vi.restoreAllMocks();
});

const META: LiveRoomMeta = {
  receiptId: '11111111-1111-4111-8111-111111111111',
  teacherId: '22222222-2222-4222-8222-222222222222',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  memoEnabled: true,
  revealAnswers: false,
  items: ['problem'],
  answerKey: null,
};
const pen = (id: string, n = 3, y = 100, dx = 0): VariantStroke => ({
  id,
  tool: 'pen',
  color: '#1f2937',
  width: 3,
  points: Array.from({ length: n }, (_, i) => ({ x: Math.round((10.1 + dx + (i % 700) * 1.3) * 10) / 10, y: Math.round((y + 0.7 + (i % 7)) * 10) / 10 })),
});

describe('펜을 떼지 않고 오래 칠한 획 (META-42)', { timeout: 30_000 }, () => {
  it('4,000점이 넘으면 나누어 담고, 되돌리기 한 번에 모두 없어진다', async () => {
    let strokes: VariantStroke[] = [];
    let changes = 0;
    function Pad() {
      const [s, set] = useState<VariantStroke[]>([]);
      return (
        <VariantScratchpadCanvas
          liveMode
          penOnly
          height={600}
          strokes={s}
          onChange={(next) => {
            changes += 1;
            strokes = next;
            set(next);
          }}
        />
      );
    }
    render(<Pad />);
    await tick();
    const canvas = host!.querySelector('canvas')!;
    const drawn: Array<[number, number]> = [[300, 200]];
    pointer(canvas, 'pointerdown', { clientX: 300, clientY: 200 });
    for (let i = 1; i <= 9_000; i += 1) {
      drawn.push([300 + (i % 2 ? 20 : 0), 200 + (i % 200)]);
      pointer(canvas, 'pointermove', { clientX: drawn[i][0], clientY: drawn[i][1] });
    }
    pointer(canvas, 'pointerup', { clientX: 300, clientY: 200 });
    await tick();

    expect(changes).toBe(1);
    expect(strokes.length).toBe(3);
    for (const s of strokes) {
      expect(s.points.length).toBeLessThanOrEqual(LIVE_MAX_POINTS_PER_STROKE);
      const text = JSON.stringify({ t: 'op', cid: 'x', op: { kind: 'add', item: 'problem', stroke: { ...s, t0: 0, t1: 1 } } });
      expect(parseClientMsg(text)).not.toBeNull();
    }
    expect(new Set(strokes.map((s) => s.id)).size).toBe(3);
    // One line on the paper: each piece starts where the one before ended, and nothing is left out.
    for (let i = 1; i < strokes.length; i += 1) expect(strokes[i].points[0]).toEqual(strokes[i - 1].points.at(-1));
    expect(strokes.reduce((n, s) => n + s.points.length, 0) - (strokes.length - 1)).toBe(drawn.length);
    expect(strokes.map((s) => s.t0! <= s.t1!)).toEqual([true, true, true]);

    flushSync(() => [...host!.querySelectorAll('button')].find((b) => /실행 취소|되돌리기/.test(b.getAttribute('aria-label') ?? b.textContent ?? ''))!.dispatchEvent(new Event('click', { bubbles: true, cancelable: true })));
    await tick();
    expect(strokes).toEqual([]);
  });
});

describe('많은 획을 한꺼번에 옮기기 (META-42)', { timeout: 30_000 }, () => {
  it('256KB 를 넘는 이동도 서버에 닿는다', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]', { status: 200 }));
    const wire = await installLiveWire(META);
    let live!: LiveSolutionApi;
    function Page() {
      live = useLiveSolution({ mode: 'student', token: 'ABC234', wsUrl: 'wss://room.test/live', enabled: true });
      return null;
    }
    render(<Page />);
    const until = async (cond: () => boolean) => {
      const end = Date.now() + 5_000;
      while (!cond() && Date.now() < end) await tick(5);
    };
    await until(() => live.state !== null);
    const at = (dx: number) => Array.from({ length: 300 }, (_, i) => pen(`s${i}`, 50, 18 * (i % 30), dx));
    live.commitStrokes('problem', at(0));
    await until(() => wire.note('problem')?.strokes.length === 300);
    live.commitStrokes('problem', at(5));
    const x0 = () => (wire.note('problem')!.strokes as unknown as VariantStroke[]).map((s) => s.points[0].x);
    await until(() => x0().every((x) => x === 15.1));
    expect(new Set(x0())).toEqual(new Set([15.1]));
    expect(live.lastError).toBeNull();
  });

  /** 예비 길을 실제 경로에 이어 붙인 LiveClient. */
  async function fallback(msgs: ClientMsg[], exchange: (batch: ClientMsg[]) => Promise<ServerMsg[]>, ms: number) {
    const heard: ServerMsg[] = [];
    const client = new LiveClient({
      resolveUrl: async () => {
        throw new Error('sockets are blocked');
      },
      onMessage: (m) => heard.push(m),
      onStatus: () => {},
      httpExchange: exchange,
    });
    for (const m of msgs) client.send(m);
    client.start();
    await tick(ms);
    client.close();
    return heard;
  }
  const add = (id: string): ClientMsg => ({ t: 'op', cid: id, op: { kind: 'add', item: 'problem', stroke: pen(id) as never } });
  const move = (cid: string): ClientMsg => ({
    t: 'op',
    cid,
    op: { kind: 'update', item: 'problem', strokes: Array.from({ length: 150 }, (_, i) => pen(`b${i}`, 50, 20 * (i % 28))) as never },
  });

  it('WebSocket 이 막힌 곳에서 큰 이동을 네 번 한 뒤에 쓴 필기도 저장된다', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const be = makeBackend();
    be.tables.receipts.push({
      id: META.receiptId, teacher_id: META.teacherId, case_id: null, live_scope: 'receipt', share_token: 'ABC234', share_enabled: true,
      expires_at: META.expiresAt, memo_enabled: true, reveal_answers: false, answer_key: null, snapshot: { problemText: '1+1' },
    });
    const statuses: number[] = [];
    const heard = await fallback(
      [...Array.from({ length: 4 }, (_, i) => move(`m${i}`)), ...Array.from({ length: 5 }, (_, i) => add(`n${i}`))],
      async (msgs) => {
        const res = await handlePublicLiveRoute(new Request('https://w.test/x', { method: 'POST', body: JSON.stringify({ msgs }) }), be.env, 'ABC234');
        statuses.push(res.status);
        if (!res.ok) throw new LiveApiError('x', res.status);
        return ((await res.json()) as { replies: ServerMsg[] }).replies;
      },
      4_500,
    );
    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(heard.filter((m) => m.t === 'op').map((m) => m.t === 'op' && m.cid)).toEqual(['m0', 'm1', 'm2', 'm3', 'n0', 'n1', 'n2', 'n3', 'n4']);
  });

  it('서버가 묶음이 크다고 하면(413) 반으로 줄여 보내고, 혼자서도 큰 하나만 포기한다', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const got: string[] = [];
    let calls = 0;
    const heard = await fallback(
      [add('a'), add('b'), move('huge'), add('c'), add('d')],
      async (msgs) => {
        calls += 1;
        if (JSON.stringify(msgs).length > 50_000) throw new LiveApiError('보낼 필기가 너무 많습니다.', 413);
        got.push(...msgs.map((m) => ('cid' in m && m.cid) || ''));
        return [];
      },
      6_000,
    );
    expect(got).toEqual(['a', 'b', 'c', 'd']);
    expect(heard).toContainEqual({ t: 'reject', cid: 'huge', reason: 'too_big' });
    expect(calls).toBeLessThanOrEqual(10);
  });
});

describe('서버는 거절할 때 번호를 붙인다 (META-42)', () => {
  it('너무 크거나 읽을 수 없는 것도 번호가 있으면 그 번호로 거절한다', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]', { status: 200 }));
    const { room, join } = makeRoom();
    await callRoom(room, '/register', META, { method: 'POST' });
    const ws = join('student', 's', META.receiptId);
    await sendTo(room, ws, { t: 'op', cid: 'long', op: { kind: 'add', item: 'problem', stroke: pen('l', LIVE_MAX_POINTS_PER_STROKE + 1) } });
    await sendTo(room, ws, { t: 'op', cid: 'big', op: { kind: 'update', item: 'problem', strokes: Array.from({ length: 300 }, (_, i) => pen(`b${i}`, 60)) } });
    expect(ws.sent).toEqual([
      { t: 'reject', cid: 'long', reason: 'bad_message' },
      { t: 'reject', cid: 'big', reason: 'too_big' },
    ]);
    ws.sent.length = 0;
    await sendTo(room, ws, { t: 'nonsense' });
    expect(ws.sent).toEqual([{ t: 'error', reason: 'bad_message' }]);

    const res = await postRoom(room, '/exchange', META, { msgs: [{ t: 'op', cid: 'long2', op: { kind: 'add', item: 'problem', stroke: pen('l', LIVE_MAX_POINTS_PER_STROKE + 1) } }] });
    const { replies } = (await res.json()) as { replies: ServerMsg[] };
    expect(replies.slice(1)).toEqual([{ t: 'reject', cid: 'long2', reason: 'bad_message' }]);
  });
});
