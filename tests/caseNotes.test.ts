import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveRoomMeta, ServerMsg } from '../src/lib/live/protocol.ts';
import { ReceiptRoom } from '../worker/live/receiptRoom.ts';
import { buildRoomMeta, callRoom, loadReceiptSiblings, roomName, type LiveReceiptRow } from '../worker/routes/live.ts';
import type { WorkerEnv } from '../worker/env.ts';
import { handlePublicReceiptRoute, handleTeacherReceiptsRoute, sheetItemsForReceiptRow } from '../worker/routes/receipts.ts';
import { sheetItemHash } from '../src/lib/sheet/item.ts';
import { makeBackend } from './helpers/fakeBackend.ts';

/** 문항당 노트 1개 (decided 2026-12-10): one room per student case, receipts map their slots onto shared notes. */

afterEach(() => vi.restoreAllMocks());

const CASE = 'cccccccc-1111-4222-8333-444444444444';
const TEACHER = 'tttttttt-1111-4222-8333-444444444444'.replace(/t/g, 'a');
const env = { SUPABASE_URL: 'https://test.supabase.co', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'svc' } as WorkerEnv;
const later = new Date(Date.now() + 86_400_000).toISOString();

function row(id: string, stage: string, snapshot: Record<string, unknown>, scope: 'case' | 'receipt' | null = 'case'): LiveReceiptRow {
  return {
    id,
    teacher_id: TEACHER,
    case_id: CASE,
    live_scope: scope,
    expires_at: later,
    memo_enabled: true,
    reveal_answers: false,
    answer_key: null,
    snapshot: { stage, ...snapshot },
  };
}

const S = row('11111111-0000-4000-8000-000000000001', 'scan', { problemText: '핵심 문제' });
const E = row('11111111-0000-4000-8000-000000000002', 'express', { problemText: '핵심 문제' });
const R1 = row('11111111-0000-4000-8000-000000000003', 'reflect', { reconstructedItem: { prompt: '변형 1', choices: [{ id: 'a', text: '1' }] } });
const R2 = row('11111111-0000-4000-8000-000000000004', 'reflect', { reconstructedItem: { prompt: '변형 2' } });

describe('case note mapping', () => {
  it('puts every receipt of a case in one room and maps slots to shared notes', () => {
    expect(roomName(S)).toBe(`case:${CASE}`);
    expect(roomName(R1)).toBe(`case:${CASE}`);
    expect(roomName({ ...S, live_scope: null })).toBe(S.id); // receipts issued before case notes keep their own room
    expect(buildRoomMeta(S).notes).toEqual({ problem: 'problem' });
    expect(buildRoomMeta(E).notes).toEqual({ problem: 'problem' });
    const n1 = buildRoomMeta(R1).notes?.reconstructed;
    expect(n1).toMatch(/^variant:[0-9a-f]{16}$/);
    expect(buildRoomMeta({ ...R1, id: 'x' }).notes?.reconstructed).toBe(n1); // same problem reissued → same note
    expect(buildRoomMeta(R2).notes?.reconstructed).not.toBe(n1);
    expect(buildRoomMeta({ ...S, live_scope: 'receipt' }).notes).toBeUndefined();
  });
});

