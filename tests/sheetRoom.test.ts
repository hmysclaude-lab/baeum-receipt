import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseClientMsg,
  sheetProposalWellFormed,
  type LiveItemKey,
  type LiveRoomMeta,
  type LiveRoomState,
  type ServerMsg,
} from '../src/lib/live/protocol.ts';
import {
  SHEET_RETRIES,
  SHEET_RETRY_MS,
  SheetProposals,
  applySheetMessage,
  readRoomState,
  sheetStateFor,
  sheetVersionFor,
} from '../src/lib/live/sheetClient.ts';
import { roomViewForRole } from '../src/lib/live/reducer.ts';
import { sheetItemFromSnapshot, sheetItemHash } from '../src/lib/sheet/item.ts';
import { SHEET_MAX_H, type SheetItem, type SheetLayout, type SheetLine, type SheetNote, type SheetProposal } from '../src/lib/sheet/types.ts';
import { sanitizeSheetNote, sheetHeight, sheetRuns, sheetStartPages } from '../src/lib/sheet/v1.ts';
import { buildRoomMeta, type LiveReceiptRow } from '../worker/routes/live.ts';
import { handleTeacherReceiptsRoute, loadSheetItemForReceipt, pickStudentSafeSnapshot } from '../worker/routes/receipts.ts';
import type { WorkerEnv } from '../worker/env.ts';
import { FakeSocket, FakeStorage, callRoom, makeRoom, postRoom, sendTo, testEnv } from './helpers/fakeRoom.ts';
import { makeBackend } from './helpers/fakeBackend.ts';

/**
 * The sheet in the live room (contract §4.1–4.3, 4.7–4.9): a note is given a sheet once, by the room, only while it
 * never held ink; ink from a client that does not draw the note's sheet is refused; ATIMATH's page starts under
 * the printed item. Room on fake storage, Supabase mocked through `fetch`.
 */

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ───────────────────────────────────────────────────────────────────────────── fixtures ── */

const TEACHER = 'aaaaaaaa-1111-4222-8333-444444444444';
const CASE = 'cccccccc-1111-4222-8333-444444444444';
const later = () => new Date(Date.now() + 86_400_000).toISOString();
/** Every test reads its own receipts: the room's read is kept for 60 s per receipt. */
const newId = () => crypto.randomUUID();

const ANSWER = '정답은-1번-비밀';
const HINT = '실마리-비밀';
const EXPLAIN = '해설-비밀';

/** A stored R receipt snapshot with everything a teacher has, as a careless caller might send it. */
function reflectSnapshot(prompt = '두 변의 길이가 각각 $3$, $4$인 직각삼각형의 빗변의 길이는?') {
  return {
    stage: 'reflect',
    serialNo: 'R-000001-001',
    problemText: '직각삼각형 ABC의 넓이를 구하시오.',
    reconstructedItem: {
      title: '빗변 구하기',
      difficultyLabel: '기본',
      prompt,
      points: 3,
      box: { kind: 'conditions', items: ['$\\angle C=90^\\circ$', '$a=3$, $b=4$'] },
      figureText: '직각삼각형 ABC 그림',
      hint: HINT,
      explanation: EXPLAIN,
      solutionSteps: [ANSWER],
      analysis: ANSWER,
      answer: { choiceId: '3', canonical: ANSWER },
      choices: [
        { id: '1', text: '3', correct: false, note: ANSWER },
        { id: '2', text: '4' },
        { id: '3', text: '5', correct: true, note: ANSWER },
        { id: '4', text: '6' },
        { id: '5', text: '7' },
      ],
    },
  };
}

/** A figure that passes the gate (the same right triangle as tests/sheetLayout.test.ts). */
const TRIANGLE = {
  schemaVersion: 'ati-figure/1',
  kind: 'geometry',
  caption: '직각삼각형 ABC',
  axes: { xMin: 0, xMax: 10, yMin: 0, yMax: 10, xStep: 0, yStep: 0, xName: 'x', yName: 'y', equal: true, grid: false },
  points: [
    { name: 'A', rule: 'xy', refs: [], values: [0, 0], mark: 'none', label: 'A' },
    { name: 'B', rule: 'xy', refs: [], values: [4, 0], mark: 'none', label: 'B' },
    { name: 'C', rule: 'xy', refs: [], values: [0, 3], mark: 'none', label: 'C' },
  ],
  functions: [],
  items: [
    { type: 'polygon', refs: ['A', 'B', 'C'], values: [], text: '', style: 'solid' },
    { type: 'right-angle', refs: ['B', 'A', 'C'], values: [], text: '', style: 'solid' },
  ],
  checks: [{ type: 'angle', refs: ['B', 'A', 'C'], values: [90] }],
};

/** A core-problem receipt whose problem has nothing but a stem. */
function coreSnapshot(problemText = '삼각형 ABC의 넓이를 구하시오.') {
  return { stage: 'scan', serialNo: 'S-000001-001', problemText };
}

/** What a browser builds from the snapshot it was sent (the public GET passes the same whitelist). */
function clientItem(raw: unknown, slot: LiveItemKey): SheetItem {
  const item = sheetItemFromSnapshot(JSON.parse(JSON.stringify(pickStudentSafeSnapshot(raw))), slot);
  if (!item) throw new Error(`no ${slot} item`);
  return item;
}

/**
 * A layout that fits the item: one line per run, columns 5 with choices, a figure box with a figure, its own `h`. `stem` and `width` set the
 * stem line's height and width (other lines are 100 wide, within every run's width), so two clients can measure
 * the same item differently.
 */
function layoutFor(item: SheetItem, opts: { stem?: number; width?: number } = {}): SheetLayout {
  const cols: 5 | undefined = item.choices?.length ? 5 : undefined;
  const runs = sheetRuns(item, cols ?? 1).map((_, i): SheetLine[] => [[0, i === 0 ? (opts.width ?? 100) : 100, i === 0 && opts.stem ? opts.stem : 60]]);
  const rest = { runs, ...(item.figure ? { fig: { w: 576, h: 432 } } : {}), ...(cols ? { cols } : {}) };
  return { h: sheetHeight(item, rest), ...rest };
}

function proposal(item: SheetItem, layout: SheetLayout = layoutFor(item)): SheetProposal {
  return { v: 1, hash: sheetItemHash(item), layout };
}

const sheetMsg = (slot: LiveItemKey, p: SheetProposal) => ({ t: 'sheet', item: slot, v: p.v, hash: p.hash, layout: p.layout });

const pen = (id: string, y = 300) => ({ id, tool: 'pen', color: '#111111', width: 3, points: [{ x: 100, y }, { x: 140, y: y + 20 }] });
const addOp = (cid: string, slot: LiveItemKey, id: string, extra: Record<string, unknown> = {}, y = 300) => ({
  t: 'op',
  cid,
  op: { kind: 'add', item: slot, stroke: pen(id, y) },
  ...extra,
});

function receiptMeta(receiptId: string, over: Partial<LiveRoomMeta> = {}): LiveRoomMeta {
  return {
    receiptId,
    teacherId: TEACHER,
    expiresAt: later(),
    memoEnabled: true,
    revealAnswers: false,
    items: ['problem', 'reconstructed'],
    answerKey: null,
    ...over,
  };
}

function caseRow(id: string, snapshot: Record<string, unknown>): LiveReceiptRow {
  return {
    id,
    teacher_id: TEACHER,
    case_id: CASE,
    live_scope: 'case',
    expires_at: later(),
    memo_enabled: true,
    reveal_answers: false,
    answer_key: null,
    snapshot,
  };
}

