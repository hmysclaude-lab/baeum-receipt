/**
 * META-41: 다시 보기 기록이 개수로만 끊기면 한 덩어리가 저장 한도(값 하나에 8MB)를 넘고, 그 뒤로 쓴 필기까지 저장되지
 * 않는다. 한도를 지키는 저장소에서 큰 판을 여러 번 옮기고, 기록 저장이 실패해도 필기는 남는지 본다.
 */
import { serialize } from 'node:v8';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveLogEntry, LiveRoomMeta } from '../src/lib/live/protocol.ts';
import { FakeStorage, callRoom, makeRoom, postRoom, sendTo } from './helpers/fakeRoom.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

const VALUE_MAX = 8 * 1024 * 1024;
/** 값 하나의 크기를 재고, 정해 둔 키의 저장은 실패시킨다. */
class LimitStorage extends FakeStorage {
  largest = 0;
  refuse: (key: string) => boolean = () => false;
  override async put(k: string | Record<string, unknown>, v?: unknown) {
    const all = typeof k === 'string' ? { [k]: v } : k;
    for (const [key, value] of Object.entries(all)) {
      const size = key.length + serialize(value).length;
      this.largest = Math.max(this.largest, size);
      if (size > VALUE_MAX || this.refuse(key)) throw new Error('string or blob too big: SQLITE_TOOBIG');
    }
    // A SQLite-backed object takes any number of keys at once (the 128 of FakeStorage is the older kind's limit).
    for (const [key, value] of Object.entries(all)) this.map.set(key, structuredClone(value));
  }
}

const META: LiveRoomMeta = {
  receiptId: '11111111-1111-4111-8111-111111111111',
  teacherId: '22222222-2222-4222-8222-222222222222',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  memoEnabled: true,
  revealAnswers: false,
  items: ['problem'],
  answerKey: null,
};
const env = {} as never;
const pen = (id: string, n = 3, y = 100) => ({
  id,
  tool: 'pen',
  color: '#1f2937',
  width: 3,
  points: Array.from({ length: n }, (_, i) => ({ x: Math.round((10.1 + i * 1.3) * 10) / 10, y: Math.round((y + 0.7 + (i % 7)) * 10) / 10 })),
});
const op = (cid: string, body: Record<string, unknown>) => ({ t: 'op', cid, op: { item: 'problem', ...body } });
const workspace = async (made: ReturnType<typeof makeRoom>) =>
  (await (await callRoom(made.room, '/workspace', META)).json()) as { state: { items: { problem: { strokes: Array<{ id: string }> } } }; log: LiveLogEntry[] };

async function bigNote(moves: number) {
  const storage = new LimitStorage();
  const made = makeRoom(storage, env);
  await callRoom(made.room, '/register', META, { method: 'POST' });
  const ws = made.join('student', 'stu', META.receiptId);
  const all = Array.from({ length: 190 }, (_, i) => pen(`s${i}`, 50, 20 * (i % 28)));
  for (const s of all) await sendTo(made.room, ws, op(`a${s.id}`, { kind: 'add', stroke: s }));
  let failed = 0;
  for (let m = 0; m < moves; m += 1) {
    const strokes = all.map((s) => ({ ...s, points: s.points.map((p) => ({ x: p.x + m, y: p.y })) }));
    await sendTo(made.room, ws, op(`m${m}`, { kind: 'update', strokes })).catch(() => (failed += 1));
  }
  return { ...made, storage, ws, failed };
}

