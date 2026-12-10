import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveStroke } from '../src/lib/live/protocol.ts';
import { buildReplay } from '../src/lib/live/replay.ts';
import { ATI_SIGNATURE_HEADER, ATI_TIMESTAMP_HEADER, sha256Hex, signAtiRequest, verifyAtiRequest } from '../worker/ati/signature.ts';
import { exchangeable, knownFrom, nearSame, normalizeExColor, parseExStroke, parseExStrokes, planInkMerge, strokeHash, toExStroke, type ExStroke } from '../worker/ati/inkMerge.ts';
import { buildRoomMeta, type LiveReceiptRow } from '../worker/routes/live.ts';
import { FakeStorage, callRoom, makeRoom, postRoom, sendTo } from './helpers/fakeRoom.ts';

/** 배움잇다 ↔ ATIMATH 탐구 연동 (docs/integration/ATI-BAEUM-LINK-v1.md). */

afterEach(() => vi.restoreAllMocks());

const SECRET = 'test-secret-do-not-use-0123456789abcdef';
const TS = 1796900000;

describe('server-to-server signature (contract §3 test vectors)', () => {
  const statusBody = '{"action":"baeumLinkStatus","teacher":{"mode":"google","email":"teacher@example.com"}}';
  const submitBody = '{"eventId":"evt_1","noteKey":"problem","attempt":1,"submittedAt":"2026-12-10T10:00:00.000Z","answer":{"text":"3"}}';
  const submitPath = '/api/integrations/ati/v1/links/11111111-2222-4333-8444-555555555555/submissions';

  it('reproduces the published vectors in both directions', async () => {
    expect(await sha256Hex(statusBody)).toBe('ecc8e1989bfbfa08e3e410e6d8b3fe4ccc24f2d5bd753d7f032c86d43c7e5da7');
    const out = await signAtiRequest(SECRET, { direction: 'baeum>atimath', target: 'POST baeumLinkStatus', body: statusBody, timestamp: TS });
    expect(out[ATI_TIMESTAMP_HEADER]).toBe(String(TS));
    expect(out[ATI_SIGNATURE_HEADER]).toBe('v1=4942525dd4eb766bfe6ea6b3ef87b5bb9c21c48b8e5cdbcb7719e8ddd4e24fa6');

    expect(await sha256Hex(submitBody)).toBe('39710cf1d1c75023656b57805ace5bab0bf167ffbecdddc05d43a6db9740766a');
    const back = await signAtiRequest(SECRET, { direction: 'atimath>baeum', target: `POST ${submitPath}`, body: submitBody, timestamp: TS });
    expect(back[ATI_SIGNATURE_HEADER]).toBe('v1=043efef56eece4f5960953b5dd11b74b65e9c50bb553f0e3f728dbfc82de0401');
  });

  it('accepts a fresh signature and nothing else', async () => {
    const sig = 'v1=043efef56eece4f5960953b5dd11b74b65e9c50bb553f0e3f728dbfc82de0401';
    const ok = { direction: 'atimath>baeum' as const, target: `POST ${submitPath}`, body: submitBody, timestampHeader: String(TS), signatureHeader: sig, now: TS + 30 };
    expect(await verifyAtiRequest(SECRET, ok)).toBe(true);
    expect(await verifyAtiRequest(SECRET, { ...ok, now: TS + 301 })).toBe(false); // too old
    expect(await verifyAtiRequest(SECRET, { ...ok, now: TS - 301 })).toBe(false); // from the future
    expect(await verifyAtiRequest(SECRET, { ...ok, body: submitBody.replace('"3"', '"4"') })).toBe(false);
    expect(await verifyAtiRequest(SECRET, { ...ok, target: `POST ${submitPath}x` })).toBe(false);
    expect(await verifyAtiRequest(SECRET, { ...ok, direction: 'baeum>atimath' })).toBe(false); // no reflection
    expect(await verifyAtiRequest(`${SECRET}x`, ok)).toBe(false);
    expect(await verifyAtiRequest(SECRET, { ...ok, signatureHeader: sig.replace('v1=', '') })).toBe(false);
    expect(await verifyAtiRequest(SECRET, { ...ok, signatureHeader: `v1=${'0'.repeat(64)}` })).toBe(false);
    expect(await verifyAtiRequest(SECRET, { ...ok, signatureHeader: null })).toBe(false);
    expect(await verifyAtiRequest(SECRET, { ...ok, timestampHeader: 'soon' })).toBe(false);
    // A missing or short secret never verifies anything (feature not configured).
    expect(await verifyAtiRequest(undefined, ok)).toBe(false);
    expect(await verifyAtiRequest('short', ok)).toBe(false);
  });
});

/* ------------------------------------------------------------------ ink merge (pure) */

const ex = (id: string, pts: Array<[number, number]>, extra: Partial<ExStroke> = {}): ExStroke => ({
  id,
  tool: 'pen',
  color: '#111111',
  width: 3,
  points: pts.map(([x, y]) => ({ x, y })),
  author: 'student',
  ...extra,
});
const live = (s: ExStroke): LiveStroke => ({ ...s, t0: s.t0 ?? 1, t1: s.t1 ?? 2 });

