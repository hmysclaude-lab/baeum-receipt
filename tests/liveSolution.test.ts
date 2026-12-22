import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseClientMsg,
  sanitizeStrokeInput,
  emptyItemState,
  type LiveItemState,
  type LiveRoomMeta,
  type LiveStroke,
  type ServerMsg,
} from '../src/lib/live/protocol.ts';
import { applyLiveOp, diffStrokes, gradeStudentAnswer, itemViewForRole } from '../src/lib/live/reducer.ts';
import { buildReplay, strokesAt } from '../src/lib/live/replay.ts';
import { buildReceiptAnswerKey, liveItemsForSnapshot } from '../src/lib/live/answerKey.ts';
import { gradeAttempt } from '../src/lib/variant.ts';
import { signLiveTicket, verifyLiveTicket } from '../worker/live/ticket.ts';
import { ReceiptRoom } from '../worker/live/receiptRoom.ts';
import { __test as liveRouteTest, publicLiveInfo, sanitizeAnswerKey } from '../worker/routes/live.ts';
import { buildSecurityHeaders } from '../worker/securityHeaders.ts';
import type { WorkerEnv } from '../worker/env.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

const pen = (id: string, author: 'student' | 'teacher' = 'student', y = 100): LiveStroke => ({
  id,
  tool: 'pen',
  color: '#1f2937',
  width: 3,
  points: [
    { x: 10, y },
    { x: 20, y: y + 5 },
    { x: 30, y: y + 10 },
  ],
  author,
  t0: 0,
  t1: 400,
});

describe('live protocol validation', () => {
  it('cleans strokes and rejects malformed ones', () => {
    const s = sanitizeStrokeInput({ ...pen('a'), points: [{ x: 10.123, y: 99999 }], evil: '<script>' });
    expect(s).toEqual({ id: 'a', tool: 'pen', color: '#1f2937', width: 3, points: [{ x: 10.1, y: 12200 }] });
    expect(sanitizeStrokeInput({ ...pen('a'), color: 'url(javascript:alert(1))' })).toBeNull();
    expect(sanitizeStrokeInput({ ...pen('../x') })).toBeNull();
    expect(sanitizeStrokeInput({ ...pen('a'), points: [] })).toBeNull();
    expect(sanitizeStrokeInput({ ...pen('a'), points: [{ x: Number.NaN, y: 1 }] })).toBeNull();
  });

  it('parses only well-formed client messages and never trusts author fields', () => {
    const m = parseClientMsg(JSON.stringify({ t: 'op', cid: 'c1', op: { kind: 'add', item: 'problem', stroke: { ...pen('s1', 'teacher'), t0: 1000, t1: 1500 } } }));
    expect(m?.t).toBe('op');
    if (m?.t === 'op' && m.op.kind === 'add') {
      expect(m.op.stroke.author).toBe('student'); // placeholder; the room stamps the real role
      expect(m.op.stroke.t1 - m.op.stroke.t0).toBe(500);
    }
    expect(parseClientMsg(JSON.stringify({ t: 'op', cid: 'c1', op: { kind: 'add', item: 'secret', stroke: pen('s') } }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ t: 'reveal', value: 'yes' }))).toBeNull();
    expect(parseClientMsg('not json')).toBeNull();
    expect(parseClientMsg(JSON.stringify({ t: 'answer', item: 'reconstructed', answer: { choiceId: 'c2' } }))).toEqual({
      t: 'answer',
      item: 'reconstructed',
      answer: { choiceId: 'c2' },
    });
  });
});