interface Db {
  rows: Map<string, unknown>;
  /** Query strings of the room's reads of a receipt. */
  reads: string[];
  fail: null | number | 'throw';
  gate: Promise<void> | null;
}

/** Pretend Supabase: the room's read of a receipt row; every other request answers an empty list. */
function supabase(): Db {
  const db: Db = { rows: new Map(), reads: [], fail: null, gate: null };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname === '/rest/v1/receipts' && url.searchParams.get('select') === 'serial_no,snapshot') {
      db.reads.push(url.search);
      if (db.gate) await db.gate;
      if (db.fail === 'throw') throw new TypeError('network down');
      if (db.fail) return new Response('{"message":"down"}', { status: db.fail });
      const id = (url.searchParams.get('id') ?? '').replace(/^eq\./, '');
      const snapshot = db.rows.get(id);
      return Response.json(snapshot ? [{ serial_no: 'R-000001-001', snapshot }] : []);
    }
    return new Response('[]', { status: 200 });
  });
  return db;
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

const until = (check: () => boolean) =>
  vi.waitFor(() => {
    if (!check()) throw new Error('not yet');
  });

/** A room with the given receipts registered (as the Worker does at issuance or first open). */
async function openRoom(metas: LiveRoomMeta[], storage = new FakeStorage()) {
  const r = makeRoom(storage);
  for (const m of metas) await callRoom(r.room, '/register', m, { method: 'POST' });
  return r;
}

/** The state a student of `meta` would get in its next `hello` (through the HTTP fallback). */
async function helloOf(room: ReturnType<typeof makeRoom>['room'], meta: LiveRoomMeta, msgs: unknown[] = []) {
  const res = await postRoom(room, '/exchange', meta, { msgs });
  const { replies } = (await res.json()) as { replies: ServerMsg[] };
  const hello = replies[0];
  if (hello.t !== 'hello') throw new Error('no hello first');
  return { state: hello.state, replies: replies.slice(1) };
}

const sheetsOf = (ws: FakeSocket) => ws.of('sheet');

/* ───────────────────────────────────────────────────────────────────────────── protocol ── */

describe('protocol: sv on ops and the sheet proposal', () => {
  it('keeps a whole-number sv on an op and treats anything else as "draws no sheet"', () => {
    const op = { kind: 'add', item: 'problem', stroke: pen('a') };
    expect(parseClientMsg(JSON.stringify({ t: 'op', cid: 'c1', op, sv: 1 }))).toMatchObject({ t: 'op', sv: 1 });
    for (const sv of ['1', 1.5, 0, -1, 1000, null, true]) {
      const msg = parseClientMsg(JSON.stringify({ t: 'op', cid: 'c1', op, sv }));
      expect(msg && 'sv' in msg).toBe(false);
    }
    expect(parseClientMsg(JSON.stringify({ t: 'op', cid: 'c1', op }))).not.toHaveProperty('sv');
  });

  it('rebuilds a proposal from known keys and keeps a malformed one answerable, never acceptable', () => {
    const item = clientItem(reflectSnapshot(), 'reconstructed');
    const p = proposal(item);
    const parsed = parseClientMsg(JSON.stringify({ ...sheetMsg('reconstructed', p), layout: { ...p.layout, junk: 1 }, extra: 'x' }));
    expect(parsed).toEqual({ t: 'sheet', item: 'reconstructed', v: 1, hash: p.hash, layout: p.layout });
    expect(parseClientMsg(JSON.stringify({ ...sheetMsg('reconstructed', p), item: 'other' }))).toBeNull();
    const junk = parseClientMsg(JSON.stringify({ t: 'sheet', item: 'problem', v: '1', hash: 'XYZ', layout: { h: 99_999, runs: 'no' } }));
    expect(junk).toEqual({ t: 'sheet', item: 'problem', v: 0, hash: '', layout: { h: 0, runs: [] } });
    expect(sheetProposalWellFormed(junk as { hash: string; layout: SheetLayout })).toBe(false);
    expect(sheetProposalWellFormed(p)).toBe(true);
  });

  it('carries the sheet fields through the role view unchanged', () => {
    const note = { v: 1, hash: 'a'.repeat(16), item: { heading: 'h', stem: 's' }, layout: { h: 1, runs: [] } };
    const state: LiveRoomState = { items: {}, revealAnswers: false, sheets: { problem: note }, sheetOpen: ['reconstructed'] };
    expect(roomViewForRole(state, 'student')).toEqual(state);
    expect(roomViewForRole({ items: {}, revealAnswers: false }, 'student')).toEqual({ items: {}, revealAnswers: false });
  });
});

/* ──────────────────────────────────────────────────────────────────────────────── hello ── */