describe('exchanged strokes', () => {
  it('cleans a stroke, keeps author and pen times, drops unknown fields', () => {
    const s = parseExStroke({ id: 'a1', tool: 'pen', color: '#111111', width: 3, points: [{ x: 1.26, y: 2 }], author: 'teacher', t0: 100, t1: 180, imageDataUrl: 'data:…', asset: {} });
    expect(s).toEqual({ id: 'a1', tool: 'pen', color: '#111111', width: 3, points: [{ x: 1.3, y: 2 }], author: 'teacher', t0: 100, t1: 180 });
    expect(parseExStroke({ id: 'a1', tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 2 }] })?.author).toBe('student');
    expect(parseExStroke({ id: 'a1', tool: 'image', color: '#111111', width: 3, points: [{ x: 1, y: 2 }] })).toBeNull(); // ATIMATH-only tool
    expect(parseExStroke({ id: 'bad id', tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 2 }] })).toBeNull();
    expect(parseExStroke({ id: 'a1', tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 2 }], t0: 9, t1: 3 })?.t0).toBeUndefined();
  });

  it('lets only strokes with a shared id form, wholly on the first nine pages, cross between the apps', () => {
    const at = (id: string, pts: Array<[number, number]>) => ({ id, points: pts.map(([x, y]) => ({ x, y })) });
    expect(exchangeable(at('pen-ab12cd3-ef45gh6', [[0, 0], [1000, 5400]]))).toBe(true); // ATIMATH's id shape
    expect(exchangeable(at('st_m1x2y3_ab12cd', [[500, 300]]))).toBe(true); // ours
    expect(exchangeable(at('_leading', [[1, 1]]))).toBe(false);
    expect(exchangeable(at('run:1', [[1, 1]]))).toBe(false); // ':' would break our storage keys
    expect(exchangeable(at('a'.repeat(65), [[1, 1]]))).toBe(false);
    expect(exchangeable(at('a', [[10, 10], [1000.1, 10]]))).toBe(false); // right of the paper
    expect(exchangeable(at('a', [[10, 5400.1]]))).toBe(false); // page 10 and below stay here
    expect(exchangeable(at('a', [[-0.1, 10]]))).toBe(false);
    // The parser refuses them too, so a malformed push changes nothing.
    expect(parseExStroke({ id: 'run:1', tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 2 }] })).toBeNull();
    expect(parseExStroke({ id: 'a', tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 6000 }] })).toBeNull();
  });

  it('rejects a list that repeats an id or is over the limits', () => {
    expect(parseExStrokes([ex('a', [[1, 1]]), ex('a', [[2, 2]])])).toBeNull();
    expect(parseExStrokes('nope')).toBeNull();
    expect(parseExStrokes(Array.from({ length: 4001 }, (_, i) => ex(`s${i}`, [[1, 1]])))).toBeNull();
    const fat = Array.from({ length: 21 }, (_, i) => ex(`s${i}`, Array.from({ length: 4000 }, () => [1, 1] as [number, number])));
    expect(parseExStrokes(fat)).toBeNull(); // 84,000 points
    expect(parseExStrokes([])).toEqual([]);
  });

  it('gives ATIMATH back exactly the width and text size it sent (found by running both apps’ code together)', () => {
    // ATIMATH pens of 1 px and 2 px arrive as 1.667 and 3.333; our own pads would round them to 1.7 and 3.3, and
    // ATIMATH would then see its untouched strokes as edited at every reopen.
    const base = { id: 'pen-ab12cd3-ef45gh6', tool: 'pen', color: '#111827', points: [{ x: 100, y: 100 }, { x: 200, y: 150 }], author: 'student' };
    expect(parseExStroke({ ...base, width: 1.667 })?.width).toBe(1.667);
    expect(parseExStroke({ ...base, width: 3.333 })?.width).toBe(3.333);
    expect(parseExStroke({ ...base, width: 0.0001 })?.width).toBe(0.001); // never rounds down to nothing
    expect(parseExStroke({ ...base, width: 121 })).toBeNull();
    const text = { ...base, id: 'text-1', tool: 'text', width: 3.333, text: 'x=3', points: [{ x: 100, y: 100 }, { x: 200, y: 135 }] };
    expect(parseExStroke({ ...text, fontSize: 26.22 })?.fontSize).toBe(26.22);
    expect(parseExStroke({ ...text, fontSize: 500 })?.fontSize).toBe(120);
    expect(parseExStroke({ ...text, fontSize: 2 })?.fontSize).toBe(8);
    // The room stores and answers the same numbers.
    expect(toExStroke({ ...(parseExStroke({ ...text, fontSize: 26.22 }) as ExStroke), t0: 1, t1: 2 })).toMatchObject({ width: 3.333, fontSize: 26.22 });
  });

  it('reads the colour spellings ATIMATH may send as the same colour in ours', () => {
    expect(normalizeExColor('rgb(10%, 20%, 30%)')).toBe('rgb(26, 51, 77)');
    expect(normalizeExColor('rgba(10.5, 20, 30, 50%)')).toBe('rgba(11, 20, 30, 0.5)');
    expect(normalizeExColor('rgba(300, 0, 0, 1)')).toBe('rgba(255, 0, 0, 1)');
    expect(normalizeExColor(' #ABCDEF ')).toBe('#ABCDEF');
    expect(normalizeExColor('rgb(37, 99, 235)')).toBe('rgb(37, 99, 235)');
    expect(normalizeExColor('red; background:url(x)')).toBe('red; background:url(x)'); // not a colour we know: left for the validator
    const stroke = (color: string) => ({ id: 'a', tool: 'pen', color, width: 3, points: [{ x: 1, y: 2 }], author: 'student' });
    expect(parseExStroke(stroke('rgb(10%, 20%, 30%)'))?.color).toBe('rgb(26, 51, 77)');
    expect(parseExStroke(stroke('rgba(10.5, 20, 30, 50%)'))?.color).toBe('rgba(11, 20, 30, 0.5)');
    expect(parseExStroke(stroke('red; background:url(x)'))).toBeNull();
    expect(parseExStroke(stroke('rgb(1,2,3); x'))).toBeNull();
    // One odd colour no longer fails a whole push.
    expect(parseExStrokes([stroke('#111827'), { ...stroke('rgb(10%, 20%, 30%)'), id: 'b' }])).toHaveLength(2);
  });

  it('hashes on a half-unit grid and compares with a small tolerance', () => {
    const a = ex('a', [[100.1, 200.1], [300, 400]]);
    expect(strokeHash(a)).toBe(strokeHash(ex('a', [[100.2, 200.2], [300, 400]]))); // round-trip noise
    expect(strokeHash(a)).not.toBe(strokeHash(ex('a', [[101, 200.1], [300, 400]])));
    expect(strokeHash(a)).not.toBe(strokeHash({ ...a, color: '#dc2626' }));
    expect(strokeHash(a)).toBe(strokeHash({ ...a, color: '#111111'.toUpperCase() }));
    expect(nearSame(a, ex('a', [[100.3, 200.1], [300, 400]]))).toBe(true);
    expect(nearSame(a, ex('a', [[100.4, 200.1], [300, 400]]))).toBe(false);
    expect(nearSame(a, { ...a, width: 4 })).toBe(false);
    expect(nearSame(a, ex('a', [[100.1, 200.1]]))).toBe(false);
  });

  it('writes a room stroke back out in the exchange shape', () => {
    const text: LiveStroke = { id: 't', tool: 'text', color: '#111111', width: 3, points: [{ x: 1, y: 2 }, { x: 30, y: 40 }], text: 'x=3', fontSize: 27, author: 'teacher', t0: 5, t1: 9 };
    expect(toExStroke(text)).toEqual(text);
    expect(parseExStroke(toExStroke(text))).toEqual(text);
  });
});

