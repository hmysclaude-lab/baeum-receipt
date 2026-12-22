/**
 * P4B-01, P4B-07: the room asks the DB whether its receipts are still shared. One answer without the row deleted a student's
 * ink for good, and a restored backup or a wrong key gives that answer to every room at once. Only a row that says "not
 * shared" ends a receipt at once; a row that is not there has to stay away for a week.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBackend, type FakeBackend } from './helpers/fakeBackend.ts';
import { FakeStorage, callRoom, makeRoom, sendTo } from './helpers/fakeRoom.ts';
import { buildRoomMeta, type LiveReceiptRow } from '../worker/routes/live.ts';

const TEACHER = '11111111-1111-4111-8111-111111111111';
const CASE = '33333333-3333-4333-8333-333333333333';
const DAY = 86_400_000;
const START = Date.parse('2026-12-22T03:00:00Z');
const add = (id: string) => ({ t: 'op', cid: `c-${id}`, op: { kind: 'add', item: 'problem', stroke: { id, tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 1 }, { x: 9, y: 9 }] } } });
const receipt = (n: number, over: Record<string, unknown> = {}) => ({
  id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`, teacher_id: TEACHER, case_id: CASE, live_scope: 'case', share_token: `A${n}A${n}A2`, share_enabled: true,
  expires_at: new Date(START + 30 * DAY).toISOString(), created_at: new Date(START).toISOString(), serial_no: `S-${n}`, stage: 'scan', memo_enabled: true, reveal_answers: false,
  answer_key: null, student_checks: {}, snapshot: { stage: 'scan', problemText: '1+1' }, ati_enabled: false, ...over,
});
type Row = ReturnType<typeof receipt>;
const metaOf = (row: Row) => buildRoomMeta(row as unknown as LiveReceiptRow);
const strokes = (storage: FakeStorage) => [...storage.map.keys()].filter((k) => k.startsWith('s:')).length;
const at = (ms: number) => vi.setSystemTime(START + ms);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function open(rows: Row[] = [receipt(1)]) {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const be: FakeBackend = makeBackend({ ATI_LINK_ENABLED: undefined });
  be.tables.cases.push({ id: CASE, teacher_id: TEACHER });
  // Another teacher's receipt: the DB is not empty.
  be.tables.receipts.push(...rows, receipt(99, { case_id: null, live_scope: 'receipt', teacher_id: '22222222-2222-4222-8222-222222222222' }));
  const made = makeRoom(new FakeStorage(), be.env);
  for (const row of rows) await callRoom(made.room, '/register', metaOf(row), { method: 'POST' });
  const ws = made.join('student', 'stu', rows[0].id);
  await sendTo(made.room, ws, add('one'));
  await made.room.alarm();
  const remove = (row: Row) => (be.tables.receipts = be.tables.receipts.filter((r) => r.id !== row.id));
  return { be, ...made, ws, rows, remove, copies: () => be.tables.receipt_solutions.length };
}
/** Answers the room's share question differently; null lets the real answer through. */
function onShareQuestion(answer: (n: number) => Response | Promise<Response> | null) {
  const real = globalThis.fetch;
  let n = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => (String(input).includes('/rest/v1/receipts?id=in.') ? await answer(n++) : null) ?? real(input, init));
}