describe('issuing reconstructed notes by their printed item', () => {
  const original = {
    prompt: '그림의 두 길이를 비교하세요.',
    box: { kind: 'conditions', items: ['AB = 3'] },
    choices: [{ id: 'a', text: '같다' }, { id: 'b', text: '다르다' }],
    figureText: '선분 AB 위의 점 P',
  };
  const revised = { ...original, box: { kind: 'conditions', items: ['AB = 5'] } };

  function issuer() {
    const backend = makeBackend({ ATI_LINK_ENABLED: '0' });
    backend.sessionUser = {
      id: TEACHER, email: 'teacher@example.com', email_confirmed_at: '2026-12-01T00:00:00Z',
      app_metadata: { role: 'teacher', provider: 'google', providers: ['google'] },
    };
    backend.tables.cases.push({ id: CASE, teacher_id: TEACHER });
    function post(variant: Record<string, unknown>, caseId = CASE) {
      const request = new Request('https://example.com/api/receipts', {
        method: 'POST', headers: { Authorization: 'Bearer token' },
        body: JSON.stringify({ caseId, stage: 'reflect', memoEnabled: true,
          snapshot: { stage: 'reflect', reconstructedItem: variant, variantNoteId: 'bad0bad0bad0bad0' } }),
      });
      return handleTeacherReceiptsRoute(request, backend.env, '');
    }
    async function issue(variant: Record<string, unknown>) {
      const response = await post(variant);
      expect(response.status).toBe(200);
      const issued = await response.json() as { id: string; shareToken: string; snapshot: Record<string, unknown> };
      expect(issued.snapshot).not.toHaveProperty('variantNoteId');
      const dbRow = backend.tables.receipts.find((r) => r.id === issued.id) as unknown as LiveReceiptRow;
      const note = buildRoomMeta(dbRow).notes?.reconstructed;
      expect(note).toMatch(/^variant:[a-f0-9]{16}$/);
      expect(note).not.toBe('variant:bad0bad0bad0bad0');
      const meta = backend.rooms.get(`case:${CASE}`)?.storage.map.get(`r:${issued.id}`) as LiveRoomMeta;
      expect(meta.notes?.reconstructed).toBe(note);
      return { ...issued, note };
    }
    function addLegacy(variant: Record<string, unknown>) {
      const legacy = row(crypto.randomUUID(), 'reflect', { reconstructedItem: variant });
      backend.tables.receipts.push({ ...legacy, share_enabled: true });
      return legacy;
    }
    return { backend, issue, post, addLegacy };
  }

  /** Hold a single SQL INSERT after note selection but before the row becomes visible to the following SELECT. */
  function pauseFirstInsert() {
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<boolean>();
    const mock = vi.mocked(globalThis.fetch);
    const backendFetch = mock.getMockImplementation()!;
    let first = true;
    mock.mockImplementation(async (input, init) => {
      if (first && new URL(String(input)).pathname === '/rest/v1/receipts' && init?.method === 'POST') {
        first = false;
        entered.resolve();
        if (!(await released.promise)) throw new Error('simulated aborted INSERT');
      }
      return backendFetch(input, init);
    });
    return { entered: entered.promise, release: released.resolve };
  }

  it('splits box and figure changes, converges on concurrent identical issues and hides the mapping from students', async () => {
    const { backend, issue } = issuer();
    const [first, duplicate, changed] = await Promise.all([issue(original), issue(original), issue(revised)]);
    expect(first.shareToken).not.toBe(duplicate.shareToken);
    expect(first.note).toBe(duplicate.note);
    expect(changed.note).not.toBe(first.note);
    expect((await issue({ ...original, hint: '다시 읽기' })).note).toBe(first.note);
    expect((await issue({ ...original, figureText: '선분 AC 위의 점 Q' })).note).not.toBe(first.note);
    const res = await handlePublicReceiptRoute(new Request('https://example.com/'), backend.env, first.shareToken);
    expect(res.status).toBe(200);
    const publicReceipt = await res.json() as { snapshot: Record<string, unknown> };
    expect(publicReceipt.snapshot).toMatchObject({ reconstructedItem: original });
    expect(JSON.stringify(publicReceipt)).not.toMatch(/variantNoteId|variantSheetHash/);

    const list = await handleTeacherReceiptsRoute(new Request('https://example.com/api/receipts', {
      headers: { Authorization: 'Bearer token' },
    }), backend.env, '');
    expect(list.status).toBe(200);
    const history = await list.json() as { items: Array<{ id: string; snapshot: Record<string, unknown> }> };
    expect(history.items.find((r) => r.id === first.id)?.snapshot).toEqual(first.snapshot);
    expect(JSON.stringify(history)).not.toMatch(/variantNoteId|variantSheetHash/);
  });

  it('reuses an identical legacy sheet and remembers the bridge after the original receipt is removed', async () => {
    const { backend, issue, addLegacy } = issuer();
    const legacy = addLegacy(original);
    const oldNote = buildRoomMeta(legacy).notes?.reconstructed;
    const [same, different] = await Promise.all([issue(original), issue(revised)]);
    expect(same.note).toBe(oldNote);
    expect(different.note).not.toBe(oldNote);
    backend.tables.receipts = backend.tables.receipts.filter((r) => r.id !== legacy.id);
    expect((await issue(original)).note).toBe(oldNote);
    expect((await issue(revised)).note).toBe(different.note);
  });

  it('shares the legacy note for simultaneous first issues with equivalent printed stems', async () => {
    const { issue, addLegacy } = issuer();
    const legacy = addLegacy(original);
    const old = buildRoomMeta(legacy).notes?.reconstructed;
    const [same, padded] = await Promise.all([issue(original), issue({ ...original, prompt: `  ${original.prompt}  ` })]);
    expect([same.note, padded.note]).toEqual([old, old]);
  });

  it('prioritizes the saved sheet mapping when a differently printed item previously adopted this spelling’s legacy note', async () => {
    const { backend, issue, addLegacy } = issuer();
    const whitespace = { ...original, prompt: ` ${original.prompt} ` };
    const legacyA = addLegacy(original);
    const legacyB = addLegacy({ ...revised, prompt: whitespace.prompt });
    const keyForA = buildRoomMeta(legacyA).notes?.reconstructed;
    const keyForB = buildRoomMeta(legacyB).notes?.reconstructed;
    expect(keyForA).not.toBe(keyForB);
    // The divergent mapping appears first in the receipt store.
    expect((await issue(revised)).note).toBe(keyForB);
    expect((await issue(original)).note).toBe(keyForA);
    backend.tables.receipts = backend.tables.receipts.filter((r) => r.id !== legacyA.id && r.id !== legacyB.id);
    expect((await issue(whitespace)).note).toBe(keyForA);
  });

  it.each([false, true])('serializes the actual INSERT through deletion of the last legacy receipt (changed = %s)', async (changed) => {
    const { backend, issue, post, addLegacy } = issuer();
    const legacy = addLegacy(original);
    const oldNote = buildRoomMeta(legacy).notes!.reconstructed!;
    await callRoom(backend.env, legacy, '/register', { method: 'POST' });

    const hold = pauseFirstInsert();
    const first = issue(original);
    await hold.entered;
    backend.tables.receipts = backend.tables.receipts.filter((r) => r.id !== legacy.id);
    await callRoom(backend.env, legacy, '/purge', { method: 'POST' });
    expect(backend.rooms.get(`case:${CASE}`)!.storage.map.size).toBe(0);
    if (changed) addLegacy(revised); // Different print, same legacy ID: the second request would try to adopt it.

    const room = backend.rooms.get(`case:${CASE}`)!.room;
    const entered = Promise.withResolvers<void>();
    const run = room.fetch.bind(room);
    vi.spyOn(room, 'fetch').mockImplementation((request) => {
      if (new URL(request.url).pathname === '/issue-variant') entered.resolve();
      return run(request);
    });
    const next = issue(changed ? revised : original);
    await entered.promise;
    // A different case can finish while the first is still blocked. The waiting case hasn't re-read SQL.
    const other = 'cccccccc-1111-4222-8333-555555555555';
    backend.tables.cases.push({ id: other, teacher_id: TEACHER });
    expect((await post(original, other)).status).toBe(200);
    const exactReads = backend.requests.filter(({ url }) => {
      const query = new URL(url).searchParams;
      return query.get('case_id') === `eq.${CASE}` && query.has('snapshot->>variantSheetHash');
    });
    expect(exactReads).toHaveLength(1);
    hold.release(true);
    expect((await first).note).toBe(oldNote);
    if (changed) expect((await next).note).not.toBe(oldNote);
    else expect((await next).note).toBe(oldNote);
  });

  it('releases the case queue after an INSERT rejects and a retry reuses the one committed note', async () => {
    const { backend, issue, post, addLegacy } = issuer();
    const legacy = addLegacy(original);
    const hold = pauseFirstInsert();
    const failed = post(original);
    await hold.entered;
    const next = issue(original);
    hold.release(false);
    expect((await failed).status).toBe(503);
    const successor = await next;
    expect(successor.note).toBe(buildRoomMeta(legacy).notes?.reconstructed);
    expect(backend.tables.receipts.filter((r) => r.id !== legacy.id)).toHaveLength(1);
    expect((await issue(original)).note).toBe(successor.note);
  });

  it.each([false, true])('uses the frozen paper when the receipt that printed it is gone (revised = %s)', async (changed) => {
    const { backend, issue, addLegacy } = issuer();
    // The surviving legacy receipt still points at the old note. Its sibling that printed the paper is gone.
    const survivor = addLegacy(changed ? revised : original);
    const oldNote = buildRoomMeta(survivor).notes!.reconstructed!;
    await callRoom(backend.env, survivor, '/register', { method: 'POST' });
    const storage = backend.rooms.get(`case:${CASE}`)!.storage;
    const oldSheet = sheetItemsForReceiptRow({ snapshot: { stage: 'reflect', reconstructedItem: original } }).reconstructed!;
    const frozen = { v: 1, hash: sheetItemHash(oldSheet), item: oldSheet, layout: { h: 400, runs: [] } };
    await storage.put(`sh:${oldNote}`, frozen);
    await storage.put(`s:${oldNote}:previous`, { id: 'previous' });
    const result = await issue(changed ? revised : original);
    if (changed) expect(result.note).not.toBe(oldNote);
    else expect(result.note).toBe(oldNote);
    expect(storage.map.get(`sh:${oldNote}`)).toEqual(frozen);
    expect(storage.map.get(`s:${oldNote}:previous`)).toEqual({ id: 'previous' });
  });

  it('does not issue a link if the legacy paper cannot be checked', async () => {
    const { backend, post, addLegacy } = issuer();
    addLegacy(original);
    delete backend.env.RECEIPT_ROOM;
    expect((await post(original)).status).toBe(503);
    expect(backend.tables.receipts).toHaveLength(1);
  });

  it('leaves already-colliding legacy links intact and assigns separate new notes to both printed items', async () => {
    const { issue, addLegacy } = issuer();
    const a = addLegacy(original);
    const b = addLegacy(revised);
    const old = buildRoomMeta(a).notes?.reconstructed;
    expect(buildRoomMeta(b).notes?.reconstructed).toBe(old);
    const [one, two] = await Promise.all([issue(original), issue(revised)]);
    expect(new Set([one.note, two.note, old]).size).toBe(3);
  });

  it('avoids adopting a legacy note when the bounded compatibility lookup cannot establish its content', async () => {
    const { issue, addLegacy } = issuer();
    for (let i = 0; i < 16; i++) addLegacy(original);
    const other = addLegacy(revised);
    expect((await issue(original)).note).not.toBe(buildRoomMeta(other).notes?.reconstructed);
  });
});