describe('three-way ink merge', () => {
  const a = ex('a', [[10, 10], [50, 50]]);
  const b = ex('b', [[60, 60], [90, 90]]);
  const known = knownFrom([a, b]);

  it('first push: everything ATIMATH has is new here, what we have stays', () => {
    const ours = live(ex('mine', [[1, 1], [2, 2]]));
    const plan = planInkMerge({ current: [ours], known: {}, incoming: [a, b] });
    expect(plan.adds.map((s) => s.id)).toEqual(['a', 'b']);
    expect(plan.updates).toEqual([]);
    expect(plan.erases).toEqual([]);
    expect(plan.pending).toBe(1); // 'mine' has not reached ATIMATH yet
    expect(Object.keys(plan.known).sort()).toEqual(['a', 'b']);
  });

  it('nothing changed anywhere: no work', () => {
    const plan = planInkMerge({ current: [live(a), live(b)], known, incoming: [a, b] });
    expect([plan.adds, plan.updates, plan.erases, plan.pending]).toEqual([[], [], [], 0]);
  });

  it('only ATIMATH changed a stroke: take theirs', () => {
    const moved = ex('a', [[110, 10], [150, 50]]);
    const plan = planInkMerge({ current: [live(a), live(b)], known, incoming: [moved, b] });
    expect(plan.updates).toEqual([moved]);
    expect(plan.known.a).toBe(strokeHash(moved));
  });

  it('only we changed a stroke: keep ours until ATIMATH opens the note again', () => {
    const ours = live(ex('a', [[10, 310], [50, 350]]));
    const plan = planInkMerge({ current: [ours, live(b)], known, incoming: [a, b] });
    expect(plan.updates).toEqual([]);
    expect(plan.pending).toBe(1);
    expect(plan.known.a).toBe(strokeHash(a)); // ATIMATH still has the old one
  });

  it('both changed: ATIMATH wins', () => {
    const ours = live(ex('a', [[10, 310], [50, 350]]));
    const theirs = ex('a', [[510, 10], [550, 50]]);
    expect(planInkMerge({ current: [ours, live(b)], known, incoming: [theirs, b] }).updates).toEqual([theirs]);
  });

  it('erased in ATIMATH: erase here; erased here and untouched there: stays erased', () => {
    const gone = planInkMerge({ current: [live(a), live(b)], known, incoming: [b] });
    expect(gone.erases).toEqual(['a']);
    expect(gone.known).toEqual({ b: known.b });

    const erasedHere = planInkMerge({ current: [live(b)], known, incoming: [a, b] });
    expect(erasedHere.adds).toEqual([]); // not resurrected
    // …unless ATIMATH changed it after we erased it.
    const changedThere = ex('a', [[210, 10], [250, 50]]);
    expect(planInkMerge({ current: [live(b)], known, incoming: [changedThere, b] }).adds).toEqual([changedThere]);
  });

  it('never erases what ATIMATH only could not hold (keepIds), nor strokes it never saw', () => {
    const fresh = live(ex('fresh', [[5, 5], [6, 6]]));
    const plan = planInkMerge({ current: [live(a), live(b), fresh], known, incoming: [b], keepIds: new Set(['a']) });
    expect(plan.erases).toEqual([]);
    expect(plan.known.a).toBe(known.a);
    expect(plan.pending).toBe(1);
  });

  it('an empty push after an exchange erases the exchanged strokes only', () => {
    const fresh = live(ex('fresh', [[5, 5], [6, 6]]));
    const plan = planInkMerge({ current: [live(a), live(b), fresh], known, incoming: [] });
    expect(plan.erases.sort()).toEqual(['a', 'b']);
    expect(plan.pending).toBe(1);
  });

  it('adds come out oldest first, untimed ones last in their given order', () => {
    const plan = planInkMerge({
      current: [],
      known: {},
      incoming: [ex('late', [[1, 1]], { t0: 300, t1: 400 }), ex('u1', [[1, 1]]), ex('early', [[1, 1]], { t0: 100, t1: 200 }), ex('u2', [[1, 1]])],
    });
    expect(plan.adds.map((s) => s.id)).toEqual(['early', 'late', 'u1', 'u2']);
  });
});