describe('room: what hello says about the paper', () => {
  it('lists the pads of a new receipt as open and has no sheets', async () => {
    supabase();
    const meta = receiptMeta(newId());
    const { room } = await openRoom([meta]);
    const { state } = await helloOf(room, meta);
    expect(state.sheetOpen).toEqual(['problem', 'reconstructed']);
    expect(state).not.toHaveProperty('sheets');
  });

  it('lists nothing as open when the pad is off', async () => {
    supabase();
    const meta = receiptMeta(newId(), { memoEnabled: false });
    const { room } = await openRoom([meta]);
    const res = await callRoom(room, '/workspace', meta);
    const { state } = (await res.json()) as { state: LiveRoomState };
    expect(state).not.toHaveProperty('sheetOpen');
  });

  it('answers a room whose notes hold ink exactly as before: no sheets, nothing open', async () => {
    supabase();
    const meta = receiptMeta(newId());
    const { room, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    await sendTo(room, s, addOp('c1', 'problem', 'p1'));
    await sendTo(room, s, addOp('c2', 'reconstructed', 'r1'));
    const { state } = await helloOf(room, meta);
    expect(Object.keys(state).sort()).toEqual(['items', 'revealAnswers']);
  });
});

/* ─────────────────────────────────────────────────────────────── the once-only decision ── */

describe('room: a note gets its sheet once, from the room', () => {
  it('stores a proposal on a new note under sh:<note>, raises pages, and tells every viewer in its slot name', async () => {
    const db = supabase();
    const snap = reflectSnapshot();
    const r1 = caseRow(newId(), snap);
    const r2 = caseRow(newId(), snap); // the same problem issued again: the same note
    for (const r of [r1, r2]) db.rows.set(r.id, snap);
    const m1 = buildRoomMeta(r1);
    const m2 = buildRoomMeta(r2);
    const note = m1.notes!.reconstructed!;
    expect(m2.notes!.reconstructed).toBe(note);
    const { room, storage, join } = await openRoom([m1, m2]);
    const student = join('student', 'S', r1.id);
    const teacher = join('teacher', 'T', r2.id);

    const item = clientItem(snap, 'reconstructed');
    const p = proposal(item);
    await sendTo(room, student, sheetMsg('reconstructed', p));

    const stored = storage.map.get(`sh:${note}`) as SheetNote;
    expect(stored).toEqual({ v: 1, hash: p.hash, item, layout: p.layout });
    const pages = sheetStartPages(p.layout.h);
    expect((storage.map.get(`i:${note}`) as { pages: number }).pages).toBe(pages);
    for (const ws of [student, teacher]) {
      const tail = ws.sent.slice(-2);
      expect(tail.map((m) => m.t)).toEqual(['item', 'sheet']); // pages first, then the paper
      expect(tail[0]).toMatchObject({ t: 'item', item: 'reconstructed', state: { pages } });
      expect(tail[1]).toEqual({ t: 'sheet', item: 'reconstructed', sheet: stored });
    }
    const { state } = await helloOf(room, m2);
    expect(state.sheets).toEqual({ reconstructed: stored });
    expect(state.sheetOpen).toEqual(['problem']);
    expect(db.reads).toEqual([`?id=eq.${r1.id}&select=serial_no,snapshot`]);
  });

  it('prints the room\'s own copy from the whitelisted snapshot: no answer, hint or explanation, whatever the client holds', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    // The client sends numbers only: an `item` it adds is not read.
    const p = proposal(clientItem(reflectSnapshot(), 'reconstructed'));
    await sendTo(room, s, { ...sheetMsg('reconstructed', p), item: 'reconstructed', printed: { stem: ANSWER } });
    const json = JSON.stringify(storage.map.get('sh:reconstructed'));
    expect(json).toContain('빗변의 길이는');
    for (const secret of [ANSWER, HINT, EXPLAIN, 'correct', 'solutionSteps', 'analysis']) expect(json).not.toContain(secret);
    expect(JSON.stringify(s.sent)).not.toContain(HINT);
  });

  it('prints a gated figure in its stored box, and the browser\'s hash of it matches the room\'s', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    const base = reflectSnapshot();
    const snap = { ...base, reconstructedItem: { ...base.reconstructedItem, figure: TRIANGLE, figureText: undefined } };
    db.rows.set(meta.receiptId, snap);
    const { room, storage, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    const item = clientItem(snap, 'reconstructed');
    expect(item.figure).toBeTruthy();
    const p = proposal(item);
    expect(p.layout.fig).toEqual({ w: 576, h: 432 });
    await sendTo(room, s, sheetMsg('reconstructed', p));
    const stored = storage.map.get('sh:reconstructed') as SheetNote;
    expect(stored?.layout.fig).toEqual({ w: 576, h: 432 });
    expect(stored.item.figure).toEqual(item.figure);
    expect(stored.hash).toBe(sheetItemHash(item));
    // A box for an item without a figure does not fit it.
    const plain = clientItem(reflectSnapshot(), 'problem');
    const runs = layoutFor(plain).runs;
    const withBox = { runs, fig: { w: 100, h: 100 } };
    await sendTo(room, s, sheetMsg('problem', proposal(plain, { h: sheetHeight(plain, withBox), ...withBox })));
    expect(s.last('sheet')).toMatchObject({ item: 'problem', sheet: null, reason: 'mismatch' });
  });

  it('answers a second proposal with the first sheet and stores nothing new', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const a = join('student', 'A', meta.receiptId);
    const b = join('teacher', 'B', meta.receiptId);
    const item = clientItem(reflectSnapshot(), 'reconstructed');
    await sendTo(room, a, sheetMsg('reconstructed', proposal(item, layoutFor(item, { width: 120 }))));
    const first = storage.map.get('sh:reconstructed');
    const puts = storage.puts;
    await sendTo(room, b, sheetMsg('reconstructed', proposal(item, layoutFor(item, { width: 300, stem: 90 }))));
    expect(b.last('sheet')).toEqual({ t: 'sheet', item: 'reconstructed', sheet: first });
    expect(storage.map.get('sh:reconstructed')).toEqual(first);
    expect(storage.puts).toBe(puts);
    expect(db.reads).toHaveLength(1);
  });

  it('decides once when two proposals wait for the read at the same time', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const a = join('student', 'A', meta.receiptId);
    const b = join('teacher', 'B', meta.receiptId);
    const item = clientItem(reflectSnapshot(), 'reconstructed');
    const gate = deferred();
    db.gate = gate.promise;
    const pa = sendTo(room, a, sheetMsg('reconstructed', proposal(item, layoutFor(item, { width: 120 }))));
    const pb = sendTo(room, b, sheetMsg('reconstructed', proposal(item, layoutFor(item, { width: 400, stem: 80 }))));
    await until(() => db.reads.length === 2);
    gate.release();
    await Promise.all([pa, pb]);
    const stored = storage.map.get('sh:reconstructed') as SheetNote;
    expect([...storage.map.keys()].filter((k) => k.startsWith('sh:'))).toEqual(['sh:reconstructed']);
    for (const ws of [a, b]) {
      const got = sheetsOf(ws).filter((m) => m.sheet);
      expect(got.length).toBeGreaterThanOrEqual(1);
      for (const m of got) expect(m.sheet).toEqual(stored);
      expect(sheetsOf(ws).some((m) => !m.sheet)).toBe(false);
    }
  });

  it('answers closed for a note that holds a stroke, without reading the receipt', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    await sendTo(room, s, addOp('c1', 'reconstructed', 'r1'));
    await sendTo(room, s, sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed'))));
    expect(s.last('sheet')).toEqual({ t: 'sheet', item: 'reconstructed', sheet: null, reason: 'closed' });
    expect(storage.map.has('sh:reconstructed')).toBe(false);
    expect(db.reads).toHaveLength(0);
  });

  it('answers closed for a note whose only stroke was erased: its replay would draw it over the item', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    await sendTo(room, s, addOp('c1', 'reconstructed', 'r1'));
    await sendTo(room, s, { t: 'op', cid: 'c2', op: { kind: 'erase', item: 'reconstructed', ids: ['r1'] } });
    const { state } = await helloOf(room, meta);
    expect(state.items.reconstructed?.strokes).toEqual([]);
    expect(state.sheetOpen).toEqual(['problem']);
    await sendTo(room, s, sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed'))));
    expect(s.last('sheet')).toMatchObject({ sheet: null, reason: 'closed' });
    expect(storage.map.has('sh:reconstructed')).toBe(false);
  });

  it('answers closed for a note that only ever took a page', async () => {
    const db = supabase();
    const meta = receiptMeta(newId(), { items: ['problem'] });
    db.rows.set(meta.receiptId, coreSnapshot());
    const { room, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    await sendTo(room, s, { t: 'op', cid: 'c1', op: { kind: 'page', item: 'problem', pages: 2 } });
    await sendTo(room, s, sheetMsg('problem', proposal(clientItem(coreSnapshot(), 'problem'))));
    expect(s.last('sheet')).toMatchObject({ sheet: null, reason: 'closed' });
  });

  it('answers mismatch for a wrong hash, and the note stays open', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    const item = clientItem(reflectSnapshot(), 'reconstructed');
    // The client measured an item the receipt does not hold (say, edited locally): its hash differs.
    const other = { ...item, stem: `${item.stem} (고침)` };
    await sendTo(room, s, sheetMsg('reconstructed', { ...proposal(item), hash: sheetItemHash(other) }));
    expect(s.last('sheet')).toEqual({ t: 'sheet', item: 'reconstructed', sheet: null, reason: 'mismatch' });
    expect(storage.map.has('sh:reconstructed')).toBe(false);
    expect((await helloOf(room, meta)).state.sheetOpen).toEqual(['problem', 'reconstructed']);
  });

  it('answers mismatch for a wrong h', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    const item = clientItem(reflectSnapshot(), 'reconstructed');
    const layout = layoutFor(item);
    await sendTo(room, s, sheetMsg('reconstructed', proposal(item, { ...layout, h: layout.h + 1 })));
    expect(s.last('sheet')).toMatchObject({ sheet: null, reason: 'mismatch' });
    expect(storage.map.has('sh:reconstructed')).toBe(false);
  });

  it('answers mismatch for a layout made for another item, and for a line start beyond the run', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    const item = clientItem(reflectSnapshot(), 'reconstructed');
    const withoutChoices: SheetItem = { ...item, choices: undefined };
    // Laid out for the item without its choices: too few runs, no columns.
    await sendTo(room, s, sheetMsg('reconstructed', { ...proposal(item), layout: layoutFor(withoutChoices) }));
    expect(s.last('sheet')).toMatchObject({ reason: 'mismatch' });
    const layout = layoutFor(item);
    const runs = layout.runs.map((run, i): SheetLine[] => (i === 0 ? [run[0], [999, 10, 60]] : run));
    const rest = { runs, cols: layout.cols };
    await sendTo(room, s, sheetMsg('reconstructed', proposal(item, { h: sheetHeight(item, rest), ...rest })));
    expect(s.last('sheet')).toMatchObject({ reason: 'mismatch' });
    expect(storage.map.has('sh:reconstructed')).toBe(false);
  });

  it('answers mismatch, without a read, for numbers no item can have (taller than SHEET_MAX_H, junk)', async () => {
    const db = supabase();
    const meta = receiptMeta(newId(), { items: ['problem'] });
    db.rows.set(meta.receiptId, coreSnapshot());
    const { room, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    const item = clientItem(coreSnapshot(), 'problem');
    const tall = { h: SHEET_MAX_H + 59, runs: [[[0, 100, 600]] as SheetLine[]] };
    await sendTo(room, s, sheetMsg('problem', proposal(item, tall)));
    expect(s.last('sheet')).toMatchObject({ reason: 'mismatch' });
    await sendTo(room, s, { t: 'sheet', item: 'problem', v: 1, hash: 'nothex', layout: null });
    expect(s.last('sheet')).toMatchObject({ reason: 'mismatch' });
    expect(db.reads).toHaveLength(0);
  });

  it('answers version for a layout version this room cannot check, without a read', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    const p = proposal(clientItem(reflectSnapshot(), 'reconstructed'));
    await sendTo(room, s, sheetMsg('reconstructed', { ...p, v: 2 }));
    expect(s.last('sheet')).toEqual({ t: 'sheet', item: 'reconstructed', sheet: null, reason: 'version' });
    expect(db.reads).toHaveLength(0);
  });

  it('answers unavailable when the receipt cannot be read, keeps nothing, and takes the next proposal', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    const p = proposal(clientItem(reflectSnapshot(), 'reconstructed'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    db.fail = 503;
    await sendTo(room, s, sheetMsg('reconstructed', p));
    expect(s.last('sheet')).toEqual({ t: 'sheet', item: 'reconstructed', sheet: null, reason: 'unavailable' });
    db.fail = 'throw';
    await sendTo(room, s, sheetMsg('reconstructed', p));
    expect(s.last('sheet')).toMatchObject({ reason: 'unavailable' });
    expect(storage.map.has('sh:reconstructed')).toBe(false);
    db.fail = null; // the retry 2 s later: a failed read was not kept
    await sendTo(room, s, sheetMsg('reconstructed', p));
    expect(s.last('sheet')?.sheet).toMatchObject({ hash: p.hash });
    expect(db.reads).toHaveLength(3);
  });

  it('answers mismatch when the receipt row is gone: there is nothing to print', async () => {
    supabase();
    const meta = receiptMeta(newId());
    const { room, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    await sendTo(room, s, sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed'))));
    expect(s.last('sheet')).toMatchObject({ sheet: null, reason: 'mismatch' });
  });

  it('lets ink that lands while the receipt is being read win: closed, and the stroke stays', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const proposer = join('teacher', 'T', meta.receiptId);
    const writer = join('student', 'S', meta.receiptId);
    const gate = deferred();
    db.gate = gate.promise;
    const pending = sendTo(room, proposer, sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed'))));
    await until(() => db.reads.length === 1);
    await sendTo(room, writer, addOp('c1', 'reconstructed', 'r1'));
    gate.release();
    await pending;
    expect(proposer.last('sheet')).toEqual({ t: 'sheet', item: 'reconstructed', sheet: null, reason: 'closed' });
    expect(storage.map.has('sh:reconstructed')).toBe(false);
    const { state } = await helloOf(room, meta);
    expect(state.items.reconstructed?.strokes.map((x) => x.id)).toEqual(['r1']);
    expect(state.sheets).toBeUndefined();
  });

  it('stores nothing when the receipt is revoked while it is being read', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, storage, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    const gate = deferred();
    db.gate = gate.promise;
    const pending = sendTo(room, s, sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed'))));
    await until(() => db.reads.length === 1);
    await callRoom(room, '/purge', meta, { method: 'POST' });
    gate.release();
    await pending;
    expect(s.last('sheet')).toMatchObject({ sheet: null, reason: 'closed' });
    expect(storage.map.size).toBe(0);
  });

  it('answers closed for a slot that is not a pad of the receipt, even when its note has a sheet', async () => {
    const db = supabase();
    const core = coreSnapshot();
    const s1 = caseRow(newId(), core);
    const r1 = caseRow(newId(), { stage: 'reflect', reconstructedItem: reflectSnapshot().reconstructedItem });
    db.rows.set(s1.id, core);
    expect(buildRoomMeta(r1).items).toEqual(['reconstructed']);
    const { room, storage, join } = await openRoom([buildRoomMeta(s1), buildRoomMeta(r1)]);
    const sStudent = join('student', 'S', s1.id);
    await sendTo(room, sStudent, sheetMsg('problem', proposal(clientItem(core, 'problem'))));
    expect(storage.map.has('sh:problem')).toBe(true);
    // The R receipt shows no core-problem pad: asking for 'problem' tells it nothing about that note.
    const rStudent = join('student', 'R', r1.id);
    await sendTo(room, rStudent, sheetMsg('problem', proposal(clientItem(core, 'problem'))));
    expect(rStudent.last('sheet')).toEqual({ t: 'sheet', item: 'problem', sheet: null, reason: 'closed' });
    // A receipt with the pad turned off proposes nothing either.
    const off = receiptMeta(newId(), { memoEnabled: false });
    await callRoom(room, '/register', off, { method: 'POST' });
    const offStudent = join('student', 'O', off.receiptId);
    await sendTo(room, offStudent, sheetMsg('problem', proposal(clientItem(core, 'problem'))));
    expect(offStudent.last('sheet')).toMatchObject({ sheet: null, reason: 'closed' });
  });

  it('keeps each read of a receipt for 60 s, so repeated proposals cost no request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-11T09:00:00Z'));
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    // A refused proposal, then the other slot, within the minute: one read.
    const recon = clientItem(reflectSnapshot(), 'reconstructed');
    await sendTo(room, s, sheetMsg('reconstructed', { ...proposal(recon), layout: { ...layoutFor(recon), h: layoutFor(recon).h + 1 } }));
    await sendTo(room, s, sheetMsg('problem', proposal(clientItem(reflectSnapshot(), 'problem'))));
    expect(db.reads).toHaveLength(1);
    vi.setSystemTime(new Date('2026-12-11T09:01:01Z'));
    await sendTo(room, s, sheetMsg('reconstructed', proposal(recon)));
    expect(db.reads).toHaveLength(2);
    expect(s.last('sheet')?.sheet).toMatchObject({ hash: sheetItemHash(recon) });
  });

  it('answers a proposal sent too fast with unavailable, so its sender asks again instead of waiting', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); // the bucket cannot refill while the clock stands still
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, join } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    for (let i = 0; i < 600; i += 1) await sendTo(room, s, { t: 'ping' });
    expect(s.last('pong')).toBeDefined();
    await sendTo(room, s, sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed'))));
    expect(s.last('sheet')).toEqual({ t: 'sheet', item: 'reconstructed', sheet: null, reason: 'unavailable' });
    expect(db.reads).toHaveLength(0);
  });
});