/* ------------------------------------------------------------------ room with fakes */

class FakeStorage {
  map = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(k: string) {
    return this.map.has(k) ? (structuredClone(this.map.get(k)) as T) : undefined;
  }
  async put(k: string | Record<string, unknown>, v?: unknown) {
    if (typeof k === 'string') this.map.set(k, structuredClone(v));
    else for (const [kk, vv] of Object.entries(k)) this.map.set(kk, structuredClone(vv));
  }
  async delete(k: string | string[]) {
    for (const x of Array.isArray(k) ? k : [k]) this.map.delete(x);
  }
  async list<T>({ prefix }: { prefix: string }) {
    const out = new Map<string, T>();
    for (const k of [...this.map.keys()].sort()) if (k.startsWith(prefix)) out.set(k, structuredClone(this.map.get(k)) as T);
    return out;
  }
  async deleteAll() {
    this.map.clear();
  }
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(t: number) {
    this.alarm = t;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}

class FakeSocket {
  sent: ServerMsg[] = [];
  closed: { code: number; reason: string } | null = null;
  private att: unknown = null;
  send(t: string) {
    this.sent.push(JSON.parse(t));
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
  }
  serializeAttachment(a: unknown) {
    this.att = a;
  }
  deserializeAttachment() {
    return this.att;
  }
  ops() {
    return this.sent.filter((m): m is Extract<ServerMsg, { t: 'op' }> => m.t === 'op');
  }
}

function makeRoom(storage = new FakeStorage()) {
  const sockets: FakeSocket[] = [];
  const state = { storage, acceptWebSocket: (ws: FakeSocket) => sockets.push(ws), getWebSockets: () => sockets.filter((s) => !s.closed) };
  const room = new ReceiptRoom(state as unknown as DurableObjectState, env);
  const join = (role: 'student' | 'teacher', clientId: string, receiptId: string) => {
    const ws = new FakeSocket();
    state.acceptWebSocket(ws);
    ws.serializeAttachment({ role, clientId, receiptId });
    return ws;
  };
  return { room, storage, join };
}

const call = (room: ReceiptRoom, path: string, meta: LiveRoomMeta, init: RequestInit = {}) =>
  room.fetch(new Request(`https://room${path}`, { ...init, headers: { 'x-live-meta': JSON.stringify(meta) } }));
const send = (room: ReceiptRoom, ws: FakeSocket, msg: unknown) => room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(msg));
const pen = (id: string) => ({ id, tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 1 }, { x: 9, y: 9 }] });

