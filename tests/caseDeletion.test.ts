/**
 * META-40: 사례를 지우거나 공유를 끄면 학생의 풀이가 방 저장소와 DB 사본에서 함께 없어져야 하고, 지우지 못했으면
 * 지웠다고 하지 않아야 한다. 실제 방·실제 경로를 메모리 DB 위에서 돌린다.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBackend, type FakeBackend } from './helpers/fakeBackend.ts';
import { FakeStorage, callRoom, makeRoom, sendTo, type FakeSocket } from './helpers/fakeRoom.ts';
import worker from '../worker/index.ts';
import { buildRoomMeta, type LiveReceiptRow } from '../worker/routes/live.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const TEACHER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CASE = '33333333-3333-4333-8333-333333333333';
const DAY = 86_400_000;
const pen = (id: string) => ({ id, tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 1 }, { x: 9, y: 9 }] });
const add = (id: string) => ({ t: 'op', cid: `c-${id}`, op: { kind: 'add', item: 'problem', stroke: pen(id) } });

function receipt(n: number, over: Record<string, unknown> = {}) {
  return {
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`,
    teacher_id: TEACHER,
    case_id: CASE,
    live_scope: 'case',
    share_token: `A${n}A${n}A2`,
    share_enabled: true,
    expires_at: new Date(Date.now() + 20 * DAY).toISOString(),
    created_at: new Date().toISOString(),
    serial_no: `S-${n}`,
    stage: 'scan',
    memo_enabled: true,
    reveal_answers: false,
    answer_key: null,
    student_checks: {},
    snapshot: { stage: 'scan', problemText: '1+1' },
    ati_enabled: false,
    ...over,
  };
}
const metaOf = (row: ReturnType<typeof receipt>) => buildRoomMeta(row as unknown as LiveReceiptRow);

/** 방 하나를 DB 와 나란히 띄운다(소켓을 붙일 수 있게). */
async function roomWithInk(rows = [receipt(1)]) {
  const be = makeBackend({ ATI_LINK_ENABLED: undefined });
  be.tables.cases.push({ id: CASE, teacher_id: TEACHER });
  be.tables.receipts.push(...rows);
  const made = makeRoom(new FakeStorage(), be.env);
  for (const row of rows) await callRoom(made.room, '/register', metaOf(row), { method: 'POST' });
  const ws = made.join('student', 'stu', rows[0].id);
  await sendTo(made.room, ws, add('before'));
  await made.room.alarm();
  return { be, ...made, ws };
}
/** `delete from cases` 가 DB 에서 하는 일(trg_cases_on_delete, FK set null). */
function deleteCaseInDb(be: FakeBackend) {
  be.tables.cases.length = 0;
  for (const r of be.tables.receipts) Object.assign(r, { share_enabled: false, case_id: null });
}
const inkKeys = (storage: FakeStorage) => [...storage.map.keys()].filter((k) => k.startsWith('s:'));
const later = (ms: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + ms);
};

describe('방은 공유가 꺼진 것을 스스로 알아챈다 (META-40)', () => {
  it('옛 화면이 사례를 DB 에서 바로 지워도, 학생이 더 쓰면 방이 스스로 비우고 학생을 내보낸다', async () => {
    const { be, room, storage, ws } = await roomWithInk();
    deleteCaseInDb(be);
    later(61_000);
    await sendTo(room, ws, add('after'));
    await room.alarm();
    expect(ws.closed?.code).toBe(4410);
    expect(storage.map.size).toBe(0);
    expect(be.tables.receipt_solutions).toEqual([]);
  });

  it('아무도 열지 않은 방도 만료까지 기다리지 않고 하루 안에 스스로 비운다', async () => {
    const { be, room, storage } = await roomWithInk();
    deleteCaseInDb(be);
    for (let i = 0; i < 3 && storage.map.size; i += 1) {
      expect(storage.alarm! - Date.now()).toBeLessThanOrEqual(DAY);
      later(storage.alarm! - Date.now() + 1);
      await room.alarm();
    }
    expect(storage.map.size).toBe(0);
    expect(be.tables.receipt_solutions).toEqual([]);
  });

  it('같은 사례의 다른 영수증이 살아 있으면 필기를 지우지 않는다', async () => {
    const { be, room, storage, ws } = await roomWithInk([receipt(1), receipt(2)]);
    be.tables.receipts[0].share_enabled = false;
    later(DAY + 1);
    await room.alarm();
    expect(ws.closed?.code).toBe(4410);
    expect(inkKeys(storage)).toEqual(['s:problem:before']);
  });

  it('DB 를 읽지 못하면 아무것도 지우지 않고 다시 묻는다', async () => {
    const { be, room, storage, ws } = await roomWithInk();
    const real = globalThis.fetch;
    let down = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      down && String(input).includes('/rest/v1/receipts?') ? new Response('{}', { status: 503 }) : real(input, init),
    );
    deleteCaseInDb(be);
    later(DAY + 1);
    await room.alarm();
    expect(ws.closed).toBeNull();
    expect(inkKeys(storage)).toHaveLength(1);
    expect(storage.alarm! - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    down = false;
    later(5 * 60_000 + 1);
    await room.alarm();
    expect(storage.map.size).toBe(0);
  });

  it('쓰고 있는 방도 공유 상태를 1분에 한 번보다 자주 묻지 않는다', async () => {
    const { be, room, ws } = await roomWithInk();
    const asked = () => be.requests.filter((r) => r.method === 'GET' && r.url.includes('/receipts?id=in.')).length;
    const before = asked();
    for (let i = 0; i < 12; i += 1) {
      later(5_000);
      await sendTo(room, ws, add(`n${i}`));
      await room.alarm();
    }
    expect(asked() - before).toBeLessThanOrEqual(2);
  });
});

