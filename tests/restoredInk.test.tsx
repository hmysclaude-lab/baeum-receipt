/**
 * META-64: 교사가 지운 학생 필기를 교사가 되돌리면 그 필기는 다시 학생의 것이어야 한다. 주인은 방이 기억한 것만 믿는다.
 */
import { document, tick } from './helpers/dom.ts';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useLiveSolution, type LiveSolutionApi } from '../src/lib/live/useLiveSolution.ts';
import { installLiveWire } from './helpers/liveWire.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveRoomMeta, LiveStroke, ServerMsg } from '../src/lib/live/protocol.ts';
import { cloneHistoryOp, undoLiveHistoryOp } from '../src/lib/scratchpad/liveHistory.ts';
import { canModify, diffStrokes } from '../src/lib/live/reducer.ts';
import { callRoom, makeRoom, sendTo, type FakeSocket } from './helpers/fakeRoom.ts';

const META: LiveRoomMeta = {
  receiptId: '11111111-1111-4111-8111-111111111111',
  teacherId: '22222222-2222-4222-8222-222222222222',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  memoEnabled: true,
  revealAnswers: false,
  items: ['problem'],
  answerKey: null,
};
const pen = (id: string) => ({ id, tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 1 }, { x: 9, y: 9 }], t0: 0, t1: 5 });
const op = (cid: string, body: Record<string, unknown>) => ({ t: 'op', cid, op: { item: 'problem', ...body } });

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]', { status: 200 }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function open(storage?: ReturnType<typeof makeRoom>['storage']) {
  const made = makeRoom(storage);
  await callRoom(made.room, '/register', META, { method: 'POST' });
  return { ...made, student: made.join('student', 'S', META.receiptId), teacher: made.join('teacher', 'T', META.receiptId) };
}
type Room = Awaited<ReturnType<typeof open>>;
const strokes = async (r: Room) =>
  ((await (await callRoom(r.room, '/workspace', META)).json()) as { state: { items: { problem: { strokes: LiveStroke[] } } } }).state.items.problem.strokes;
const lastAdded = (ws: FakeSocket) => {
  const m = ws.last('op') as Extract<ServerMsg, { t: 'op' }>;
  return m.op.kind === 'add' ? m.op.stroke : null;
};

/** 교사 화면이 「전체 지우기」와 「실행 취소」에서 보내는 것 그대로. */
async function eraseAndUndo(r: Room, between?: () => Promise<Room>): Promise<Room> {
  const before = await strokes(r);
  const history = cloneHistoryOp({ kind: 'erase', strokes: before });
  await sendTo(r.room, r.teacher, op('erase', { kind: 'erase', ids: before.map((s) => s.id) }));
  const next = between ? await between() : r;
  const restored = diffStrokes([], undoLiveHistoryOp([], history, () => true)).added;
  for (const s of restored) await sendTo(next.room, next.teacher, op(`undo-${s.id}`, { kind: 'add', stroke: { ...s, author: 'teacher', t0: 0, t1: 5 } }));
  return next;
}

describe('교사가 되돌린 학생 필기 (META-64)', () => {
  it('학생의 것으로 돌아오고, 학생이 다시 지울 수 있다', async () => {
    const r = await open();
    await sendTo(r.room, r.student, op('a', { kind: 'add', stroke: pen('mine') }));
    await sendTo(r.room, r.teacher, op('b', { kind: 'add', stroke: pen('teachers') }));
    await eraseAndUndo(r);
    expect((await strokes(r)).map((s) => [s.id, s.author])).toEqual([['mine', 'student'], ['teachers', 'teacher']]);
    await sendTo(r.room, r.student, op('c', { kind: 'erase', ids: ['mine'] }));
    expect(r.student.of('reject')).toEqual([]);
    expect((await strokes(r)).map((s) => s.id)).toEqual(['teachers']);
  });

  it('학생 화면에 곧바로 학생의 것으로 도착하고, 다시 보기에도 그렇게 남는다', async () => {
    const r = await open();
    await sendTo(r.room, r.student, op('a', { kind: 'add', stroke: pen('mine') }));
    await eraseAndUndo(r);
    expect(canModify('student', lastAdded(r.student)!)).toBe(true);
    const { log } = (await (await callRoom(r.room, '/workspace', META)).json()) as { log: Array<{ by: string; op: { kind: string; stroke?: LiveStroke } }> };
    expect(log.map((e) => [e.by, e.op.kind, e.op.stroke?.author])).toEqual([
      ['student', 'add', 'student'],
      ['teacher', 'erase', undefined],
      ['teacher', 'add', 'student'],
    ]);
  });

  it('지운 뒤 방이 잠들었다 깨어나도 주인을 기억한다', async () => {
    const r = await open();
    await sendTo(r.room, r.student, op('a', { kind: 'add', stroke: pen('mine') }));
    const next = await eraseAndUndo(r, () => open(r.storage));
    expect((await strokes(next)).map((s) => [s.id, s.author])).toEqual([['mine', 'student']]);
  });

  it('열려 있던 학생 화면에서도 새로 고치지 않고 다시 지울 수 있다', async () => {
    const made = makeRoom();
    const wire = await installLiveWire(META, made);
    let live!: LiveSolutionApi;
    function Page() {
      live = useLiveSolution({ mode: 'student', token: 'ABC234', wsUrl: 'wss://room.test/live', enabled: true });
      return null;
    }
    const root = createRoot(document.createElement('div'));
    flushSync(() => root.render(<Page />));
    const until = async (cond: () => boolean) => {
      for (const end = Date.now() + 3_000; !cond() && Date.now() < end; ) await tick(5);
    };
    await until(() => live.state !== null);
    live.commitStrokes('problem', [pen('mine') as never]);
    await until(() => wire.note('problem')?.strokes.length === 1);
    await eraseAndUndo({ ...made, student: made.join('student', 'S', META.receiptId), teacher: made.join('teacher', 'T', META.receiptId) });
    wire.receive();
    await tick(5);
    expect(live.strokesOf('problem').map((s) => [s.id, s.author])).toEqual([['mine', 'student']]);
    live.commitStrokes('problem', []);
    await until(() => wire.note('problem')?.strokes.length === 0);
    expect(wire.note('problem')?.strokes).toEqual([]);
    expect(live.lastError).toBeNull();
    flushSync(() => root.unmount());
  });

  it('보낸 쪽이 적은 주인은 믿지 않는다', async () => {
    const r = await open();
    // A teacher's new stroke that claims to be the student's stays the teacher's.
    await sendTo(r.room, r.teacher, op('x', { kind: 'add', stroke: { ...pen('new'), author: 'student' } }));
    // A student who sends the number of a stroke the teacher erased writes as a student, not as the teacher.
    await sendTo(r.room, r.teacher, op('y', { kind: 'add', stroke: pen('t1') }));
    await sendTo(r.room, r.teacher, op('z', { kind: 'erase', ids: ['t1'] }));
    await sendTo(r.room, r.student, op('w', { kind: 'add', stroke: { ...pen('t1'), author: 'teacher' } }));
    expect((await strokes(r)).map((s) => [s.id, s.author])).toEqual([['new', 'teacher'], ['t1', 'student']]);
  });
});