describe('case room: one note per problem across stage receipts', () => {
  it('shares the core-problem note between S and E, keeps each reconstructed problem separate, and follows retention', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]', { status: 200 }));
    const { room, storage, join } = makeRoom();
    for (const r of [S, E, R1]) await call(room, '/workspace', buildRoomMeta(r));
    const sStudent = join('student', 'S1', S.id);
    const eTeacher = join('teacher', 'T1', E.id);
    const rStudent = join('student', 'R1', R1.id);

    await send(room, sStudent, { t: 'op', cid: 'c1', op: { kind: 'add', item: 'problem', stroke: pen('p1') } });
    expect(eTeacher.ops().map((m) => [m.op.item, m.op.kind === 'add' && m.op.stroke.id])).toEqual([['problem', 'p1']]);
    expect(rStudent.ops()).toHaveLength(0); // different problem, different note

    await send(room, rStudent, { t: 'op', cid: 'c2', op: { kind: 'add', item: 'reconstructed', stroke: pen('v1') } });
    expect(sStudent.ops().map((m) => m.op.item)).toEqual(['problem']);

    // E's workspace shows the stroke written through S, under E's own slot name.
    const ws = (await (await call(room, '/workspace', buildRoomMeta(E))).json()) as { state: { items: Record<string, { strokes: { id: string }[] }> }; log: { op: { item: string } }[] };
    expect(ws.state.items.problem.strokes.map((s) => s.id)).toEqual(['p1']);
    expect(ws.log.map((e) => e.op.item)).toEqual(['problem']);

    // Turning S off keeps the note for E; turning E off too deletes it. R's note is untouched.
    await call(room, '/purge', buildRoomMeta(S), { method: 'POST' });
    expect(sStudent.closed?.code).toBe(4410);
    expect([...storage.map.keys()].some((k) => k.startsWith('s:problem:'))).toBe(true);
    await call(room, '/purge', buildRoomMeta(E), { method: 'POST' });
    const keys = [...storage.map.keys()];
    expect(keys.some((k) => k.startsWith('s:problem:') || k.startsWith('l:problem:') || k === 'i:problem')).toBe(false);
    expect(keys.some((k) => k.startsWith(`s:${buildRoomMeta(R1).notes?.reconstructed}:`))).toBe(true);
    await call(room, '/purge', buildRoomMeta(R1), { method: 'POST' });
    expect(storage.map.size).toBe(0);
  });

  it('moves rooms written before case notes (meta + global log) to the new layout without losing strokes or history', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]', { status: 200 }));
    const storage = new FakeStorage();
    const legacy = buildRoomMeta({ ...S, live_scope: null });
    await storage.put({
      meta: legacy,
      'i:problem': { pages: 1, answer: null, submittedAt: null, submitCount: 0, result: null, teacherVerdict: null, lastStudentAt: 5 },
      's:problem:a': { ...pen('a'), author: 'student', t0: 1, t1: 2 },
      'log:n': 1,
      'l:000000': [{ ts: 2, by: 'student', op: { kind: 'add', item: 'problem', stroke: { ...pen('a'), author: 'student', t0: 1, t1: 2 } } }],
    });
    const { room } = makeRoom(storage);
    const res = (await (await call(room, '/workspace', legacy)).json()) as { state: { items: Record<string, { strokes: unknown[] }> }; log: unknown[] };
    expect(res.state.items.problem.strokes).toHaveLength(1);
    expect(res.log).toHaveLength(1);
    expect(storage.map.has('meta')).toBe(false);
    expect(storage.map.has('log:n')).toBe(false);
    expect(storage.map.get('ln:problem')).toBe(1);
    expect(storage.map.has('l:problem:000000')).toBe(true);
  });
});