describe('다시 보기 기록의 크기 (META-41)', { timeout: 60_000 }, () => {
  it('획이 많은 판을 60번 통째로 옮긴 뒤에 쓴 필기도 저장되고, 기록도 빠짐없다', async () => {
    const { room, storage, ws, failed } = await bigNote(60);
    for (let i = 0; i < 20; i += 1) await sendTo(room, ws, op(`n${i}`, { kind: 'add', stroke: pen(`new${i}`) })).catch(() => undefined);
    const again = await workspace(makeRoom(storage, env));
    expect(failed).toBe(0);
    expect(again.state.items.problem.strokes.filter((s) => s.id.startsWith('new'))).toHaveLength(20);
    expect(again.log).toHaveLength(190 + 60 + 20);
    expect(again.log.at(-1)).toMatchObject({ op: { kind: 'add', stroke: { id: 'new19' } } });
    expect(storage.largest).toBeLessThan(2 * 1024 * 1024);
  });

  it('128획이 넘는 판을 통째로 옮기고 지울 때도 한 번에 넣는 키 수를 넘기지 않는다', async () => {
    const storage = new FakeStorage();
    const { room, join } = makeRoom(storage, env);
    await callRoom(room, '/register', META, { method: 'POST' });
    const ws = join('student', 'stu', META.receiptId);
    const all = Array.from({ length: 200 }, (_, i) => pen(`s${i}`));
    for (const s of all) await sendTo(room, ws, op(`a${s.id}`, { kind: 'add', stroke: s }));
    await sendTo(room, ws, op('move', { kind: 'update', strokes: all.map((s) => ({ ...s, width: 5 })) }));
    expect((storage.map.get('s:problem:s199') as { width: number }).width).toBe(5);
    await sendTo(room, ws, op('clear', { kind: 'erase', ids: all.map((s) => s.id) }));
    expect([...storage.map.keys()].filter((k) => k.startsWith('s:'))).toEqual([]);
  });

  it('방이 다시 떠도 같은 덩어리에 이어 쓴다', async () => {
    const { storage } = await bigNote(12);
    let made = makeRoom(storage, env);
    for (let i = 0; i < 5; i += 1) {
      made = makeRoom(storage, env);
      await callRoom(made.room, '/register', META, { method: 'POST' });
      await sendTo(made.room, made.join('student', `s${i}`, META.receiptId), op(`r${i}`, { kind: 'add', stroke: pen(`re${i}`) }));
    }
    const { log } = await workspace(makeRoom(storage, env));
    expect(log).toHaveLength(190 + 12 + 5);
    expect(new Set(log.map((e) => JSON.stringify(e.op.kind === 'add' ? e.op.stroke.id : e.ts))).size).toBeGreaterThan(190);
  });

  it('기록을 저장하지 못해도 필기는 저장되고, 학생은 저장됐다는 답을 받는다', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const storage = new LimitStorage();
    const { room, join } = makeRoom(storage, env);
    await callRoom(room, '/register', META, { method: 'POST' });
    const ws = join('student', 'stu', META.receiptId);
    await sendTo(room, ws, op('a', { kind: 'add', stroke: pen('a') }));
    storage.refuse = (key) => key.startsWith('l:');
    await sendTo(room, ws, op('b', { kind: 'add', stroke: pen('b') })).catch(() => undefined);
    expect(ws.ops().map((m) => m.cid)).toEqual(['a', 'b']);
    storage.refuse = () => false;
    await sendTo(room, ws, op('c', { kind: 'add', stroke: pen('c') }));
    const again = await workspace(makeRoom(storage, env));
    expect(again.state.items.problem.strokes.map((s) => s.id).sort()).toEqual(['a', 'b', 'c']);
    // Only what could not be written is missing from the replay.
    expect(again.log.map((e) => e.op.kind === 'add' && e.op.stroke.id)).toEqual(['a', 'c']);
  });

  it('ATIMATH 가 큰 판을 한 번에 옮겨 와도 덩어리를 넘기지 않는다', async () => {
    const storage = new LimitStorage();
    const made = makeRoom(storage, env);
    await callRoom(made.room, '/register', META, { method: 'POST' });
    const strokes = (dx: number) =>
      Array.from({ length: 20 }, (_, i) => ({
        id: `x${i}`,
        author: 'student',
        tool: 'pen',
        color: '#1f2937',
        width: 3,
        points: Array.from({ length: 1_900 }, (_, j) => ({ x: Math.round((10.1 + dx + (j % 900)) * 10) / 10, y: Math.round((20.3 + i * 20 + (j % 7)) * 10) / 10 })),
      }));
    for (let seq = 0; seq < 12; seq += 1) {
      const res = await postRoom(made.room, '/ext/ink', META, { note: 'problem', link: 'L', mode: 'save', seq, strokes: strokes(seq) });
      expect(res.status).toBe(200);
    }
    const { log, state } = await workspace(makeRoom(storage, env));
    expect(state.items.problem.strokes).toHaveLength(20);
    expect(log.length).toBeGreaterThanOrEqual(20 + 11);
    expect(storage.largest).toBeLessThan(2 * 1024 * 1024);
  });
});
