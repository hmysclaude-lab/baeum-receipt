/**
 * META-45: small ways a slow or failed request to the DB cost a student's work or put a receipt in the wrong place.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBackend, type FakeBackend } from './helpers/fakeBackend.ts';
import { FakeStorage, callRoom, makeRoom, sendTo } from './helpers/fakeRoom.ts';
import { buildRoomMeta, handlePublicLiveRoute, type LiveReceiptRow } from '../worker/routes/live.ts';
import { handlePublicReceiptRoute, handleTeacherReceiptsRoute } from '../worker/routes/receipts.ts';

const TEACHER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CASE = '33333333-3333-4333-8333-333333333333';
const pen = (id: string) => ({ id, tool: 'pen', color: '#111111', width: 3, t0: 1, points: [{ x: 1, y: 1 }, { x: 9, y: 9 }] });
const add = (id: string) => ({ t: 'op', cid: `c-${id}`, op: { kind: 'add', item: 'problem', stroke: pen(id) } });
const receipt = (over: Record<string, unknown> = {}) => ({
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', teacher_id: TEACHER, case_id: null, live_scope: 'receipt', share_token: '2B2B2B', share_enabled: true,
  expires_at: new Date(Date.now() + 86_400_000).toISOString(), created_at: new Date().toISOString(), serial_no: 'S-1', stage: 'scan', memo_enabled: true, reveal_answers: false,
  answer_key: null, student_checks: {}, snapshot: { stage: 'scan', problemText: '1+1' }, ati_enabled: false, ...over,
});
const metaOf = (row: ReturnType<typeof receipt>) => buildRoomMeta(row as unknown as LiveReceiptRow);
type Copy = { strokes: Array<{ id: string }>; submitted_at: string | null; submit_count: number };
const copyOf = (be: FakeBackend) => be.tables.receipt_solutions[0] as unknown as Copy;
const intercept = (answer: (url: string, init?: RequestInit) => Promise<Response | null> | Response | null) => {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => (await answer(String(input), init)) ?? real(input, init));
};
afterEach(() => vi.restoreAllMocks());

describe('방이 DB 사본을 쓸 때 (META-45)', () => {
  it('늦게 도착한 옛 저장이 제출 시각과 제출 횟수를 지우지 않는다', async () => {
    const be = makeBackend(), row = receipt();
    be.tables.receipts.push(row);
    let release: () => void = () => undefined, writes = 0;
    intercept(async (url, init) => {
      if (url.includes('receipt_solutions') && init?.method === 'POST' && writes++ === 0) await new Promise<void>((r) => (release = r));
      return null;
    });
    const { room, join } = makeRoom(new FakeStorage(), be.env);
    await callRoom(room, '/register', metaOf(row), { method: 'POST' });
    const ws = join('student', 'stu', row.id);
    await sendTo(room, ws, add('a'));
    const slow = room.alarm();
    await new Promise((r) => setTimeout(r, 5));
    const submit = sendTo(room, ws, { t: 'submit', cid: 's1', item: 'problem' });
    await new Promise((r) => setTimeout(r, 5));
    release();
    await Promise.all([slow, submit]);
    await room.alarm();
    expect(copyOf(be).submitted_at).toBeTruthy();
    expect(copyOf(be).submit_count).toBe(1);
  });

  it('제출은 앞선 저장이 끝나기를 기다리지 않고 받았다고 답한다', async () => {
    const be = makeBackend(), row = receipt();
    be.tables.receipts.push(row);
    let release: () => void = () => undefined, writes = 0;
    intercept(async (url, init) => {
      if (url.includes('receipt_solutions') && init?.method === 'POST' && writes++ === 0) await new Promise<void>((r) => (release = r));
      return null;
    });
    const { room, join } = makeRoom(new FakeStorage(), be.env);
    await callRoom(room, '/register', metaOf(row), { method: 'POST' });
    const ws = join('student', 'stu', row.id);
    await sendTo(room, ws, add('a'));
    const slow = room.alarm();
    await new Promise((r) => setTimeout(r, 5));
    const submit = sendTo(room, ws, { t: 'submit', cid: 's1', item: 'problem' });
    await new Promise((r) => setTimeout(r, 5));
    expect(JSON.stringify(ws.sent)).toContain('"ack"');
    release();
    await Promise.all([slow, submit]);
  });

  it('비어 버린 방이 사본을 읽지 못하면, 빈 종이로 열어 사본을 덮지 않는다', async () => {
    const be = makeBackend(), row = receipt();
    be.tables.receipts.push(row);
    be.tables.receipt_solutions.push({ receipt_id: row.id, teacher_id: TEACHER, item_key: 'problem', strokes: [pen('old')], pages: 1, submit_count: 1, submitted_at: new Date().toISOString() });
    let down = true;
    intercept((url, init) => (down && url.includes('receipt_solutions') && (init?.method ?? 'GET') === 'GET' ? new Response('x', { status: 503 }) : null));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { room, join, storage } = makeRoom(new FakeStorage(), be.env);
    expect((await callRoom(room, '/register', metaOf(row), { method: 'POST' })).status).toBe(503);
    expect(storage.map.size).toBe(0);
    down = false;
    expect((await callRoom(room, '/register', metaOf(row), { method: 'POST' })).status).toBe(200);
    await sendTo(room, join('student', 'stu', row.id), add('new'));
    await room.alarm();
    expect(copyOf(be).strokes.map((s) => s.id).sort()).toEqual(['new', 'old']);
    expect(copyOf(be).submit_count).toBe(1);
  });

  it('사본을 읽는 사이에 두 화면이 함께 열어도, 먼저 쓴 획이 읽어 온 옛 사본에 묻히지 않는다', async () => {
    const be = makeBackend(), row = receipt();
    be.tables.receipts.push(row);
    be.tables.receipt_solutions.push({ receipt_id: row.id, teacher_id: TEACHER, item_key: 'problem', strokes: [pen('old')], pages: 1, submit_count: 0 });
    let reads = 0;
    intercept(async (url, init) => {
      if (url.includes('receipt_solutions') && (init?.method ?? 'GET') === 'GET' && reads++ === 1) await new Promise((r) => setTimeout(r, 30));
      return null;
    });
    const { room, join } = makeRoom(new FakeStorage(), be.env);
    const first = callRoom(room, '/register', metaOf(row), { method: 'POST' });
    const second = callRoom(room, '/register', metaOf(row), { method: 'POST' });
    await first;
    await sendTo(room, join('student', 'stu', row.id), add('new'));
    await second;
    await room.alarm();
    expect(copyOf(be).strokes.map((s) => s.id).sort()).toEqual(['new', 'old']);
  });

  it('학생 화면은 그 503 을 다시 해 볼 일로 받는다', async () => {
    const be = makeBackend(), row = receipt();
    be.tables.receipts.push(row);
    const env = { ...be.env, RECEIPT_ROOM: { idFromName: (n: string) => n, get: () => ({ fetch: async () => Response.json({ error: 'copy_unread' }, { status: 503 }) }) } };
    const res = await handlePublicLiveRoute(new Request('https://w.test/x', { method: 'POST', body: '{"msgs":[]}', headers: { 'CF-Connecting-IP': '198.51.100.201' } }), env as never, row.share_token);
    expect(res.status).toBe(503);
  });
});

describe('영수증 경로 (META-45)', () => {
  const teacher = { id: TEACHER, email: 't@example.com', email_confirmed_at: '2026-01-01', app_metadata: { role: 'teacher' } };
  it('사례를 확인하지 못하면, 사례에 붙지 않은 영수증을 말없이 만들지 않는다', async () => {
    const be = makeBackend();
    be.sessionUser = teacher as never;
    be.tables.cases.push({ id: CASE, teacher_id: TEACHER });
    let down = true;
    intercept((url) => (down && url.includes('/rest/v1/cases?') ? new Response('{}', { status: 503 }) : null));
    const issue = () => handleTeacherReceiptsRoute(new Request('https://w.test/x', { method: 'POST', headers: { Authorization: 'Bearer t' },
      body: JSON.stringify({ caseId: CASE, stage: 'scan', memoEnabled: true, snapshot: { stage: 'scan', problemText: '1+1' } }) }), be.env as never, '');
    const res = await issue();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/다시/);
    expect(be.tables.receipts).toEqual([]);
    down = false;
    expect((await issue()).status).toBeLessThan(300);
    expect(be.tables.receipts[0].case_id).toBe(CASE);
  });

  it('다른 교사의 삽화를 번호만 적어 내보내지 못한다', async () => {
    const be = makeBackend(), ill = '99999999-9999-4999-8999-999999999999';
    be.tables.receipts.push(receipt({ snapshot: { stage: 'reflect', reconstructedItem: { prompt: 'x', illustration: { id: ill } } } }));
    const png = new Uint8Array(200);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 128, 0, 0, 0, 96, 8, 2]);
    let owner = OTHER;
    intercept((url) => {
      if (url.includes('item_illustrations')) {
        const asked = /teacher_id=eq\.([0-9a-f-]+)/.exec(url)?.[1];
        return Response.json(asked && asked !== owner ? [] : [{ id: ill, storage_path: `${owner}/${ill}.png`, mime_type: 'image/png' }]);
      }
      return url.includes('/storage/v1/') ? new Response(png, { headers: { 'Content-Type': 'image/png' } }) : null;
    });
    const get = () => handlePublicReceiptRoute(new Request('https://w.test/x', { headers: { 'CF-Connecting-IP': '198.51.100.202' } }), be.env, `2B2B2B/illustrations/${ill}`);
    expect((await get()).status).toBe(404);
    owner = TEACHER;
    expect((await get()).status).toBe(200);
  });
});