describe('student stage tabs', () => {
  it('lists the same student shared receipts in S→E→F→R order with pad status', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/receipts?case_id=eq.')) {
        return new Response(
          JSON.stringify([
            { id: R1.id, share_token: 'R2R2R2', stage: 'reflect', serial_no: 'R-1', created_at: '2026-12-10T03:00:00Z', memo_enabled: true, snapshot: R1.snapshot },
            { id: S.id, share_token: 'S2S2S2', stage: 'scan', serial_no: 'S-1', created_at: '2026-12-10T01:00:00Z', memo_enabled: true, snapshot: S.snapshot },
            { id: E.id, share_token: 'E2E2E2', stage: 'express', serial_no: 'E-1', created_at: '2026-12-10T02:00:00Z', memo_enabled: false, snapshot: {} },
          ]),
          { status: 200 },
        );
      }
      if (url.includes('/rest/v1/receipt_solutions')) {
        return new Response(
          JSON.stringify([
            { receipt_id: S.id, item_key: 'problem', submitted_at: '2026-12-10T01:10:00Z', last_student_at: null, stroke_count: 3 },
            { receipt_id: R1.id, item_key: 'reconstructed', submitted_at: null, last_student_at: '2026-12-10T03:05:00Z', stroke_count: 1 },
          ]),
          { status: 200 },
        );
      }
      return new Response('[]', { status: 200 });
    });
    const tabs = await loadReceiptSiblings(env, new Request('https://w/x'), { id: E.id, case_id: CASE }, 'https://re.atimath.app');
    expect(tabs?.map((t) => [t.stage, t.current, t.hasPad, t.status, t.url])).toEqual([
      ['scan', false, true, 'submitted', 'https://re.atimath.app/S2S2S2'],
      ['express', true, false, 'none', 'https://re.atimath.app/E2E2E2'],
      ['reflect', false, true, 'writing', 'https://re.atimath.app/R2R2R2'],
    ]);
    expect(await loadReceiptSiblings(env, new Request('https://w/x'), { id: E.id, case_id: null }, 'https://re.atimath.app')).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ QA regressions (Codex, 2026-12-10) */

