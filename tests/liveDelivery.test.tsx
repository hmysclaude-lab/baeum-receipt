/**
 * META-36: 학생의 「제출」과 답은 서버가 받았다고 할 때까지 들고 있어야 한다. 실제 훅과 학생 화면을 실제 방에
 * 이어 붙이고, 교실 와이파이가 끊기는 순간을 흉내 낸다.
 */
import { document, click, tick } from './helpers/dom.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { LiveRoomMeta, ServerMsg } from '../src/lib/live/protocol.ts';
import type { VariantStroke } from '../src/types/domain.ts';
import { useLiveSolution, type LiveSolutionApi } from '../src/lib/live/useLiveSolution.ts';
import { StudentSolutionPad } from '../src/components/live/StudentSolutionPad.tsx';
import { makeRoom, sendTo, callRoom } from './helpers/fakeRoom.ts';
import { installLiveWire, type LiveWire } from './helpers/liveWire.ts';

const META: LiveRoomMeta = {
  receiptId: '11111111-1111-4111-8111-111111111111',
  teacherId: '22222222-2222-4222-8222-222222222222',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  memoEnabled: true,
  revealAnswers: false,
  items: ['problem'],
  answerKey: null,
};
const pen = (id: string): VariantStroke & { t0: number; t1: number } => ({
  id,
  tool: 'pen',
  color: '#111111',
  width: 3,
  points: [{ x: 1, y: 1 }, { x: 9, y: 9 }],
  t0: 0,
  t1: 5,
});

let wire: LiveWire;
let live: LiveSolutionApi;
let setEnabled: (v: boolean) => void;
let setToken: (v: string) => void;
let root: Root;
let host: HTMLElement;

function Page() {
  const [enabled, set] = useState(true);
  const [token, setTok] = useState('ABC234');
  useEffect(() => {
    setEnabled = set;
    setToken = setTok;
  }, []);
  live = useLiveSolution({ mode: 'student', token, wsUrl: 'wss://room.test/live', enabled });
  return <StudentSolutionPad item="problem" live={live} />;
}

const until = async (cond: () => boolean, ms = 6_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await tick(10);
};
const sentPill = () => host.querySelector('.sr-answer-sent-pill')?.textContent ?? null;
const pressSubmit = () => click([...host.querySelectorAll('button')].find((b) => /제출/.test(b.textContent ?? ''))!);
const serverStrokes = () => (wire.note('problem')?.strokes ?? []).map((s) => s.id);
const write = (id: string) => live.commitStrokes('problem', [...live.strokesOf('problem'), pen(id)]);

async function open(prepare?: (w: LiveWire) => void) {
  wire = await installLiveWire(META);
  prepare?.(wire);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  flushSync(() => root.render(<Page />));
  await until(() => live.status === 'live' && live.state !== null);
}

beforeEach(() => {
  // The room's copy in Supabase, and the student HTTP fallback (the only other request of this page).
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).startsWith('/api/public/receipts/ABC234/live')) {
      const { msgs } = JSON.parse(String(init?.body)) as { msgs: never[] };
      return Response.json({ replies: await wire.exchange(msgs) });
    }
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
});
afterEach(() => {
  flushSync(() => root?.unmount());
  host?.remove();
  vi.restoreAllMocks();
});