/* ------------------------------------------------------------------ room: ATIMATH exchange */

const CASE = 'cccccccc-1111-4222-8333-444444444444';
const TEACHER = 'aaaaaaaa-1111-4222-8333-444444444444';
const later = new Date(Date.now() + 86_400_000).toISOString();
const row = (id: string, stage: string, snapshot: Record<string, unknown>, extra: Partial<LiveReceiptRow> = {}): LiveReceiptRow => ({
  id,
  teacher_id: TEACHER,
  case_id: CASE,
  live_scope: 'case',
  expires_at: later,
  memo_enabled: true,
  reveal_answers: false,
  answer_key: null,
  snapshot: { stage, ...snapshot },
  ...extra,
});
const S = row('11111111-0000-4000-8000-000000000001', 'scan', { problemText: '핵심 문제' });
const E = row('11111111-0000-4000-8000-000000000002', 'express', { problemText: '핵심 문제' });
const R = row(
  '11111111-0000-4000-8000-000000000003',
  'reflect',
  { reconstructedItem: { prompt: '변형 1', choices: [{ id: 'c1', text: '1:2' }, { id: 'c2', text: '1:3' }] } },
  { answer_key: { reconstructed: { responseKind: 'multiple-choice', choiceId: 'c2', canonical: '1:3', choices: [{ id: 'c1', text: '1:2' }, { id: 'c2', text: '1:3' }] } } as LiveReceiptRow['answer_key'] },
);
const VARIANT = buildRoomMeta(R).notes?.reconstructed as string;

const okFetch = () => vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]', { status: 200 }));
type InkReply = { rev: number; pending: number; strokes?: ExStroke[]; error?: string };
const ink = async (room: ReturnType<typeof makeRoom>['room'], meta: ReturnType<typeof buildRoomMeta>, body: Record<string, unknown>) => {
  const res = await postRoom(room, '/ext/ink', meta, { note: 'problem', ...body });
  return { status: res.status, body: (await res.json()) as InkReply };
};