/** Routes the room's Supabase calls: the case's active receipts, everything else empty. */
function mockSupabase(activeCaseRows: () => LiveReceiptRow[] | 'down') {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = decodeURIComponent(String(input));
    if (url.includes('/rest/v1/receipts?case_id=eq.') && url.includes('live_scope=eq.case')) {
      const rows = activeCaseRows();
      return rows === 'down' ? new Response('{}', { status: 503 }) : new Response(JSON.stringify(rows), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  });
}

const notePresent = (storage: FakeStorage) => [...storage.map.keys()].some((k) => k.startsWith('s:problem:'));

describe('case room retention: a receipt that was never opened still keeps its note', () => {
  it('keeps S work for an E that was issued (registered) but never opened when S is turned off', async () => {
    mockSupabase(() => []);
    const { room, storage, join } = makeRoom();
    await call(room, '/register', buildRoomMeta(S), { method: 'POST' });
    await call(room, '/register', buildRoomMeta(E), { method: 'POST' }); // issuance, nobody opened E
    await call(room, '/workspace', buildRoomMeta(S));
    const s = join('student', 'S1', S.id);
    await send(room, s, { t: 'op', cid: 'c1', op: { kind: 'add', item: 'problem', stroke: pen('p1') } });
    await call(room, '/purge', buildRoomMeta(S), { method: 'POST' });
    expect(notePresent(storage)).toBe(true);
    const ws = (await (await call(room, '/workspace', buildRoomMeta(E))).json()) as { state: { items: Record<string, { strokes: unknown[] }> }; log: unknown[] };
    expect(ws.state.items.problem.strokes).toHaveLength(1);
    expect(ws.log).toHaveLength(1);
  });

  it('adopts an active receipt the room never heard of (registration failed) from the DB before deleting', async () => {
    let caseRows: LiveReceiptRow[] = [E]; // S is off in the DB already; E is shared and unexpired
    mockSupabase(() => caseRows);
    const { room, storage, join } = makeRoom();
    await call(room, '/workspace', buildRoomMeta(S)); // only S ever reached the room
    const s = join('student', 'S1', S.id);
    await send(room, s, { t: 'op', cid: 'c1', op: { kind: 'add', item: 'problem', stroke: pen('p1') } });
    await send(room, s, { t: 'submit', item: 'problem' });
    await call(room, '/purge', buildRoomMeta(S), { method: 'POST' });
    expect(notePresent(storage)).toBe(true);
    expect(storage.map.has(`r:${E.id}`)).toBe(true);
    // Once E stops too, nothing is left.
    caseRows = [];
    await call(room, '/purge', buildRoomMeta(E), { method: 'POST' });
    expect(storage.map.size).toBe(0);
  });

  it('keeps every note when the DB cannot be read, and cleans up on a later alarm', async () => {
    let caseRows: LiveReceiptRow[] | 'down' = 'down';
    mockSupabase(() => caseRows);
    const { room, storage, join } = makeRoom();
    await call(room, '/workspace', buildRoomMeta(S));
    const s = join('student', 'S1', S.id);
    await send(room, s, { t: 'op', cid: 'c1', op: { kind: 'add', item: 'problem', stroke: pen('p1') } });
    await call(room, '/purge', buildRoomMeta(S), { method: 'POST' });
    expect(notePresent(storage)).toBe(true);
    expect(storage.map.get('gc')).toBe(CASE);
    expect(storage.alarm).not.toBeNull();
    caseRows = [];
    await room.alarm();
    expect(storage.map.size).toBe(0);
  });
});