/* ───────────────────────────────────────────────────────────────────── the room's read ── */

describe('loadSheetItemForReceipt', () => {
  it('reads the row through the whitelist and builds the slot\'s item; null for a slot without one', async () => {
    const db = supabase();
    const id = newId();
    db.rows.set(id, { stage: 'reflect', reconstructedItem: reflectSnapshot().reconstructedItem });
    const item = await loadSheetItemForReceipt(testEnv, id, 'reconstructed');
    expect(item).toEqual(clientItem(reflectSnapshot(), 'reconstructed'));
    expect(JSON.stringify(item)).not.toMatch(new RegExp([ANSWER, HINT, EXPLAIN].join('|')));
    expect(await loadSheetItemForReceipt(testEnv, id, 'problem')).toBeNull();
    expect(db.reads).toEqual([`?id=eq.${id}&select=serial_no,snapshot`]);
  });

  it('throws when the row cannot be read, and when no database is configured', async () => {
    const db = supabase();
    db.fail = 500;
    await expect(loadSheetItemForReceipt(testEnv, newId(), 'problem')).rejects.toThrow();
    await expect(loadSheetItemForReceipt({} as WorkerEnv, newId(), 'problem')).rejects.toThrow();
  });
});

/* ──────────────────────────────────────────────────────────────────── the HTTP fallback ── */