describe('학생의 답과 제출은 서버가 받을 때까지 남는다 (META-36)', { timeout: 15_000 }, () => {
  it('끊긴 줄 모르고 보낸 답과 제출이 다시 연결되면 도착하고, 그 전에는 「제출 완료」라고 하지 않는다', async () => {
    await open();
    wire.dead = true;
    live.setAnswer('problem', { text: '42' });
    pressSubmit();
    await tick(60);
    expect(live.status).toBe('live');
    expect(sentPill()).toBe('제출을 보내는 중');

    wire.dead = false;
    wire.drop();
    await until(() => (wire.note('problem')?.submitCount ?? 0) > 0);
    expect(wire.note('problem')?.answer).toEqual({ text: '42' });
    expect(wire.note('problem')?.submitCount).toBe(1);
    await until(() => sentPill() === '제출 완료');
    expect(sentPill()).toBe('제출 완료');
  });

  it('끊긴 동안 다른 화면에 다녀와도(뒤로 가기) 필기·답·제출이 모두 도착한다', async () => {
    await open();
    write('a');
    await until(() => serverStrokes().length === 1);
    wire.online = false;
    wire.drop();
    await until(() => live.status === 'reconnecting');
    write('b');
    write('c');
    live.setAnswer('problem', { text: '42' });
    pressSubmit();
    await tick(20);
    // PublicReceiptPage, `pageshow` with `persisted`: the hook goes off and on again for the same receipt.
    flushSync(() => setEnabled(false));
    await tick(2);
    flushSync(() => setEnabled(true));
    wire.online = true;
    await until(() => (wire.note('problem')?.submitCount ?? 0) > 0);
    expect(serverStrokes()).toEqual(['a', 'b', 'c']);
    expect(wire.note('problem')?.answer).toEqual({ text: '42' });
    expect(wire.note('problem')?.submitCount).toBe(1);
    await until(() => live.itemOf('problem').submitCount === 1);
    expect(live.strokesOf('problem').map((s) => s.id)).toEqual(['a', 'b', 'c']);
    expect(live.itemOf('problem').answer).toEqual({ text: '42' });
  });

  it('서버가 받았는데 대답만 잃어버린 제출은 다시 보내도 한 번으로 센다', async () => {
    await open();
    live.setAnswer('problem', { text: '7' });
    wire.deaf = true;
    pressSubmit();
    await until(() => (wire.note('problem')?.submitCount ?? 0) > 0);
    wire.deaf = false;
    wire.drop();
    await until(() => sentPill() === '제출 완료');
    await tick(80);
    expect(wire.reached.filter((m) => m.t === 'submit').length).toBe(2);
    expect(wire.note('problem')?.submitCount).toBe(1);
    expect(live.itemOf('problem').submitCount).toBe(1);
  });

  it('소켓이 막혀 예비 길로 바뀌면 죽은 소켓으로 보냈던 것도 예비 길로 다시 나간다', async () => {
    await open();
    wire.dead = true;
    write('lost');
    live.setAnswer('problem', { text: '5' });
    pressSubmit();
    await tick(20);
    // The socket never opens again, but plain HTTP works.
    wire.dead = false;
    const Blocked = class {
      static readonly OPEN = 1;
      readyState = 0;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      constructor() {
        setTimeout(() => this.onclose?.({ code: 1006, reason: '' }), 1);
      }
      close() {}
      send() {}
    };
    const WireSocket = globalThis.WebSocket;
    Object.defineProperty(globalThis, 'WebSocket', { value: Blocked, configurable: true, writable: true });
    wire.drop();
    await until(() => (wire.note('problem')?.submitCount ?? 0) > 0, 9_000);
    Object.defineProperty(globalThis, 'WebSocket', { value: WireSocket, configurable: true, writable: true });
    expect(serverStrokes()).toEqual(['lost']);
    expect(wire.note('problem')?.answer).toEqual({ text: '5' });
    expect(wire.note('problem')?.submitCount).toBe(1);
  });
});