describe('student stage tabs in a busy case', () => {
  it('lists the whole case (61 receipts), and past the 200 safety cap the newest plus the current one', async () => {
    const mk = (i: number, stage: string) => ({
      id: `22222222-0000-4000-8000-${String(i).padStart(12, '0')}`,
      share_token: `T${String(i).padStart(5, '0')}`,
      stage,
      serial_no: `N-${i}`,
      created_at: new Date(Date.UTC(2026, 11, 10, 0, i)).toISOString(),
      memo_enabled: true,
      snapshot: { problemText: '핵심 문제' },
    });
    let all = [...Array.from({ length: 60 }, (_, i) => mk(i + 1, 'scan')), mk(61, 'reflect')];
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = decodeURIComponent(String(input));
      urls.push(url);
      if (url.includes('/rest/v1/receipts?case_id=eq.')) {
        const desc = [...all].reverse();
        const limit = Number(url.match(/limit=(\d+)/)?.[1] ?? desc.length);
        return new Response(JSON.stringify(url.includes('order=created_at.desc') ? desc.slice(0, limit) : desc), { status: 200 });
      }
      const own = url.match(/\/rest\/v1\/receipts\?id=eq\.([0-9a-f-]+)/);
      if (own) return new Response(JSON.stringify(all.filter((r) => r.id === own[1])), { status: 200 });
      return new Response('[]', { status: 200 });
    });
    const tabs = (id: string) => loadReceiptSiblings(env, new Request('https://w/x'), { id, case_id: CASE }, 'https://re.atimath.app');
    // 61 receipts: every link lists all 61, its own tab marked current, the latest R included.
    const newest = await tabs(all[60].id);
    expect(newest).toHaveLength(61);
    expect(newest?.filter((t) => t.current).map((t) => t.stage)).toEqual(['reflect']);
    const first = await tabs(all[0].id);
    expect(first).toHaveLength(61);
    expect(first?.filter((t) => t.current).map((t) => t.serialNo)).toEqual(['N-1']);
    expect(first?.some((t) => t.stage === 'reflect')).toBe(true);
    // Past the safety cap: the newest 200, plus the current receipt when it is older.
    all = [...Array.from({ length: 204 }, (_, i) => mk(i + 1, 'scan')), mk(205, 'reflect')];
    expect(await tabs(all[204].id)).toHaveLength(200);
    const oldest = await tabs(all[0].id);
    expect(oldest).toHaveLength(201);
    expect(oldest?.filter((t) => t.current).map((t) => t.serialNo)).toEqual(['N-1']);
    expect(oldest?.some((t) => t.stage === 'reflect')).toBe(true);
    expect(urls.some((u) => /limit=20(?!\d)/.test(u))).toBe(false);
  });
});