describe('room: the student HTTP fallback gets the same answers', () => {
  it('stores a proposal sent over HTTP: hello first with the sheet, then the item and the sheet; sockets are told', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, join } = await openRoom([meta]);
    const teacher = join('teacher', 'T', meta.receiptId);
    const p = proposal(clientItem(reflectSnapshot(), 'reconstructed'));
    const { state, replies } = await helloOf(room, meta, [sheetMsg('reconstructed', p)]);
    expect(state.sheets?.reconstructed).toMatchObject({ v: 1, hash: p.hash });
    expect(state.sheetOpen).toEqual(['problem']);
    expect(replies.map((m) => m.t)).toEqual(['item', 'sheet']);
    expect(replies[1]).toEqual({ t: 'sheet', item: 'reconstructed', sheet: state.sheets?.reconstructed });
    expect(teacher.last('sheet')?.sheet).toEqual(state.sheets?.reconstructed);
  });

  it('refuses over HTTP as over the socket: version, mismatch, closed', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room } = await openRoom([meta]);
    const p = proposal(clientItem(reflectSnapshot(), 'reconstructed'));
    const reasons = async (msgs: unknown[]) => (await helloOf(room, meta, msgs)).replies.filter((m) => m.t === 'sheet').map((m) => (m as { reason?: string }).reason);
    expect(await reasons([sheetMsg('reconstructed', { ...p, v: 7 })])).toEqual(['version']);
    expect(await reasons([sheetMsg('reconstructed', { ...p, layout: { ...p.layout, h: p.layout.h - 1 } })])).toEqual(['mismatch']);
    // The first ink over HTTP closes the note; the HTTP client hears it too.
    expect(await reasons([addOp('h1', 'reconstructed', 'r1')])).toEqual(['closed']);
    expect(await reasons([sheetMsg('reconstructed', p)])).toEqual(['closed']);
  });

  it('refuses ink without sv on a sheet note over HTTP: reject with reload, then the error', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room } = await openRoom([meta]);
    await helloOf(room, meta, [sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed')))]);
    const { replies, state } = await helloOf(room, meta, [addOp('h1', 'reconstructed', 'old')]);
    expect(replies).toEqual([
      { t: 'reject', cid: 'h1', reason: 'reload', item: 'reconstructed', state: state.items.reconstructed },
      { t: 'error', reason: 'reload' },
    ]);
    expect(state.items.reconstructed?.strokes).toEqual([]);
  });
});

/* ───────────────────────────────────────────────────────────── old tabs and the sv rule ── */