describe('live room rules', () => {
  const base = (): LiveItemState => ({ ...emptyItemState(), strokes: [pen('s1', 'student'), pen('t1', 'teacher')] });

  it('a student cannot erase, move or overwrite a teacher stroke; the teacher can touch everything', () => {
    expect(applyLiveOp(base(), { kind: 'erase', item: 'problem', ids: ['t1'] }, 'student', 5).ok).toBe(false);
    expect(applyLiveOp(base(), { kind: 'update', item: 'problem', strokes: [pen('t1', 'student', 300)] }, 'student', 5).ok).toBe(false);
    expect(applyLiveOp(base(), { kind: 'add', item: 'problem', stroke: pen('t1', 'student') }, 'student', 5).ok).toBe(false);
    const erased = applyLiveOp(base(), { kind: 'erase', item: 'problem', ids: ['s1'] }, 'teacher', 5);
    expect(erased.ok && erased.state.strokes.map((s) => s.id)).toEqual(['t1']);
    const moved = applyLiveOp(base(), { kind: 'update', item: 'problem', strokes: [{ ...pen('s1', 'teacher', 300) }] }, 'teacher', 5);
    expect(moved.ok && moved.state.strokes[0]).toMatchObject({ id: 's1', author: 'student', points: pen('s1', 'student', 300).points });
  });

  it('stamps author and server time on add, keeps pen duration, grows pages with ink, never shrinks paper', () => {
    const res = applyLiveOp(emptyItemState(), { kind: 'add', item: 'problem', stroke: { ...pen('n', 'teacher', 1300), t0: 0, t1: 700 } }, 'student', 10_000);
    expect(res.ok && res.state.strokes[0]).toMatchObject({ author: 'student', t0: 9_300, t1: 10_000 });
    expect(res.ok && res.state.pages).toBe(3);
    expect(res.ok && res.state.lastStudentAt).toBe(10_000);
    const shrink = applyLiveOp({ ...emptyItemState(), pages: 4 }, { kind: 'page', item: 'problem', pages: 2 }, 'teacher', 1);
    expect(shrink.ok && shrink.state.pages).toBe(4);
  });

  it('turns pad onChange arrays into add/erase/update', () => {
    const prev = [pen('a'), pen('b')];
    const next = [pen('a', 'student', 300), pen('c')];
    const d = diffStrokes(prev, next);
    expect(d.added.map((s) => s.id)).toEqual(['c']);
    expect(d.erased).toEqual(['b']);
    expect(d.updated.map((s) => s.id)).toEqual(['a']);
  });
});

describe('grading and answer reveal', () => {
  const key = buildReceiptAnswerKey({
    responseKind: 'multiple-choice',
    choices: [
      { id: 'c1', text: '1:2' },
      { id: 'c2', text: '1:3' },
    ],
    answer: { choiceId: 'c2', canonical: '1:3' },
  } as never);

  it('grades on the server from the stored key; the core problem has no key and waits for the teacher', () => {
    expect(gradeStudentAnswer(key, 'reconstructed', { choiceId: 'c2' })).toEqual({ correct: true, expected: '1:3' });
    expect(gradeStudentAnswer(key, 'reconstructed', { choiceId: 'c1' })).toEqual({ correct: false, expected: '1:3' });
    expect(gradeStudentAnswer(key, 'problem', { text: '1:3' })).toEqual({ correct: null });
    const shortKey = buildReceiptAnswerKey({ responseKind: 'math-input', answer: { canonical: '-3/2', acceptable: ['-1.5'] } } as never);
    expect(gradeStudentAnswer(shortKey, 'reconstructed', { text: ' -1.5 ' }).correct).toBe(true);
    expect(gradeStudentAnswer(shortKey, 'reconstructed', { text: '-6/4' }).correct).toBe(true);
  });

  it('hides grading from students unless answers are revealed', () => {
    const item = { ...emptyItemState(), result: { correct: false, expected: '1:3' }, teacherVerdict: 'wrong' as const };
    expect(itemViewForRole(item, 'student', false)).toMatchObject({ result: null, teacherVerdict: null });
    expect(itemViewForRole(item, 'student', true)).toMatchObject({ result: { correct: false }, teacherVerdict: 'wrong' });
    expect(itemViewForRole(item, 'teacher', false).result?.expected).toBe('1:3');
  });

  it('keeps variant grading behaviour after moving it out of variant.ts', () => {
    const item = { responseKind: 'text-input', answer: { canonical: '\\text{3}' } } as never;
    expect(gradeAttempt(item, { value: '3', checked: true, correct: null, strokes: [] })).toBe(true);
  });

  it('validates teacher answer keys and lists only solvable items', () => {
    expect(sanitizeAnswerKey({ reconstructed: { responseKind: 'hack', canonical: 'x' } })).toBeNull();
    expect(sanitizeAnswerKey({ reconstructed: { responseKind: 'essay', canonical: 'x'.repeat(9_000) } })).toBeNull();
    expect(liveItemsForSnapshot({ problemText: '  ', reconstructedItem: { prompt: 'Q' } })).toEqual(['reconstructed']);
    expect(liveItemsForSnapshot({ problemText: 'P' })).toEqual(['problem']);
  });
});