describe('확인 메시지의 규칙 (META-36)', { timeout: 15_000 }, () => {
  it('다른 영수증으로 옮겨 가면 앞 영수증에 보내려던 것은 보내지 않는다', async () => {
    await open();
    wire.online = false;
    wire.drop();
    await until(() => live.status === 'reconnecting');
    write('for-the-first-receipt');
    pressSubmit();
    flushSync(() => setToken('XYZ789'));
    wire.online = true;
    await until(() => live.status === 'live' && live.state !== null);
    await tick(80);
    expect(wire.reached).toEqual([]);
    expect(wire.note('problem')?.submitCount ?? 0).toBe(0);
  });

  it('보내는 중에 「제출」을 또 눌러도 한 번이고, 그 사이 더 썼으면 새 제출이다', async () => {
    await open();
    wire.online = false;
    wire.drop();
    await until(() => live.status === 'reconnecting');
    pressSubmit();
    pressSubmit();
    write('more');
    pressSubmit();
    wire.online = true;
    await until(() => (wire.note('problem')?.submitCount ?? 0) >= 2);
    await tick(80);
    expect(wire.reached.map((m) => m.t)).toEqual(['submit', 'op', 'submit']);
    expect(wire.note('problem')?.submitCount).toBe(2);
  });

  it('서버가 거절한 제출은 「제출 완료」가 아니라 다시 눌러 달라는 안내가 된다', async () => {
    await open();
    (wire.room as unknown as { allow: () => boolean }).allow = () => false;
    pressSubmit();
    await until(() => live.lastError !== null);
    await tick(30);
    expect(live.lastError).toBe('제출을 보내지 못했어요. 잠시 후 [제출]을 다시 눌러 주세요.');
    expect(sentPill()).toBeNull();
    expect(live.isSubmitPending('problem')).toBe(false);
  });

  it('방은 저장한 뒤에 확인하고, 방이 다시 떠도 같은 번호의 제출을 두 번 세지 않는다', async () => {
    const made = makeRoom();
    await callRoom(made.room, '/register', META, { method: 'POST' });
    const ws = made.join('student', 's', META.receiptId);
    await sendTo(made.room, ws, { t: 'submit', item: 'problem', cid: 'n1' });
    expect(ws.of('ack')).toEqual([{ t: 'ack', cid: 'n1', item: 'problem' }]);
    const again = makeRoom(made.storage);
    const ws2 = again.join('student', 's2', META.receiptId);
    await sendTo(again.room, ws2, { t: 'submit', item: 'problem', cid: 'n1' });
    expect(ws2.sent).toEqual([{ t: 'ack', cid: 'n1', item: 'problem' }]);
    await sendTo(again.room, ws2, { t: 'submit', item: 'problem', cid: 'n2' });
    expect(ws2.last('item')?.state.submitCount).toBe(2);
    await sendTo(again.room, ws2, { t: 'submit', item: 'reconstructed', cid: 'n3' });
    expect(ws2.last('reject')).toMatchObject({ cid: 'n3', reason: 'disabled' });
  });
});

describe('옛 화면·옛 서버와 섞여도 지금처럼 동작한다 (META-36)', { timeout: 15_000 }, () => {
  it('새 화면 + 확인 메시지를 모르는 옛 서버: 제출이 한 번 도착하고 다시 연결해도 늘지 않는다', async () => {
    await open((w) => {
      w.oldServer = true;
    });
    live.setAnswer('problem', { text: '3' });
    pressSubmit();
    await until(() => sentPill() === '제출 완료');
    expect(sentPill()).toBe('제출 완료');
    wire.drop();
    await until(() => live.status !== 'live');
    await until(() => live.status === 'live');
    await tick(80);
    expect(wire.note('problem')?.submitCount).toBe(1);
    expect(wire.note('problem')?.answer).toEqual({ text: '3' });
  });

  it('옛 화면 + 새 서버: 번호 없는 답과 제출은 그대로 받고 확인 메시지를 보내지 않는다', async () => {
    const { room, join } = makeRoom();
    await callRoom(room, '/register', META, { method: 'POST' });
    const ws = join('student', 'old', META.receiptId);
    await sendTo(room, ws, { t: 'answer', item: 'problem', answer: { text: '9' } });
    await sendTo(room, ws, { t: 'submit', item: 'problem' });
    await sendTo(room, ws, { t: 'submit', item: 'problem' });
    expect(ws.sent.map((m: ServerMsg) => m.t)).toEqual(['item', 'item', 'item']);
    expect(ws.last('item')?.state).toMatchObject({ answer: { text: '9' }, submitCount: 2 });
  });
});