describe('a receipt row the DB does not show', () => {
  it('one empty answer deletes nothing, and writing goes on once the Worker authorises the page again', async () => {
    const { room, storage, ws, join, rows, copies, be } = await open();
    onShareQuestion((n) => (n === 0 ? Response.json([]) : null));
    at(61_000);
    await room.alarm();
    expect([strokes(storage), copies()]).toEqual([1, 1]);
    expect(ws.closed?.code).toBe(4409);
    await callRoom(room, '/register', metaOf(rows[0]), { method: 'POST' });
    const again = join('student', 'stu', rows[0].id);
    await sendTo(room, again, add('two'));
    at(DAY);
    await room.alarm();
    expect(strokes(storage)).toBe(2);
    expect((be.tables.receipt_solutions[0] as { stroke_count?: number }).stroke_count).toBe(2);
    expect([...storage.map.keys()].some((k) => k.startsWith('ms:'))).toBe(false);
  });

  it('a DB restored to an older backup: the ink waits for days, and is all there when the row is put back', async () => {
    const { room, storage, remove, rows, be, copies } = await open();
    remove(rows[0]);
    be.tables.receipt_solutions = [];
    for (let day = 1; day <= 6; day += 1) {
      at(day * DAY + 61_000 * day);
      await room.alarm();
    }
    expect(strokes(storage)).toBe(1);
    be.tables.receipts.push(rows[0]);
    at(7 * DAY + 61_000 * 7);
    await room.alarm();
    expect([strokes(storage), copies()]).toEqual([1, 1]);
    at(30 * DAY - 1000);
    await room.alarm();
    expect(strokes(storage)).toBe(1);
  });

  it('a row that stays away for a week of daily checks was deleted: the ink goes too', async () => {
    const { room, storage, remove, rows } = await open();
    remove(rows[0]);
    const left: number[] = [];
    for (let day = 0; day <= 8; day += 1) {
      at(61_000 + day * (DAY + 1000));
      await room.alarm();
      left.push(strokes(storage));
    }
    expect(left.slice(0, 7)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(left.at(-1)).toBe(0);
    expect(storage.map.size).toBe(0);
  });

  it('many checks in a short time are not a week, and a week without checks is not enough either', async () => {
    const { room, storage, remove, rows } = await open();
    remove(rows[0]);
    for (let minute = 1; minute < 60; minute += 1) {
      at(minute * 61_000);
      await room.alarm();
    }
    expect(strokes(storage)).toBe(1);
    at(9 * DAY);
    await room.alarm();
    expect(strokes(storage)).toBe(1);
  });

  it('a key that sees no receipt at all is a failed check, not a missing row', async () => {
    const { room, storage, ws, be, rows } = await open();
    const kept = be.tables.receipts;
    be.tables.receipts = [];
    for (let day = 0; day <= 20; day += 1) {
      at(61_000 + day * (DAY + 1000));
      await room.alarm();
    }
    expect(strokes(storage)).toBe(1);
    expect(ws.closed).toBeFalsy();
    be.tables.receipts = kept;
    at(21 * DAY);
    await sendTo(room, ws, add('two'));
    await room.alarm();
    expect(strokes(storage)).toBe(2);
    expect(rows).toHaveLength(1);
  });

  it('still ends with the receipt: the expiry deletes the ink of a missing row', async () => {
    const row = receipt(1, { expires_at: new Date(START + 2 * DAY).toISOString() });
    const { room, storage, remove } = await open([row]);
    remove(row);
    at(DAY);
    await room.alarm();
    expect(strokes(storage)).toBe(1);
    at(2 * DAY + 1);
    await room.alarm();
    expect(storage.map.size).toBe(0);
  });

  it('one missing row among three keeps the note, which the others still show', async () => {
    const { room, storage, remove, rows } = await open([receipt(1), receipt(2), receipt(3)]);
    remove(rows[0]);
    for (let day = 0; day <= 9; day += 1) {
      at(61_000 + day * (DAY + 1000));
      await room.alarm();
    }
    expect(strokes(storage)).toBe(1);
    expect([...storage.map.keys()].filter((k) => k.startsWith('r:'))).toHaveLength(2);
  });
});

describe('an expired receipt whose note an unopened receipt of the case still shows', () => {
  const soon = () => receipt(1, { expires_at: new Date(START + DAY).toISOString() });
  it('a key that sees no receipt on that night deletes nothing, and the note goes on with the other receipt', async () => {
    const { room, storage, be } = await open([soon()]);
    const later = receipt(2);
    const kept = [...be.tables.receipts, later];
    be.tables.receipts = [];
    at(DAY + 1);
    await room.alarm();
    expect(strokes(storage)).toBe(1);
    be.tables.receipts = kept;
    at(DAY + 6 * 60_000);
    await room.alarm();
    expect(strokes(storage)).toBe(1);
    expect(storage.map.has(`r:${later.id}`)).toBe(true);
  });

  it('is deleted all the same after a week when the DB really has no receipt left', async () => {
    const { room, storage, be } = await open([soon()]);
    be.tables.receipts = [];
    at(DAY + 1);
    await room.alarm();
    expect(strokes(storage)).toBe(1);
    at(8 * DAY + 2);
    await room.alarm();
    expect(storage.map.size).toBe(0);
  });

  it('a deletion the teacher asked for does not wait, also for the last receipt of the DB', async () => {
    const { room, storage, be, rows } = await open();
    be.tables.receipts = [];
    await callRoom(room, '/purge', metaOf(rows[0]), { method: 'POST' });
    expect(storage.map.size).toBe(0);
  });
});

describe('a row that says it is no longer shared', () => {
  it('ends the receipt at once', async () => {
    const { room, storage, be, ws } = await open();
    be.tables.receipts[0].share_enabled = false;
    at(61_000);
    await room.alarm();
    expect(storage.map.size).toBe(0);
    expect(ws.closed?.code).toBe(4410);
  });

  it('is asked twice: sharing turned on again while the answer was on its way keeps the ink (P4B-07)', async () => {
    for (const registers of [true, false]) {
      const { room, storage, be, rows } = await open();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      onShareQuestion((n) => (n === 0 ? gate.then(() => Response.json([{ id: rows[0].id, share_enabled: false }])) : null));
      at(61_000);
      const alarm = room.alarm();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(be.tables.receipts[0].share_enabled).toBe(true);
      if (registers) await callRoom(room, '/register', metaOf(rows[0]), { method: 'POST' });
      release();
      await alarm;
      expect(strokes(storage)).toBe(1);
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