describe('replay', () => {
  it('replays in writing order, shows strokes that were later erased, and shortens idle gaps', () => {
    const add = (id: string, t0: number, t1: number, by: 'student' | 'teacher' = 'student') => ({
      ts: t1,
      by,
      op: { kind: 'add' as const, item: 'problem' as const, stroke: { ...pen(id, by), t0, t1 } },
    });
    const log = [
      add('a', 1_000, 1_400),
      add('b', 61_400, 61_800), // 60 s idle before
      { ts: 62_000, by: 'teacher' as const, op: { kind: 'erase' as const, item: 'problem' as const, ids: ['a'] } },
      add('t', 62_100, 62_300, 'teacher'),
    ];
    const tl = buildReplay(log, 'problem', { maxGapMs: 1_000 });
    expect(tl.strokeCount).toBe(3);
    expect(tl.duration).toBeLessThan(5_000);
    expect(strokesAt(tl, 200).map((s) => s.id)).toEqual(['a']);
    expect(strokesAt(tl, 200)[0].points.length).toBeLessThan(3); // half-drawn
    const afterB = tl.events.find((e) => e.kind === 'erase')!.at - 1;
    expect(strokesAt(tl, afterB).map((s) => s.id)).toEqual(['a', 'b']);
    expect(strokesAt(tl, tl.duration).map((s) => s.id)).toEqual(['b', 't']);
    expect(buildReplay(log, 'problem', { maxGapMs: 0 }).duration).toBeGreaterThan(60_000);
  });
});

describe('teacher live tickets', () => {
  const secret = 'test-secret-0123456789';
  it('accepts a fresh ticket for its receipt only', async () => {
    const { ticket } = await signLiveTicket(secret, { receiptId: 'r1', teacherId: 'T' }, 1_000);
    expect(await verifyLiveTicket(secret, ticket, 'r1', 1_500)).toBe('T');
    expect(await verifyLiveTicket(secret, ticket, 'r2', 1_500)).toBeNull();
    expect(await verifyLiveTicket(secret, ticket, 'r1', 62_000)).toBeNull();
    expect(await verifyLiveTicket('other-secret-0123456', ticket, 'r1', 1_500)).toBeNull();
    const [p, s] = ticket.split('.');
    expect(await verifyLiveTicket(secret, `${p}x.${s}`, 'r1', 1_500)).toBeNull();
  });
});