const teacherUser = { id: TEACHER, email: 't@example.com', email_confirmed_at: '2026-01-01', app_metadata: { role: 'teacher' } };
/** 경로로 부르는 시험의 방. `down` 이면 방이 대답하지 않는다. */
async function server(rows = [receipt(1)]) {
  const be = makeBackend({ ATI_LINK_ENABLED: undefined });
  be.sessionUser = teacherUser;
  be.tables.cases.push({ id: CASE, teacher_id: TEACHER });
  be.tables.receipts.push(...rows);
  const { room, storage, join } = makeRoom(new FakeStorage(), be.env);
  const state = { down: false };
  (be.env as unknown as { RECEIPT_ROOM: unknown }).RECEIPT_ROOM = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        if (state.down) throw new Error('room down');
        return room.fetch(new Request(url, init));
      },
    }),
  };
  for (const row of rows) await callRoom(room, '/register', metaOf(row), { method: 'POST' });
  const ws: FakeSocket = join('student', 'stu', rows[0].id);
  await sendTo(room, ws, add('ink'));
  await room.alarm();
  const ask = (method: string, path: string, body?: unknown) =>
    worker.fetch(new Request(`https://w.test${path}`, { method, headers: { Authorization: 'Bearer t' }, ...(body ? { body: JSON.stringify(body) } : {}) }), be.env);
  return { be, room, storage, ws, state, ask };
}

describe('공유 끄기는 지운 것만 지웠다고 한다 (META-40)', () => {
  it('방을 비우지 못하면 실패라고 알리고, 다시 누르면 지워진다', async () => {
    const { be, storage, state, ask } = await server();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await ask('PATCH', `/api/receipts/${receipt(1).id}`, { shareEnabled: false });
    expect(failed.status).toBe(503);
    expect(((await failed.json()) as { error: string }).error).toBe('공유는 껐지만 학생 풀이 기록을 지우지 못했습니다. 잠시 뒤 한 번 더 눌러 주세요.');
    expect(be.tables.receipts[0].share_enabled).toBe(false);
    expect(be.tables.receipt_solutions).toEqual([]); // the copy the DB holds goes even while the room does not answer
    state.down = false;
    const again = await ask('PATCH', `/api/receipts/${receipt(1).id}`, { shareEnabled: false });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, shareEnabled: false });
    expect(storage.map.size).toBe(0);
  });
});

describe('사례 삭제 경로 (META-40)', () => {
  it('그 사례의 방과 DB 사본을 비운 뒤에 사례를 지운다', async () => {
    const { be, storage, ws, ask } = await server([receipt(1), receipt(2)]);
    expect(be.tables.receipt_solutions.length).toBeGreaterThan(0);
    const res = await ask('DELETE', `/api/cases/${CASE}`);
    expect(res.status).toBe(200);
    expect(ws.closed?.code).toBe(4410);
    expect(storage.map.size).toBe(0);
    expect(be.tables.receipt_solutions).toEqual([]);
    expect(be.tables.cases).toEqual([]);
    expect(be.tables.receipts.map((r) => r.share_enabled)).toEqual([false, false]);
    // Already gone (another device): nothing left to do is not a failure.
    expect((await ask('DELETE', `/api/cases/${CASE}`)).status).toBe(200);
  });

  it('방을 비우지 못하면 사례를 남기고 실패라고 알린다. 다시 지우면 된다', async () => {
    const { be, storage, state, ask } = await server();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await ask('DELETE', `/api/cases/${CASE}`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe('학생 풀이 기록을 지우지 못해 사례를 남겨 두었습니다. 학생 링크는 닫았습니다. 잠시 뒤 다시 삭제해 주세요.');
    expect(be.tables.cases).toHaveLength(1);
    state.down = false;
    expect((await ask('DELETE', `/api/cases/${CASE}`)).status).toBe(200);
    expect(be.tables.cases).toEqual([]);
    expect(storage.map.size).toBe(0);
  });

  it('다른 교사의 사례는 건드리지 않고, 로그인하지 않으면 거절한다', async () => {
    const { be, storage, ask } = await server([receipt(1, { teacher_id: OTHER })]);
    be.tables.cases[0].teacher_id = OTHER;
    expect((await ask('DELETE', `/api/cases/${CASE}`)).status).toBe(200);
    expect(be.tables.cases).toHaveLength(1);
    expect(be.tables.receipts[0].share_enabled).toBe(true);
    expect(inkKeys(storage)).toHaveLength(1);
    be.sessionUser = undefined;
    expect((await ask('DELETE', `/api/cases/${CASE}`)).status).toBe(401);
    expect((await ask('DELETE', '/api/cases/not-an-id')).status).toBe(401);
  });
});