describe('case room flush: changes made while a write is in flight are not lost', () => {
  it('writes summary rows for a receipt adopted when a 23503 sets another aside, and keeps a stroke that arrived mid-write', async () => {
    const posted: Array<Array<{ receipt_id: string; stroke_count: number }>> = [];
    let room!: ReceiptRoom;
    let s!: ReturnType<ReturnType<typeof makeRoom>['join']>;
    let midWrite = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('/rest/v1/receipts?case_id=eq.') && url.includes('live_scope=eq.case')) {
        return new Response(JSON.stringify([E]), { status: 200 }); // E is active but never reached the room
      }
      if (url.includes('/rest/v1/receipts?id=in.')) {
        return new Response(JSON.stringify([{ id: E.id, share_enabled: true }]), { status: 200 }); // the room asks who is still shared
      }
      if (url.includes('/rest/v1/receipt_solutions?on_conflict') && init?.method === 'POST') {
        const rows = JSON.parse(String(init.body)) as Array<{ receipt_id: string; stroke_count: number }>;
        if (rows[0].receipt_id === S.id) {
          if (midWrite) {
            midWrite = false;
            // The student keeps writing while this request is in flight.
            await send(room, s, { t: 'op', cid: 'c2', op: { kind: 'add', item: 'problem', stroke: pen('p2') } });
          }
          // S's receipt row was deleted (not just unshared).
          return new Response(JSON.stringify({ code: '23503' }), { status: 409 });
        }
        posted.push(rows);
        return new Response(null, { status: 201 });
      }
      return new Response('[]', { status: 200 });
    });
    const made = makeRoom();
    room = made.room;
    await call(room, '/workspace', buildRoomMeta(S)); // only S registered
    s = made.join('student', 'S1', S.id);
    await send(room, s, { t: 'op', cid: 'c1', op: { kind: 'add', item: 'problem', stroke: pen('p1') } });
    await send(room, s, { t: 'submit', item: 'problem' });

    await room.alarm(); // flush → S row gone (23503) → S set aside → E adopted from the DB
    expect(made.storage.map.has(`r:${E.id}`)).toBe(true);
    await room.alarm(); // the note is still dirty: E's rows are written with both strokes
    const eRows = posted.flat().filter((r) => r.receipt_id === E.id);
    expect(eRows.length).toBeGreaterThan(0);
    expect(eRows.at(-1)?.stroke_count).toBe(2);
  });
});