describe('live routes and headers', () => {
  it('allows sockets only from this Worker, the public receipt domain, or local dev', () => {
    const env = { PUBLIC_RECEIPT_ORIGIN: 'https://re.atimath.app' } as WorkerEnv;
    const req = (origin: string | null, url = 'https://baeum-receipt.baeum-receipt.workers.dev/api/public/receipts/ABC234/live') =>
      new Request(url, { headers: origin ? { Origin: origin } : {} });
    expect(liveRouteTest.originAllowed(req('https://re.atimath.app'), env)).toBe(true);
    expect(liveRouteTest.originAllowed(req('https://baeum-receipt.baeum-receipt.workers.dev'), env)).toBe(true);
    expect(liveRouteTest.originAllowed(req('https://evil.example'), env)).toBe(false);
    expect(liveRouteTest.originAllowed(req(null), env)).toBe(false);
    expect(liveRouteTest.originAllowed(req('http://127.0.0.1:5173', 'http://127.0.0.1:8787/x'), env)).toBe(true);
    expect(liveRouteTest.originAllowed(req('http://127.0.0.1:5173'), env)).toBe(false);
  });

  it('gives students a direct Worker socket URL (Vercel cannot pass WebSockets) and nothing when the pad is off', () => {
    const req = new Request('https://baeum-receipt.baeum-receipt.workers.dev/api/public/receipts/ABC234');
    const info = publicLiveInfo(req, 'ABC234', { memo_enabled: true, reveal_answers: false, snapshot: { problemText: 'P' } });
    expect(info).toEqual({
      items: ['problem'],
      wsUrl: 'wss://baeum-receipt.baeum-receipt.workers.dev/api/public/receipts/ABC234/live',
      revealAnswers: false,
      shared: false,
    });
    expect(publicLiveInfo(req, 'ABC234', { memo_enabled: false, reveal_answers: false, snapshot: { problemText: 'P' } })).toBeUndefined();
  });

  it('adds the Worker wss origin to connect-src', () => {
    const csp = buildSecurityHeaders('https://x.supabase.co', { liveSocketOrigin: 'wss://baeum-receipt.baeum-receipt.workers.dev' })[
      'Content-Security-Policy'
    ];
    expect(csp).toMatch(/connect-src [^;]*wss:\/\/baeum-receipt\.baeum-receipt\.workers\.dev/);
    expect(buildSecurityHeaders(undefined, { liveSocketOrigin: "wss://x; script-src *" })['Content-Security-Policy']).not.toContain('script-src *');
  });
});

/* ------------------------------------------------------------------ Durable Object with fakes */