describe('room: ink on a sheet note must say it draws that sheet (sv)', () => {
  async function sheetRoom() {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const r = await openRoom([meta]);
    const proposer = r.join('teacher', 'T', meta.receiptId);
    await sendTo(r.room, proposer, sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed'))));
    return { ...r, meta, proposer };
  }

  it('refuses an op without sv (a tab with old code): reject with the state, then an error asking for a reload', async () => {
    const { room, storage, join, proposer, meta } = await sheetRoom();
    const old = join('student', 'OLD', meta.receiptId);
    const before = proposer.sent.length;
    await sendTo(room, old, addOp('c1', 'reconstructed', 'oops'));
    expect(old.sent.slice(-2)).toEqual([
      { t: 'reject', cid: 'c1', reason: 'reload', item: 'reconstructed', state: expect.objectContaining({ strokes: [] }) },
      { t: 'error', reason: 'reload' },
    ]);
    expect([...storage.map.keys()].some((k) => k.startsWith('s:reconstructed:'))).toBe(false);
    expect(proposer.sent.length).toBe(before); // nobody else saw anything
  });

  it('applies an op with sv 1 and refuses sv 2', async () => {
    const { room, join, meta } = await sheetRoom();
    const s = join('student', 'S', meta.receiptId);
    await sendTo(room, s, addOp('c1', 'reconstructed', 'ok', { sv: 1 }));
    expect(s.last('op')).toMatchObject({ cid: 'c1', op: { stroke: { id: 'ok' } } });
    await sendTo(room, s, addOp('c2', 'reconstructed', 'v2', { sv: 2 }));
    expect(s.last('reject')).toMatchObject({ cid: 'c2', reason: 'reload' });
    const { state } = await helloOf(room, meta);
    expect(state.items.reconstructed?.strokes.map((x) => x.id)).toEqual(['ok']);
  });

  it('applies the sv rule to a page op too', async () => {
    const { room, join, meta } = await sheetRoom();
    const s = join('student', 'S', meta.receiptId);
    const pages = (await helloOf(room, meta)).state.items.reconstructed!.pages;
    await sendTo(room, s, { t: 'op', cid: 'p1', op: { kind: 'page', item: 'reconstructed', pages: pages + 1 } });
    expect(s.last('reject')).toMatchObject({ cid: 'p1', reason: 'reload' });
    await sendTo(room, s, { t: 'op', cid: 'p2', op: { kind: 'page', item: 'reconstructed', pages: pages + 1 }, sv: 1 });
    expect((await helloOf(room, meta)).state.items.reconstructed!.pages).toBe(pages + 1);
  });

  it('applies the first op of an open note without a sheet and tells every viewer, once, that it stays blank', async () => {
    supabase();
    const meta = receiptMeta(newId());
    const { room, join } = await openRoom([meta]);
    const writer = join('student', 'S', meta.receiptId);
    const viewer = join('teacher', 'T', meta.receiptId);
    await sendTo(room, writer, addOp('c1', 'problem', 'p1'));
    const closed = { t: 'sheet', item: 'problem', sheet: null, reason: 'closed' };
    for (const ws of [writer, viewer]) {
      expect(ws.last('op')).toMatchObject({ op: { stroke: { id: 'p1' } } });
      expect(sheetsOf(ws)).toEqual([closed]);
    }
    await sendTo(room, writer, addOp('c2', 'problem', 'p2'));
    expect(sheetsOf(viewer)).toHaveLength(1);
    expect((await helloOf(room, meta)).state.sheetOpen).toEqual(['reconstructed']);
  });

  it('runs today\'s path for a note that already held ink: no sv needed, no sheet message', async () => {
    supabase();
    const meta = receiptMeta(newId());
    const { room, join, storage } = await openRoom([meta]);
    const s = join('student', 'S', meta.receiptId);
    await sendTo(room, s, addOp('c1', 'problem', 'p1'));
    const t = join('teacher', 'T', meta.receiptId);
    await sendTo(room, s, addOp('c2', 'problem', 'p2'));
    await sendTo(room, t, addOp('c3', 'problem', 't1'));
    expect(sheetsOf(t)).toEqual([]);
    expect(t.of('op').map((m) => m.op.kind === 'add' && m.op.stroke.id)).toEqual(['p2', 't1']);
    expect([...storage.map.keys()].some((k) => k.startsWith('sh:'))).toBe(false);
  });
});

/* ──────────────────────────────────────────────────────────────── storage and retention ── */

describe('room: the record is kept with the note and deleted with it', () => {
  it('survives eviction: a new instance shows the sheet and answers a proposal with it, without a read', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const first = await openRoom([meta]);
    const s = first.join('student', 'S', meta.receiptId);
    await sendTo(first.room, s, sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed'))));
    const stored = first.storage.map.get('sh:reconstructed');

    const second = makeRoom(first.storage);
    const { state } = await helloOf(second.room, meta);
    expect(state.sheets?.reconstructed).toEqual(stored);
    const t = second.join('teacher', 'T', meta.receiptId);
    const reads = db.reads.length;
    await sendTo(second.room, t, sheetMsg('reconstructed', proposal(clientItem(reflectSnapshot(), 'reconstructed'), layoutFor(clientItem(reflectSnapshot(), 'reconstructed'), { width: 50 }))));
    expect(t.last('sheet')?.sheet).toEqual(stored);
    expect(db.reads).toHaveLength(reads);
    // Still decided: ink without sv is refused after the eviction too.
    await sendTo(second.room, t, addOp('c1', 'reconstructed', 'x'));
    expect(t.last('reject')?.reason).toBe('reload');
  });

  it('deletes the sheet with its note when the last receipt showing it goes, and keeps the others', async () => {
    const db = supabase();
    const core = coreSnapshot();
    const recon = { stage: 'reflect', reconstructedItem: reflectSnapshot().reconstructedItem }; // no core problem
    const s1 = caseRow(newId(), core);
    const s2 = caseRow(newId(), { ...core, stage: 'express' }); // E shares the core-problem note with S
    const r1 = caseRow(newId(), recon);
    for (const r of [s1, s2, r1]) db.rows.set(r.id, r.snapshot);
    const [mS, mE, mR] = [s1, s2, r1].map(buildRoomMeta);
    const variant = mR.notes!.reconstructed!;
    const { room, storage, join } = await openRoom([mS, mE, mR]);
    await sendTo(room, join('student', 'S', s1.id), sheetMsg('problem', proposal(clientItem(core, 'problem'))));
    await sendTo(room, join('student', 'R', r1.id), sheetMsg('reconstructed', proposal(clientItem(recon, 'reconstructed'))));
    const sheetKeys = () => [...storage.map.keys()].filter((k) => k.startsWith('sh:')).sort();
    expect(sheetKeys()).toEqual(['sh:problem', `sh:${variant}`].sort());
    // S goes: E still shows the core-problem note, so its sheet stays.
    await callRoom(room, '/purge', mS, { method: 'POST' });
    expect(sheetKeys()).toEqual(['sh:problem', `sh:${variant}`].sort());
    // E goes too: nobody shows the note any more (the case has no other active receipt), and its sheet goes with it.
    await callRoom(room, '/purge', mE, { method: 'POST' });
    expect(sheetKeys()).toEqual([`sh:${variant}`]);
    expect([...storage.map.keys()].some((k) => /^(i|ln|x|xe):problem$/.test(k) || k.startsWith('s:problem:'))).toBe(false);
    // The last receipt goes: the room deletes everything.
    await callRoom(room, '/purge', mR, { method: 'POST' });
    expect(storage.map.size).toBe(0);
  });
});

/* ──────────────────────────────────────────────────────────────────── ATIMATH exchange ── */

describe('room: the ATIMATH exchange starts under the printed item', () => {
  type InkReply = { rev: number; pending: number; strokes?: Array<{ id: string; points: Array<{ x: number; y: number }> }> };
  const ex = (id: string, pts: Array<[number, number]>) => ({ id, tool: 'pen', color: '#111111', width: 3, points: pts.map(([x, y]) => ({ x, y })), author: 'student' });
  const ink = async (room: ReturnType<typeof makeRoom>['room'], meta: LiveRoomMeta, body: Record<string, unknown>) => {
    const res = await postRoom(room, '/ext/ink', meta, { note: 'problem', link: 'L1', ...body });
    return (await res.json()) as InkReply;
  };

  /** A core-problem receipt whose sheet is exactly 700 high: 113 of heading, one stem line of 509, 20, 58. */
  async function roomWithSheet(h: 700 | 0) {
    const db = supabase();
    const meta = receiptMeta(newId(), { items: ['problem'] });
    db.rows.set(meta.receiptId, coreSnapshot());
    const r = await openRoom([meta]);
    const student = r.join('student', 'S', meta.receiptId);
    if (h) {
      const item = clientItem(coreSnapshot(), 'problem');
      const layout = layoutFor(item, { stem: 509 });
      expect(layout.h).toBe(700);
      await sendTo(r.room, student, sheetMsg('problem', proposal(item, layout)));
      expect(r.storage.map.has('sh:problem')).toBe(true);
    }
    return { ...r, meta, student, sv: h ? { sv: 1 } : {} };
  }

  it('stores ATIMATH ink 700 lower and sends ours back 700 higher, leaving marks on the item here', async () => {
    const { room, meta, student, sv } = await roomWithSheet(700);
    await sendTo(room, student, addOp('c1', 'problem', 'onItem', sv, 300)); // on the printed item
    await sendTo(room, student, addOp('c2', 'problem', 'below', sv, 900)); // in the working room
    await ink(room, meta, { mode: 'save', seq: 1, strokes: [ex('am1', [[100, 30], [120, 30.3]])] });
    const { state } = await helloOf(room, meta);
    const am1 = state.items.problem!.strokes.find((x) => x.id === 'am1')!;
    expect(am1.points.map((p) => p.y)).toEqual([730, 730.3]);
    expect(student.last('op')).toMatchObject({ from: 'atimath', op: { stroke: { id: 'am1' } } });

    const opened = await ink(room, meta, { mode: 'open', seq: 2, strokes: [ex('am1', [[100, 30], [120, 30.3]])] });
    const ys = Object.fromEntries((opened.strokes ?? []).map((x) => [x.id, x.points.map((p) => p.y)]));
    expect(ys).toEqual({ below: [200, 220], am1: [30, 30.3] });
  });

  it('keeps the three-way merge exact under the shift: an unchanged push changes nothing, a removal erases here', async () => {
    const { room, meta, student } = await roomWithSheet(700);
    const am1 = ex('am1', [[100, 30], [120, 50]]);
    const am2 = ex('am2', [[300, 60], [320, 80]]);
    await ink(room, meta, { mode: 'save', seq: 1, strokes: [am1, am2] });
    const ops = student.of('op').length;
    await ink(room, meta, { mode: 'save', seq: 2, strokes: [am1, am2] });
    expect(student.of('op')).toHaveLength(ops);
    await ink(room, meta, { mode: 'save', seq: 3, strokes: [am2] });
    expect(student.last('op')?.op).toMatchObject({ kind: 'erase', ids: ['am1'] });
    const moved = ex('am2', [[300, 160], [320, 180]]);
    await ink(room, meta, { mode: 'save', seq: 4, strokes: [moved] });
    const { state } = await helloOf(room, meta);
    expect(state.items.problem!.strokes.map((x) => [x.id, x.points[0].y])).toEqual([['am2', 860]]);
  });

  it('exchanges as before on a note without a sheet', async () => {
    const { room, meta, student } = await roomWithSheet(0);
    await sendTo(room, student, addOp('c1', 'problem', 'mine', {}, 300));
    await ink(room, meta, { mode: 'save', seq: 1, strokes: [ex('am1', [[100, 30], [120, 40]])] });
    const { state } = await helloOf(room, meta);
    expect(state.items.problem!.strokes.find((x) => x.id === 'am1')!.points[0].y).toBe(30);
    const opened = await ink(room, meta, { mode: 'open', seq: 2, strokes: [ex('am1', [[100, 30], [120, 40]])] });
    expect(Object.fromEntries((opened.strokes ?? []).map((x) => [x.id, x.points[0].y]))).toEqual({ mine: 300, am1: 30 });
  });

  it('closes an open note when ATIMATH ink reaches it first, and tells its viewers', async () => {
    const db = supabase();
    const meta = receiptMeta(newId(), { items: ['problem'] });
    db.rows.set(meta.receiptId, coreSnapshot());
    const { room, join } = await openRoom([meta]);
    const viewer = join('teacher', 'T', meta.receiptId);
    await ink(room, meta, { mode: 'open', seq: 0, strokes: [] });
    expect(sheetsOf(viewer)).toEqual([]); // nothing arrived: still open
    await ink(room, meta, { mode: 'save', seq: 1, strokes: [ex('am1', [[100, 30], [120, 40]])] });
    expect(sheetsOf(viewer)).toEqual([{ t: 'sheet', item: 'problem', sheet: null, reason: 'closed' }]);
    await sendTo(room, viewer, sheetMsg('problem', proposal(clientItem(coreSnapshot(), 'problem'))));
    expect(viewer.last('sheet')).toMatchObject({ reason: 'closed' });
  });
});

/* ──────────────────────────────────────────────────────────────── the workspace answer ── */

describe('teacher workspace: what each pad prints', () => {
  it('names the item of every pad slot from the whitelisted snapshot, and the room state carries the paper', async () => {
    const be = makeBackend();
    const id = newId();
    be.sessionUser = { id: TEACHER, email: 'teacher@example.kr', email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: { role: 'teacher' } };
    be.tables.receipts.push({
      id,
      teacher_id: TEACHER,
      case_id: null,
      live_scope: 'receipt',
      expires_at: later(),
      share_enabled: true,
      memo_enabled: true,
      reveal_answers: false,
      answer_key: null,
      snapshot: reflectSnapshot(),
    });
    const req = new Request(`https://w.example/api/receipts/${id}/live/workspace`, { headers: { Authorization: 'Bearer token' } });
    const res = await handleTeacherReceiptsRoute(req, be.env, `/${id}/live/workspace`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sheetItems: Record<string, SheetItem>; state: LiveRoomState; items: string[] };
    expect(Object.keys(body.sheetItems)).toEqual(['problem', 'reconstructed']);
    expect(body.sheetItems.reconstructed).toEqual(clientItem(reflectSnapshot(), 'reconstructed'));
    expect(sheetItemHash(body.sheetItems.problem)).toBe(sheetItemHash(clientItem(reflectSnapshot(), 'problem')));
    expect(JSON.stringify(body.sheetItems)).not.toMatch(new RegExp([ANSWER, HINT, EXPLAIN].join('|')));
    expect(body.state.sheetOpen).toEqual(['problem', 'reconstructed']);

    // A receipt with only a core problem names only that pad.
    const only = newId();
    be.tables.receipts.push({ ...be.tables.receipts[0], id: only, snapshot: coreSnapshot() });
    const res2 = await handleTeacherReceiptsRoute(
      new Request(`https://w.example/api/receipts/${only}/live/workspace`, { headers: { Authorization: 'Bearer token' } }),
      be.env,
      `/${only}/live/workspace`,
    );
    expect(Object.keys(((await res2.json()) as { sheetItems: object }).sheetItems)).toEqual(['problem']);
  });
});

/* ──────────────────────────────────────────────────────── the client (sheetClient.ts) ── */

describe('client: what the room said about the paper', () => {
  const v1 = (item: SheetItem): SheetNote => ({ ...proposal(item), item });

  it('sanitizes received sheets, keeps a newer version for the refresh line, and keeps identity across hellos', () => {
    const item = clientItem(reflectSnapshot(), 'reconstructed');
    const good = v1(item);
    const raw = {
      items: {},
      revealAnswers: false,
      sheets: { reconstructed: { ...good, extra: 'x' }, problem: { v: 2, hash: 'b'.repeat(16), item: {}, layout: {} }, bogus: good },
      sheetOpen: ['problem', 'reconstructed', 'nope', 'problem'],
    } as unknown as LiveRoomState;
    const first = readRoomState(raw);
    expect(first.sheets?.reconstructed).toEqual(sanitizeSheetNote(good));
    expect(first.sheets?.problem?.v).toBe(2);
    expect(Object.keys(first.sheets ?? {})).toEqual(['reconstructed', 'problem']);
    expect(first).not.toHaveProperty('sheetOpen'); // both slots have sheets
    const again = readRoomState(JSON.parse(JSON.stringify(raw)), first);
    expect(again.sheets?.reconstructed).toBe(first.sheets?.reconstructed);
    // A note the room sent that this build cannot read is shown as "refresh", never as blank paper.
    const broken = readRoomState({ items: {}, revealAnswers: false, sheets: { problem: { v: 1, hash: 'c'.repeat(16), item: {}, layout: {} } } } as unknown as LiveRoomState);
    expect(broken.sheets?.problem?.v).toBe(0);
    expect(sheetVersionFor(broken, 'problem')).toBeUndefined();
    expect(readRoomState({ items: {}, revealAnswers: false })).toEqual({ items: {}, revealAnswers: false });
  });

  it('applies sheet messages: a sheet ends "open", closed ends it, a refusal of one proposal changes nothing', () => {
    const item = clientItem(reflectSnapshot(), 'reconstructed');
    const base: LiveRoomState = { items: {}, revealAnswers: false, sheetOpen: ['problem', 'reconstructed'] };
    const withSheet = applySheetMessage(base, { item: 'reconstructed', sheet: v1(item) });
    expect(withSheet.sheets?.reconstructed?.hash).toBe(sheetItemHash(item));
    expect(withSheet.sheetOpen).toEqual(['problem']);
    expect(applySheetMessage(base, { item: 'problem', sheet: null, reason: 'mismatch' })).toBe(base);
    expect(applySheetMessage(base, { item: 'problem', sheet: null, reason: 'closed' }).sheetOpen).toEqual(['reconstructed']);
    expect(applySheetMessage(withSheet, { item: 'problem', sheet: null, reason: 'closed' })).not.toHaveProperty('sheetOpen');
  });

  it('says unknown, sheet, open or blank, and which sv an op carries', () => {
    const item = clientItem(reflectSnapshot(), 'reconstructed');
    const state: LiveRoomState = { items: {}, revealAnswers: false, sheets: { reconstructed: v1(item) }, sheetOpen: ['problem'] };
    const none = { refused: false, wrote: false };
    expect(sheetStateFor(null, 'problem', none)).toBe('unknown');
    expect(sheetStateFor(state, 'reconstructed', { refused: true, wrote: true })).toBe('sheet');
    expect(sheetStateFor(state, 'problem', none)).toBe('open');
    expect(sheetStateFor(state, 'problem', { refused: true, wrote: false })).toBe('blank');
    expect(sheetStateFor(state, 'problem', { refused: false, wrote: true })).toBe('blank');
    expect(sheetStateFor({ items: {}, revealAnswers: false }, 'problem', none)).toBe('blank');
    expect(sheetVersionFor(state, 'reconstructed')).toBe(1);
    expect(sheetVersionFor(state, 'problem')).toBeUndefined();
    expect(sheetVersionFor({ ...state, sheets: { reconstructed: { ...v1(item), v: 2 } } }, 'reconstructed')).toBeUndefined();
  });
});

describe('client: proposals until the room answers', () => {
  function harness() {
    const sent: Array<{ item: LiveItemKey; proposal: SheetProposal }> = [];
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const io = { connected: true, epoch: 1, changes: 0 };
    const proposals = new SheetProposals({
      send: (item, p) => {
        if (!io.connected) return false;
        sent.push({ item, proposal: p });
        return true;
      },
      epoch: () => io.epoch,
      later: (fn, ms) => {
        const t = { fn, ms, cancelled: false };
        timers.push(t);
        return () => {
          t.cancelled = true;
        };
      },
      changed: () => {
        io.changes += 1;
      },
    });
    const fire = () => {
      const due = timers.filter((t) => !t.cancelled);
      timers.length = 0;
      for (const t of due) t.fn();
    };
    return { sent, timers, io, proposals, fire };
  }
  const item = () => clientItem(reflectSnapshot(), 'reconstructed');
  const open: LiveRoomState = { items: {}, revealAnswers: false, sheetOpen: ['problem', 'reconstructed'] };

  it('sends a proposal once, again after a reconnect while unanswered, and settles on the sheet', () => {
    const h = harness();
    const p = proposal(item());
    h.proposals.propose(open, 'reconstructed', p);
    h.proposals.propose(open, 'reconstructed', p); // the same: not sent twice
    expect(h.sent).toHaveLength(1);
    h.proposals.hello(open); // the same connection: nothing new
    expect(h.sent).toHaveLength(1);
    h.io.epoch = 2; // the socket dropped and came back before the answer
    h.proposals.hello(open);
    expect(h.sent).toHaveLength(2);
    expect(h.proposals.waiting('reconstructed')).toBe(true);
    h.proposals.answer('reconstructed', { ...p, item: item() });
    expect(h.proposals.waiting('reconstructed')).toBe(false);
    expect(h.proposals.refusalOf('reconstructed')).toBeNull();
  });

  it('holds a proposal made while offline and sends it after the next hello', () => {
    const h = harness();
    h.io.connected = false;
    h.proposals.propose(open, 'reconstructed', proposal(item()));
    expect(h.sent).toHaveLength(0);
    h.io.connected = true;
    h.io.epoch = 2;
    h.proposals.hello(open);
    expect(h.sent).toHaveLength(1);
  });

  it(`asks again ${SHEET_RETRIES} times, ${SHEET_RETRY_MS} ms apart, when the room cannot read the receipt, then gives up`, () => {
    const h = harness();
    h.proposals.propose(open, 'reconstructed', proposal(item()));
    for (let i = 0; i < SHEET_RETRIES; i += 1) {
      h.proposals.answer('reconstructed', null, 'unavailable');
      expect(h.proposals.refusalOf('reconstructed')).toBeNull();
      expect(h.timers.map((t) => t.ms)).toEqual([SHEET_RETRY_MS]);
      h.fire();
    }
    expect(h.sent).toHaveLength(1 + SHEET_RETRIES);
    h.proposals.answer('reconstructed', null, 'unavailable');
    expect(h.proposals.refusalOf('reconstructed')).toBe('unavailable');
    expect(h.timers).toHaveLength(0);
    h.proposals.propose(open, 'reconstructed', proposal(item(), layoutFor(item(), { width: 5 })));
    expect(h.sent).toHaveLength(1 + SHEET_RETRIES); // stopped proposing
    expect(sheetStateFor(open, 'reconstructed', { refused: true, wrote: false })).toBe('blank');
  });

  it('stops at once on mismatch, version and closed, ignores closed notices it did not ask for, and proposes only on open slots', () => {
    for (const reason of ['mismatch', 'version', 'closed'] as const) {
      const h = harness();
      h.proposals.propose(open, 'reconstructed', proposal(item()));
      h.proposals.answer('reconstructed', null, reason);
      expect(h.proposals.refusalOf('reconstructed')).toBe(reason);
      expect(h.io.changes).toBe(1);
    }
    const h = harness();
    h.proposals.answer('problem', null, 'closed'); // a notice to every viewer, not an answer to me
    expect(h.proposals.refusalOf('problem')).toBeNull();
    h.proposals.propose({ items: {}, revealAnswers: false }, 'problem', proposal(item()));
    h.proposals.propose(null, 'problem', proposal(item()));
    expect(h.sent).toHaveLength(0);
    // A hello that no longer lists the slot as open settles a waiting proposal as closed.
    h.proposals.propose(open, 'problem', proposal(item()));
    h.proposals.hello({ items: {}, revealAnswers: false, sheetOpen: ['reconstructed'] });
    expect(h.proposals.refusalOf('problem')).toBe('closed');
  });

  it('ends two clients that propose different layouts at the same time on one sheet, through the real room', async () => {
    const db = supabase();
    const meta = receiptMeta(newId());
    db.rows.set(meta.receiptId, reflectSnapshot());
    const { room, join } = await openRoom([meta]);
    const clients = ['A', 'B'].map((name, i) => {
      const ws = join(i ? 'teacher' : 'student', name, meta.receiptId);
      let state: LiveRoomState = open;
      const inFlight: Promise<void>[] = [];
      const proposals = new SheetProposals({
        send: (slot, p) => {
          inFlight.push(sendTo(room, ws, sheetMsg(slot, p)));
          return true;
        },
        epoch: () => 1,
        later: () => () => undefined,
        changed: () => undefined,
      });
      const deliver = () => {
        for (const m of ws.of('sheet')) {
          state = applySheetMessage(state, m);
          proposals.answer(m.item, m.sheet, m.reason);
        }
      };
      return { ws, proposals, inFlight, deliver, state: () => state };
    });
    const gate = deferred();
    db.gate = gate.promise;
    clients[0].proposals.propose(open, 'reconstructed', proposal(item(), layoutFor(item(), { width: 111 })));
    clients[1].proposals.propose(open, 'reconstructed', proposal(item(), layoutFor(item(), { width: 222, stem: 70 })));
    await until(() => db.reads.length === 2);
    gate.release();
    await Promise.all(clients.flatMap((c) => c.inFlight));
    for (const c of clients) c.deliver();
    const [a, b] = clients.map((c) => c.state().sheets?.reconstructed);
    expect(a).toBeDefined();
    expect(a).toEqual(b);
    for (const c of clients) {
      expect(c.proposals.waiting('reconstructed')).toBe(false);
      expect(c.proposals.refusalOf('reconstructed')).toBeNull();
      expect(sheetStateFor(c.state(), 'reconstructed', { refused: false, wrote: false })).toBe('sheet');
    }
  });
});