describe('room: ink exchanged with ATIMATH', () => {
  it('open brings 배움잇다 ink to ATIMATH; saves bring ATIMATH ink back, live, with real pen times', async () => {
    okFetch();
    const { room, storage, join } = makeRoom();
    await callRoom(room, '/register', buildRoomMeta(S), { method: 'POST' });
    const student = join('student', 'S1', S.id);
    await sendTo(room, student, { t: 'op', cid: 'c1', op: { kind: 'add', item: 'problem', stroke: { id: 'br1', tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 1 }, { x: 9, y: 9 }] } } });
    const teacher = join('teacher', 'T1', E.id); // the teacher watches through the E receipt: same note
    await callRoom(room, '/register', buildRoomMeta(E), { method: 'POST' });

    // The student presses ati: ATIMATH opens the slide's notebook with nothing of its own.
    const opened = await ink(room, buildRoomMeta(S), { mode: 'open', seq: 0, strokes: [] });
    expect(opened.status).toBe(200);
    expect(opened.body.strokes?.map((s) => [s.id, s.author])).toEqual([['br1', 'student']]);
    expect(opened.body.pending).toBe(1); // br1 is on its way; it counts as exchanged once ATIMATH sends it back
    expect(teacher.ops()).toHaveLength(0); // nothing changed here

    // The student writes in ATIMATH; the teacher writes there too. Autosave pushes the whole layer.
    const now = Date.now();
    const am1 = ex('am1', [[100, 100], [200, 150]], { t0: now - 9_000, t1: now - 8_000 });
    const am2 = ex('am2', [[100, 200], [200, 250]], { t0: now - 5_000, t1: now - 4_500 });
    const tch = ex('amT', [[300, 100], [320, 120]], { author: 'teacher', color: '#dc2626', t0: now - 3_000, t1: now - 2_500 });
    const br1 = opened.body.strokes![0];
    const saved = await ink(room, buildRoomMeta(S), { mode: 'save', seq: 1, strokes: [br1, am2, tch, am1] });
    expect(saved.body).toMatchObject({ pending: 0 });
    expect(saved.body.strokes).toBeUndefined();

    // Everyone showing this note sees the strokes arrive, in pen order, in their own slot name.
    expect(teacher.ops().map((m) => [m.op.kind === 'add' && m.op.stroke.id, m.by, m.from])).toEqual([
      ['am1', 'student', 'atimath'],
      ['am2', 'student', 'atimath'],
      ['amT', 'teacher', 'atimath'],
    ]);
    expect(student.ops().filter((m) => m.from === 'atimath')).toHaveLength(3);

    // Stored like any other ink: strokes, replay log with the real times, and a pending Supabase flush.
    const ws = (await (await callRoom(room, '/workspace', buildRoomMeta(E))).json()) as { state: { items: Record<string, { strokes: LiveStroke[]; lastStudentAt: number }> }; log: Array<{ ts: number; by: string; op: { kind: string } }> };
    const strokes = ws.state.items.problem.strokes;
    expect(strokes.map((s) => s.id).sort()).toEqual(['am1', 'am2', 'amT', 'br1']);
    const s1 = strokes.find((s) => s.id === 'am1')!;
    expect([s1.t0, s1.t1]).toEqual([now - 9_000, now - 8_000]);
    expect(strokes.find((s) => s.id === 'amT')!.author).toBe('teacher');
    // The log reads in time order: the three ATIMATH strokes carry their own (earlier) pen times.
    expect(ws.log.map((e) => e.ts)).toEqual([now - 8_000, now - 4_500, now - 2_500, ws.log[3].ts]);
    expect(ws.log.map((e) => e.by)).toEqual(['student', 'student', 'teacher', 'student']);
    expect(buildReplay(ws.log as never, 'problem').strokeCount).toBe(4);
    expect(ws.state.items.problem.lastStudentAt).toBeGreaterThanOrEqual(now - 4_500);
    expect(storage.alarm).not.toBeNull();
  });

  it('follows moves and erases made in ATIMATH, and keeps what was written here meanwhile', async () => {
    okFetch();
    const { room, join } = makeRoom();
    await callRoom(room, '/register', buildRoomMeta(S), { method: 'POST' });
    const a = ex('a', [[10, 10], [50, 50]]);
    const b = ex('b', [[60, 60], [90, 90]]);
    await ink(room, buildRoomMeta(S), { mode: 'save', seq: 1, strokes: [a, b] });
    // Meanwhile the teacher writes on the 배움잇다 pad.
    const teacher = join('teacher', 'T1', S.id);
    await sendTo(room, teacher, { t: 'op', cid: 'c9', op: { kind: 'add', item: 'problem', stroke: { id: 'tNote', tool: 'pen', color: '#dc2626', width: 3, points: [{ x: 400, y: 400 }, { x: 420, y: 430 }] } } });

    const moved = ex('a', [[110, 10], [150, 50]]);
    const next = await ink(room, buildRoomMeta(S), { mode: 'save', seq: 2, strokes: [moved] }); // b erased, a moved
    expect(next.body.pending).toBe(1); // the teacher's stroke has not reached ATIMATH
    expect(teacher.ops().filter((m) => m.from === 'atimath').map((m) => m.op.kind)).toEqual(['erase', 'update']);

    // Next time ATIMATH opens the notebook it gets the teacher's stroke too…
    const reopened = await ink(room, buildRoomMeta(S), { mode: 'open', seq: 3, strokes: [moved] });
    expect(reopened.body.strokes?.map((s) => [s.id, s.author]).sort()).toEqual([['a', 'student'], ['tNote', 'teacher']]);
    expect(reopened.body.strokes?.find((s) => s.id === 'a')?.points[0]).toEqual({ x: 110, y: 10 });
    // …and confirms what it applied with a save. From then on tNote is an exchanged stroke.
    const tNote = reopened.body.strokes!.find((s) => s.id === 'tNote')!;
    const confirmed = await ink(room, buildRoomMeta(S), { mode: 'save', seq: 4, strokes: [moved, tNote] });
    expect(confirmed.body.pending).toBe(0);
    expect(teacher.ops().filter((m) => m.from === 'atimath')).toHaveLength(2); // the confirmation changed nothing
    // When the teacher erases it in ATIMATH, it goes here as well.
    const erased = await ink(room, buildRoomMeta(S), { mode: 'save', seq: 5, strokes: [moved] });
    expect(erased.body.pending).toBe(0);
    const ws = (await (await callRoom(room, '/workspace', buildRoomMeta(S))).json()) as { state: { items: Record<string, { strokes: LiveStroke[] }> } };
    expect(ws.state.items.problem.strokes.map((s) => s.id)).toEqual(['a']);
  });

  it('keeps one exchange state per ATIMATH link: a new link starts over, the same link keeps its rules', async () => {
    okFetch();
    const { room } = makeRoom();
    await callRoom(room, '/register', buildRoomMeta(S), { method: 'POST' });
    const L1 = '0b6f5f0e-6d1c-4c59-9d0a-3d7d6f0e9a11';
    const L2 = '7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
    const a = ex('a', [[10, 10], [50, 50]]);
    const b = ex('b', [[60, 60], [90, 90]]);
    const c = ex('c', [[100, 100], [150, 150]]);
    const ids = async () => {
      const ws = (await (await callRoom(room, '/workspace', buildRoomMeta(S))).json()) as { state: { items: Record<string, { strokes: LiveStroke[] }> } };
      return ws.state.items.problem.strokes.map((s) => s.id).sort();
    };
    await ink(room, buildRoomMeta(S), { link: L1, mode: 'save', seq: 12, strokes: [a, b] });

    // Another link (the first run was closed, the unit was linked again): its run is empty and counts from 1.
    const opened = await ink(room, buildRoomMeta(S), { link: L2, mode: 'open', seq: 1, strokes: [] });
    expect(opened.body.strokes?.map((s) => s.id).sort()).toEqual(['a', 'b']);
    expect(opened.body.pending).toBe(2); // both still have to reach the new run
    expect(await ids()).toEqual(['a', 'b']);
    expect((await ink(room, buildRoomMeta(S), { link: L2, mode: 'save', seq: 2, strokes: [a, b] })).body).toMatchObject({ pending: 0 });
    expect((await ink(room, buildRoomMeta(S), { link: L2, mode: 'save', seq: 3, strokes: [a, b, c] })).status).toBe(200);
    expect(await ids()).toEqual(['a', 'b', 'c']);

    // Inside one link nothing changed: an old counter is refused, an erase made in ATIMATH is followed.
    expect((await ink(room, buildRoomMeta(S), { link: L2, mode: 'save', seq: 3, strokes: [a] })).status).toBe(409);
    expect((await ink(room, buildRoomMeta(S), { link: L2, mode: 'save', seq: 4, strokes: [a, c] })).status).toBe(200);
    expect(await ids()).toEqual(['a', 'c']);
  });

  it('never erases ink ATIMATH did not send: a lost open answer cannot delete what was written here', async () => {
    okFetch();
    const { room, join } = makeRoom();
    await callRoom(room, '/register', buildRoomMeta(S), { method: 'POST' });
    const student = join('student', 'S1', S.id);
    for (const id of ['br1', 'br2']) {
      await sendTo(room, student, { t: 'op', cid: id, op: { kind: 'add', item: 'problem', stroke: { id, tool: 'pen', color: '#111111', width: 3, points: [{ x: 1, y: 1 }, { x: 9, y: 9 }] } } });
    }
    // ATIMATH opens the notebook; our answer (br1, br2) is lost on the way (its 3 s limit).
    const opened = await ink(room, buildRoomMeta(S), { mode: 'open', seq: 1, strokes: [] });
    expect(opened.body.strokes?.map((s) => s.id)).toEqual(['br1', 'br2']);
    // The student writes there and autosave pushes a layer that has never contained br1/br2.
    const am = ex('am1', [[100, 100], [200, 150]]);
    const saved = await ink(room, buildRoomMeta(S), { mode: 'save', seq: 2, strokes: [am] });
    expect(saved.body.pending).toBe(2);
    expect((await ink(room, buildRoomMeta(S), { mode: 'leave', seq: 3, strokes: [] })).body.pending).toBe(2); // even an empty layer
    const ws = (await (await callRoom(room, '/workspace', buildRoomMeta(S))).json()) as { state: { items: Record<string, { strokes: LiveStroke[] }> } };
    expect(ws.state.items.problem.strokes.map((s) => s.id).sort()).toEqual(['br1', 'br2']);
    expect(student.ops().filter((m) => m.from === 'atimath').map((m) => m.op.kind)).toEqual(['add', 'erase']); // only am1 came and went
  });

  it('keeps ink that cannot cross on this side: page 10 and below is not sent and not erased', async () => {
    okFetch();
    const { room, join } = makeRoom();
    await callRoom(room, '/register', buildRoomMeta(S), { method: 'POST' });
    const student = join('student', 'S1', S.id);
    const add = (id: string, y: number) =>
      sendTo(room, student, { t: 'op', cid: id, op: { kind: 'add', item: 'problem', stroke: { id, tool: 'pen', color: '#111111', width: 3, points: [{ x: 10, y }, { x: 90, y: y + 20 }] } } });
    await add('page1', 100);
    await add('page10', 5500); // 10th page: ATIMATH cannot hold it
    const opened = await ink(room, buildRoomMeta(S), { mode: 'open', seq: 1, strokes: [] });
    expect(opened.body.strokes?.map((s) => s.id)).toEqual(['page1']);
    await ink(room, buildRoomMeta(S), { mode: 'save', seq: 2, strokes: opened.body.strokes! });
    // ATIMATH erases everything it holds: only the exchanged stroke goes.
    await ink(room, buildRoomMeta(S), { mode: 'save', seq: 3, strokes: [] });
    const ws = (await (await callRoom(room, '/workspace', buildRoomMeta(S))).json()) as { state: { items: Record<string, { strokes: LiveStroke[] }> } };
    expect(ws.state.items.problem.strokes.map((s) => s.id)).toEqual(['page10']);
    // A stroke ATIMATH moves off the shared pages may not be pushed at all: the whole push is refused.
    const off = await ink(room, buildRoomMeta(S), { mode: 'save', seq: 4, strokes: [ex('off', [[10, 10], [1200, 10]])] });
    expect(off.status).toBe(400);
  });

  it('ignores a stale or repeated push, a bad body, and a note this receipt does not show', async () => {
    okFetch();
    const { room } = makeRoom();
    await callRoom(room, '/register', buildRoomMeta(S), { method: 'POST' });
    const a = ex('a', [[10, 10], [50, 50]]);
    expect((await ink(room, buildRoomMeta(S), { mode: 'save', seq: 5, strokes: [a] })).status).toBe(200);
    const stale = await ink(room, buildRoomMeta(S), { mode: 'save', seq: 5, strokes: [] }); // would have erased 'a'
    expect(stale.status).toBe(409);
    expect((await ink(room, buildRoomMeta(S), { mode: 'leave', seq: 4, strokes: [] })).status).toBe(409);
    expect((await ink(room, buildRoomMeta(S), { mode: 'save', seq: 6, strokes: [{ id: 'x' }] })).status).toBe(400);
    expect((await ink(room, buildRoomMeta(S), { mode: 'save', seq: -1, strokes: [] })).status).toBe(400);
    expect((await ink(room, buildRoomMeta(S), { mode: 'save', seq: 7, strokes: [], note: VARIANT })).status).toBe(404);
    expect((await ink(room, buildRoomMeta({ ...S, memo_enabled: false }), { mode: 'save', seq: 8, strokes: [] })).status).toBe(404);
    const ws = (await (await callRoom(room, '/workspace', buildRoomMeta(S))).json()) as { state: { items: Record<string, { strokes: LiveStroke[] }> } };
    expect(ws.state.items.problem.strokes.map((s) => s.id)).toEqual(['a']);
    // `open` is always answered, whatever its seq.
    expect((await ink(room, buildRoomMeta(S), { mode: 'open', seq: 0, strokes: [a] })).status).toBe(200);
  });

  it('stores a large first push in few storage rounds and keeps the replay log whole', async () => {
    okFetch();
    const storage = new FakeStorage();
    const { room } = makeRoom(storage);
    await callRoom(room, '/register', buildRoomMeta(S), { method: 'POST' });
    const many = Array.from({ length: 450 }, (_, i) => ex(`s${i}`, [[i, i], [i + 5, i + 5]]));
    const before = storage.puts;
    const res = await ink(room, buildRoomMeta(S), { mode: 'save', seq: 1, strokes: many });
    expect(res.status).toBe(200);
    expect(storage.puts - before).toBeLessThan(10); // not one write per stroke
    expect(storage.map.get('ln:problem')).toBe(450);
    expect((storage.map.get('l:problem:000000') as unknown[]).length).toBe(200);
    expect((storage.map.get('l:problem:000001') as unknown[]).length).toBe(200);
    expect((storage.map.get('l:problem:000002') as unknown[]).length).toBe(50);
    expect([...storage.map.keys()].filter((k) => k.startsWith('s:problem:'))).toHaveLength(450);
    // A second room instance (after hibernation) loads the same note.
    const again = makeRoom(storage).room;
    const ws = (await (await callRoom(again, '/workspace', buildRoomMeta(S))).json()) as { state: { items: Record<string, { strokes: LiveStroke[] }> }; log: unknown[] };
    expect(ws.state.items.problem.strokes).toHaveLength(450);
    expect(ws.log).toHaveLength(450);
  });

  it('forgets the exchange state when the note is deleted', async () => {
    okFetch();
    const { room, storage } = makeRoom();
    await callRoom(room, '/register', buildRoomMeta(S), { method: 'POST' });
    await callRoom(room, '/register', buildRoomMeta(R), { method: 'POST' });
    await ink(room, buildRoomMeta(S), { mode: 'save', seq: 1, strokes: [ex('a', [[1, 1], [2, 2]])] });
    expect(storage.map.has('x:problem')).toBe(true);
    await callRoom(room, '/purge', buildRoomMeta(S), { method: 'POST' }); // R keeps the room alive, the problem note goes
    expect([...storage.map.keys()].filter((k) => k.includes('problem'))).toEqual([]);
  });
});