class FakeStorage {
  map = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    return this.map.has(key) ? (structuredClone(this.map.get(key)) as T) : undefined;
  }
  async put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    if (typeof key === 'string') this.map.set(key, structuredClone(value));
    else for (const [k, v] of Object.entries(key)) this.map.set(k, structuredClone(v));
  }
  async delete(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.map.delete(k);
  }
  async list<T>({ prefix }: { prefix: string }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (const k of [...this.map.keys()].sort()) if (k.startsWith(prefix)) out.set(k, structuredClone(this.map.get(k)) as T);
    return out;
  }
  async deleteAll(): Promise<void> {
    this.map.clear();
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async setAlarm(t: number): Promise<void> {
    this.alarm = t;
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

class FakeSocket {
  sent: ServerMsg[] = [];
  closed: { code: number; reason: string } | null = null;
  private attachment: unknown = null;
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
  }
  serializeAttachment(a: unknown) {
    this.attachment = a;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  last<T extends ServerMsg['t']>(t: T): Extract<ServerMsg, { t: T }> | undefined {
    return [...this.sent].reverse().find((m) => m.t === t) as Extract<ServerMsg, { t: T }> | undefined;
  }
}

function makeRoom(storage = new FakeStorage()) {
  const sockets: FakeSocket[] = [];
  const state = {
    storage,
    acceptWebSocket: (ws: FakeSocket) => sockets.push(ws),
    getWebSockets: () => sockets.filter((s) => !s.closed),
  };
  const env = { SUPABASE_URL: 'https://test.supabase.co', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'svc' } as WorkerEnv;
  const room = new ReceiptRoom(state as unknown as DurableObjectState, env);
  const join = (role: 'student' | 'teacher', clientId: string, receiptId = META.receiptId) => {
    const ws = new FakeSocket();
    state.acceptWebSocket(ws);
    ws.serializeAttachment({ role, clientId, receiptId });
    return ws;
  };
  return { room, storage, sockets, join };
}

const META: LiveRoomMeta = {
  receiptId: '11111111-2222-4333-8444-555555555555',
  teacherId: '99999999-8888-4777-8666-555555555555',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  memoEnabled: true,
  revealAnswers: false,
  items: ['problem', 'reconstructed'],
  answerKey: { reconstructed: { responseKind: 'multiple-choice', choiceId: 'c2', canonical: '1:3', choices: [{ id: 'c2', text: '1:3' }] } },
};

const roomFetch = (room: ReceiptRoom, path: string, meta: LiveRoomMeta = META, init: RequestInit = {}) =>
  room.fetch(new Request(`https://room${path}`, { ...init, headers: { ...(init.headers || {}), 'x-live-meta': JSON.stringify(meta) } }));

const send = (room: ReceiptRoom, ws: FakeSocket, msg: unknown) => room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(msg));

describe('ReceiptRoom (Durable Object)', () => {
  it('relays co-writing both ways, enforces permissions, grades on submit and hides results until reveal', async () => {
    const supabase: Array<{ url: string; method: string; body: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      supabase.push({ url: String(input), method: String(init?.method || 'GET'), body: String(init?.body || '') });
      return new Response('[]', { status: 200 });
    });
    const { room, join } = makeRoom();
    await roomFetch(room, '/workspace'); // loads meta
    const student = join('student', 'S');
    const teacher = join('teacher', 'T');

    await send(room, student, { t: 'op', cid: 'c1', op: { kind: 'add', item: 'problem', stroke: { ...pen('s1'), t0: 0, t1: 300 } } });
    expect(teacher.last('op')).toMatchObject({ by: 'student', from: 'S', op: { kind: 'add', stroke: { id: 's1', author: 'student' } } });
    expect(student.last('op')?.cid).toBe('c1');

    await send(room, teacher, { t: 'op', cid: 'c2', op: { kind: 'add', item: 'problem', stroke: { ...pen('t1'), color: '#dc2626' } } });
    expect(student.last('op')).toMatchObject({ by: 'teacher', op: { stroke: { id: 't1', author: 'teacher' } } });

    await send(room, student, { t: 'op', cid: 'c3', op: { kind: 'erase', item: 'problem', ids: ['t1'] } });
    expect(student.last('reject')).toMatchObject({ cid: 'c3', reason: 'forbidden', item: 'problem' });
    expect(student.last('reject')?.state?.strokes.map((s) => s.id)).toEqual(['s1', 't1']);

    await send(room, student, { t: 'cursor', item: 'problem', x: 5, y: 6 });
    expect(teacher.last('cursor')).toMatchObject({ from: 'S', by: 'student', x: 5, y: 6 });
    expect(student.last('cursor')).toBeUndefined();

    await send(room, student, { t: 'answer', item: 'reconstructed', answer: { choiceId: 'c2' } });
    await send(room, student, { t: 'submit', item: 'reconstructed' });
    expect(teacher.last('item')).toMatchObject({ item: 'reconstructed', state: { submitCount: 1, result: { correct: true, expected: '1:3' } } });
    expect(student.last('item')).toMatchObject({ item: 'reconstructed', state: { submitCount: 1, result: null } });
    expect(supabase.some((c) => c.url.includes('/rest/v1/receipt_solutions') && c.method === 'POST')).toBe(true);

    await send(room, teacher, { t: 'reveal', value: true });
    expect(student.last('reveal')?.value).toBe(true);
    expect(student.last('item')?.state.result).toEqual({ correct: true, expected: '1:3' });
    expect(supabase.some((c) => c.url.includes('/rest/v1/receipts?id=eq.') && c.body.includes('"reveal_answers":true'))).toBe(true);

    // Students cannot use teacher-only messages.
    await send(room, student, { t: 'verdict', item: 'problem', verdict: 'correct' });
    expect(teacher.last('item')?.item).toBe('reconstructed');
  });

  it('survives eviction: strokes, answers and the replay log come back from storage', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('[]', { status: 200 }));
    const first = makeRoom();
    await roomFetch(first.room, '/workspace');
    const s = first.join('student', 'S');
    for (let i = 0; i < 205; i += 1) {
      await send(first.room, s, { t: 'op', cid: `c${i}`, op: { kind: 'add', item: 'problem', stroke: pen(`p${i}`) } });
    }
    await send(first.room, s, { t: 'op', cid: 'e', op: { kind: 'erase', item: 'problem', ids: ['p0'] } });

    const second = makeRoom(first.storage);
    const res = await roomFetch(second.room, '/workspace');
    const data = (await res.json()) as { state: { items: Record<string, LiveItemState> }; log: unknown[] };
    expect(data.state.items.problem.strokes).toHaveLength(204);
    expect(data.log).toHaveLength(206);
  });

  it('rejects edits when the pad is off, answers HTTP fallback with hello first, and purges everything', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('[]', { status: 200 }));
    const { room, storage, join } = makeRoom();
    const off = { ...META, memoEnabled: false };
    await roomFetch(room, '/workspace', off);
    const s = join('student', 'S');
    await send(room, s, { t: 'op', cid: 'x', op: { kind: 'add', item: 'problem', stroke: pen('a') } });
    expect(s.last('reject')?.reason).toBe('disabled');

    const ex = await roomFetch(room, '/exchange', META, {
      method: 'POST',
      body: JSON.stringify({ msgs: [{ t: 'op', cid: 'h1', op: { kind: 'add', item: 'problem', stroke: pen('h') } }] }),
    });
    const { replies } = (await ex.json()) as { replies: ServerMsg[] };
    expect(replies[0].t).toBe('hello');
    expect(replies[0].t === 'hello' && replies[0].state.items.problem?.strokes.map((x) => x.id)).toEqual(['h']);
    expect(replies[1]).toMatchObject({ t: 'op', cid: 'h1', from: 'http-student' });
    expect(s.last('op')?.op).toMatchObject({ kind: 'add', stroke: { id: 'h' } });

    await roomFetch(room, '/purge', META, { method: 'POST' });
    expect(storage.map.size).toBe(0);
    expect(s.closed).toEqual({ code: 4410, reason: 'revoked' });
  });

  it('expires on its alarm and deletes the Supabase copy', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      calls.push(`${init?.method || 'GET'} ${String(input)}`);
      return new Response('[]', { status: 200 });
    });
    const { room, storage } = makeRoom();
    await roomFetch(room, '/workspace', { ...META, expiresAt: new Date(Date.now() - 1_000).toISOString() });
    await room.alarm();
    expect(storage.map.size).toBe(0);
    expect(calls.some((c) => c.startsWith('DELETE') && c.includes('/rest/v1/receipt_solutions?receipt_id=eq.'))).toBe(true);
  });
});

describe('ReceiptRoom sync failures', () => {
  // Changed on purpose (P4B-01): the DB saying once that the row is not there is also what a restored backup says, for every
  // room at once, so the ink is no longer deleted on the spot. tests/missingReceiptRow.test.ts follows it for a week.
  it('stops writing for a receipt whose row is gone (FK 23503) instead of retrying forever, and keeps the ink', async () => {
    let writes = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).includes('/rest/v1/receipt_solutions?on_conflict')) {
        writes += 1;
        return new Response(JSON.stringify({ code: '23503', message: 'violates foreign key constraint' }), { status: 409 });
      }
      return new Response('[]', { status: 200 });
    });
    const { room, storage, join } = makeRoom();
    await roomFetch(room, '/workspace');
    const s = join('student', 'S');
    await send(room, s, { t: 'op', cid: 'c', op: { kind: 'add', item: 'problem', stroke: pen('a') } });
    await room.alarm();
    await room.alarm();
    expect(writes).toBe(1);
    expect([...storage.map.keys()].filter((k) => k.startsWith('s:'))).toHaveLength(1);
    expect(s.closed?.code).toBe(4409); // the page connects again through the Worker, which refuses a receipt that is gone
  });
});