describe('room: a slide submitted in ATIMATH is the receipt submission', () => {
  const submit = async (room: ReturnType<typeof makeRoom>['room'], meta: ReturnType<typeof buildRoomMeta>, body: Record<string, unknown>) => {
    const res = await postRoom(room, '/ext/submit', meta, body);
    return { status: res.status, body: (await res.json()) as { ok?: boolean; submitCount?: number; duplicate?: boolean } };
  };

  it('grades with our own key, tells teacher and student apart, and syncs the inbox row', async () => {
    const posted: Array<Array<Record<string, unknown>>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).includes('/rest/v1/receipt_solutions?on_conflict') && init?.method === 'POST') posted.push(JSON.parse(String(init.body)));
      return new Response('[]', { status: 200 });
    });
    const { room, join } = makeRoom();
    await callRoom(room, '/register', buildRoomMeta(R), { method: 'POST' });
    const teacher = join('teacher', 'T1', R.id);
    const student = join('student', 'S1', R.id);

    const res = await submit(room, buildRoomMeta(R), { note: VARIANT, eventId: 'run1:p1:s2:1', attempt: 1, submittedAt: new Date().toISOString(), answer: { choiceId: 'c2' } });
    expect(res).toEqual({ status: 200, body: { ok: true, submitCount: 1 } });
    const seenByTeacher = teacher.items().at(-1)!;
    expect(seenByTeacher.item).toBe('reconstructed');
    expect(seenByTeacher.state).toMatchObject({ submitCount: 1, answer: { choiceId: 'c2' }, result: { correct: true } });
    expect(student.items().at(-1)!.state.result).toBeNull(); // not revealed to the student
    const rowSent = posted.flat().find((r) => r.receipt_id === R.id && r.item_key === 'reconstructed');
    expect(rowSent).toMatchObject({ submit_count: 1, answer: { choiceId: 'c2' }, result: { correct: true, expected: '1:3' } });

    // The same event again changes nothing; a new attempt counts again and is re-graded.
    expect((await submit(room, buildRoomMeta(R), { note: VARIANT, eventId: 'run1:p1:s2:1', attempt: 1, answer: { choiceId: 'c1' } })).body).toEqual({ ok: true, submitCount: 1, duplicate: true });
    const second = await submit(room, buildRoomMeta(R), { note: VARIANT, eventId: 'run1:p1:s2:2', attempt: 2, answer: { choiceId: 'c1' } });
    expect(second.body.submitCount).toBe(2);
    expect(teacher.items().at(-1)!.state.result).toMatchObject({ correct: false });
  });

  it('records a core-problem submission without a key, and refuses bad requests', async () => {
    okFetch();
    const { room, join } = makeRoom();
    await callRoom(room, '/register', buildRoomMeta(S), { method: 'POST' });
    const teacher = join('teacher', 'T1', S.id);
    const at = new Date(Date.now() - 60_000).toISOString();
    const ok = await submit(room, buildRoomMeta(S), { note: 'problem', eventId: 'e1', attempt: 1, submittedAt: at, answer: { text: '3' } });
    expect(ok.body.submitCount).toBe(1);
    expect(teacher.items().at(-1)!.state).toMatchObject({ answer: { text: '3' }, submittedAt: at, result: { correct: null } });
    // A math answer comes as bare LaTeX and is shown as math here; an essay keeps its plain text.
    await submit(room, buildRoomMeta(S), { note: 'problem', eventId: 'm1', attempt: 1, answer: { text: '\\frac{3}{4}', format: 'math' } });
    expect(teacher.items().at(-1)!.state.answer).toEqual({ text: '$\\frac{3}{4}$' });
    await submit(room, buildRoomMeta(S), { note: 'problem', eventId: 'm2', attempt: 1, answer: { text: '양변에서 3을 뺀다.', format: 'essay' } });
    expect(teacher.items().at(-1)!.state.answer).toEqual({ text: '양변에서 3을 뺀다.' });
    // A blank response is still a submission.
    expect((await submit(room, buildRoomMeta(S), { note: 'problem', eventId: 'e2', attempt: 2, answer: null })).body.submitCount).toBe(4);
    expect(teacher.items().at(-1)!.state.answer).toBeNull();
    // A submission "from the future" is stamped now.
    await submit(room, buildRoomMeta(S), { note: 'problem', eventId: 'e3', attempt: 3, submittedAt: '2099-01-01T00:00:00.000Z', answer: null });
    expect(Date.parse(teacher.items().at(-1)!.state.submittedAt!)).toBeLessThanOrEqual(Date.now());

    expect((await submit(room, buildRoomMeta(S), { note: 'problem', eventId: 'bad id!', answer: null })).status).toBe(400);
    expect((await submit(room, buildRoomMeta(S), { note: VARIANT, eventId: 'e9', answer: null })).status).toBe(404);
  });
});
