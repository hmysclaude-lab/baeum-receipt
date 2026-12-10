import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../worker/index.ts';
import type { WorkerEnv } from '../worker/env.ts';
import { signAtiRequest } from '../worker/ati/signature.ts';
import { LINK_SECRET, addGoogleTeacher, makeBackend, type FakeBackend } from './helpers/fakeBackend.ts';

/**
 * The ATIMATH link as the Worker exposes it (routes in worker/index.ts): issuing a receipt with it on, the
 * student's ati button, ATIMATH's signed calls, the teacher's inbox — and, with the switch off, nothing at all.
 */

afterEach(() => vi.restoreAllMocks());

const TEACHER = 'aaaaaaaa-1111-4222-8333-444444444444';
const CASE = 'cccccccc-1111-4222-8333-444444444444';
const BASE = 'https://baeum-receipt.baeum-receipt.workers.dev';
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

function setup(envExtra: Record<string, unknown> = {}): FakeBackend {
  const be = makeBackend({ PUBLIC_RECEIPT_ORIGIN: 'https://re.atimath.app', ASSETS: { fetch: async () => new Response('<!doctype html>', { status: 200 }) }, ...envExtra });
  addGoogleTeacher(be, TEACHER, 't@example.com');
  be.sessionUser = { id: TEACHER, email: 't@example.com', email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: { role: 'teacher', provider: 'google', providers: ['google'] } };
  be.tables.cases.push({ id: CASE, teacher_id: TEACHER });
  be.tables.teacher_ati_settings.push({
    teacher_id: TEACHER,
    enabled: true,
    default_on: true,
    link_key_sealed: null,
    link_key_mask: null,
    consent_version: '2026-12-10',
    consent_at: '2026-12-10T00:00:00.000Z',
    account_label: '김교사',
    checked_at: null,
  });
  return be;
}

const call = (be: FakeBackend, path: string, init: RequestInit = {}, auth = false) =>
  worker.fetch(new Request(`${BASE}${path}`, { ...init, headers: { ...(auth ? { Authorization: 'Bearer token' } : {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers as Record<string, string> | undefined) } }), be.env as WorkerEnv, ctx);

const snapshot = (stage: string, extra: Record<string, unknown>) => ({ serialNo: 'x', stage, issuedAt: '2026-12-10', studentLabel: '7번', unitLabel: '일차방정식의 활용', title: '질문 영수증', badgeText: 'S', badgeColor: '#2674e0', totalCount: 0, totalLabel: '항목', ...extra });
const issue = (be: FakeBackend, body: Record<string, unknown>) => call(be, '/api/receipts', { method: 'POST', body: JSON.stringify(body) }, true);

async function signed(be: FakeBackend, path: string, body: unknown) {
  const text = JSON.stringify(body);
  const headers = await signAtiRequest(LINK_SECRET, { direction: 'atimath>baeum', target: `POST ${path}`, body: text });
  return call(be, path, { method: 'POST', body: text, headers });
}

describe('with the link on', () => {
  it('issues a receipt for ATIMATH, shows the student the ati button, takes ATIMATH’s ink and submission, and links the inbox', async () => {
    const be = setup();
    // 1. The teacher issues the S receipt with 「ATIMATH 탐구로 풀기」 on (and the pad switch off: it is turned on).
    const issued = await issue(be, { caseId: CASE, stage: 'scan', snapshot: snapshot('scan', { problemText: '방정식 $2x+3=11$ 을 풀어라.' }), memoEnabled: false, atiEnabled: true });
    expect(issued.status).toBe(200);
    const receipt = (await issued.json()) as { id: string; shareToken: string; memoEnabled?: boolean; ati?: { status: string } };
    expect(receipt.ati).toEqual({ status: 'ready' });
    expect(receipt.memoEnabled).toBe(true);
    const row = be.tables.receipts[0];
    expect(row).toMatchObject({ ati_enabled: true, memo_enabled: true, live_scope: 'case', case_id: CASE });
    expect(be.atimath.calls.map((c) => c.action)).toEqual(['baeumLinkUpsert']);
    const sent = be.atimath.calls[0].body.link as { id: string; student: unknown; slides: Array<{ noteKey: string; blocks: unknown[] }> };
    expect(sent.student).toEqual({ alias: '7번', number: '' });
    expect(sent.slides.map((s) => s.noteKey)).toEqual(['problem']);
    const link = be.tables.ati_links[0];
    expect(link).toMatchObject({ id: sent.id, status: 'active', case_id: CASE });

    // 2. The student's receipt says there is an ati button; pressing it yields the ATIMATH address.
    const pub = (await (await call(be, `/api/public/receipts/${receipt.shareToken}`)).json()) as { ati?: unknown; live?: unknown };
    expect(pub.ati).toEqual({ status: 'ready', items: ['problem'] });
    expect(pub.live).toBeTruthy();
    expect(JSON.stringify(pub)).not.toMatch(/teacher_id|ati_enabled|studentToken|student_token/);
    const opened = await call(be, `/api/public/receipts/${receipt.shareToken}/ati/open`, { method: 'POST', body: JSON.stringify({ item: 'problem' }) });
    expect(opened.status).toBe(200);
    const { url } = (await opened.json()) as { url: string };
    expect(url).toMatch(new RegExp(`^https://atimath\\.app/mini/baeum/run-${sent.id.slice(0, 8)}#t=[0-9a-f]{64}&s=screen-0&c=${receipt.shareToken}$`));
    // The run was already there: the press only asked ATIMATH whether it still is.
    expect(be.atimath.calls.map((c) => c.action)).toEqual(['baeumLinkUpsert', 'baeumLinkUpsert']);

    // 3. ATIMATH pushes the student's ink and then the submission; both land in the receipt's note.
    const api = `/api/integrations/ati/v1/links/${sent.id}`;
    const ink = await signed(be, `${api}/notes/problem/ink`, { mode: 'save', seq: 1, strokes: [{ id: 'pen-ab12cd3-ef45gh6', tool: 'pen', color: '#111111', width: 5, points: [{ x: 100, y: 100 }, { x: 300, y: 220 }], author: 'student' }] });
    expect(ink.status).toBe(200);
    const sub = await signed(be, `${api}/submissions`, { eventId: 'run:part:screen-0:1', noteKey: 'problem', attempt: 1, submittedAt: new Date().toISOString(), answer: { text: '4', format: 'text' } });
    expect(await sub.json()).toEqual({ ok: true, submitCount: 1 });
    const solution = be.tables.receipt_solutions.find((s) => s.receipt_id === receipt.id && s.item_key === 'problem');
    expect(solution).toMatchObject({ submit_count: 1, stroke_count: 1, answer: { text: '4' } });
    expect((await call(be, `${api}/submissions`, { method: 'POST', body: '{}' })).status).toBe(401); // unsigned

    // 4. The teacher's inbox shows the submission and where to see it in ATIMATH.
    const inbox = (await (await call(be, '/api/receipts/submissions', {}, true)).json()) as { items: Array<{ receiptId: string; items: Array<{ key: string; submitCount: number; atiUrl?: string }> }> };
    const item = inbox.items.find((x) => x.receiptId === receipt.id)!.items[0];
    expect(item).toMatchObject({ key: 'problem', submitCount: 1 });
    expect(item.atiUrl).toBe(`https://atimath.app/mini/runs/run-${sent.id.slice(0, 8)}/dashboard?view=student&screen=screen-0&student=part-1`);

    // 5. Turning the share off ends the link: ATIMATH is told, and its next push gets 410.
    const off = await call(be, `/api/receipts/${receipt.id}`, { method: 'PATCH', body: JSON.stringify({ shareEnabled: false }) }, true);
    expect(off.status).toBe(200);
    expect(be.tables.ati_links[0].status).toBe('closed');
    expect(be.atimath.calls.at(-1)).toMatchObject({ action: 'baeumLinkClose', body: { linkId: sent.id, reason: 'revoked' } });
    expect((await signed(be, `${api}/notes/problem/ink`, { mode: 'save', seq: 2, strokes: [] })).status).toBe(410);
    expect((await call(be, `/api/public/receipts/${receipt.shareToken}/ati/open`, { method: 'POST' })).status).toBe(404);
  });

  it('a new ATIMATH run for a note that already exchanged ink starts over: nothing is erased, its saves are not stale', async () => {
    const be = setup();
    const first = await issue(be, { caseId: CASE, stage: 'scan', snapshot: snapshot('scan', { problemText: '핵심 문제' }), memoEnabled: true, atiEnabled: true });
    expect(first.status).toBe(200);
    const L1 = be.tables.ati_links[0].id as string;
    const pen = (id: string, x: number) => ({ id, tool: 'pen', color: '#111111', width: 3, points: [{ x, y: 100 }, { x: x + 80, y: 160 }], author: 'student' });
    // The student worked in the first run: two strokes exchanged, counter at 12.
    expect((await signed(be, `/api/integrations/ati/v1/links/${L1}/notes/problem/ink`, { mode: 'save', seq: 12, strokes: [pen('pen-a', 100), pen('pen-b', 300)] })).status).toBe(200);

    // The teacher closed that run in ATIMATH. The next receipt of the same student needs a new slide, ATIMATH
    // answers that the link is closed, and 배움잇다 starts a new link (a new, empty run) for the unit.
    be.atimath.respond = (call) =>
      call.action === 'baeumLinkUpsert' && (call.body.link as { id: string }).id === L1 ? { status: 409, body: { error: { code: 'BAEUM_LINK_CLOSED', message: 'closed' } } } : undefined;
    const second = await issue(be, { caseId: CASE, stage: 'reflect', snapshot: snapshot('reflect', { problemText: '핵심 문제', reconstructedItem: { prompt: '변형 1' } }), memoEnabled: true, atiEnabled: true });
    expect(((await second.json()) as { ati?: { status: string } }).ati).toEqual({ status: 'ready' });
    expect(be.tables.ati_links.map((l) => l.status)).toEqual(['closed', 'active']);
    const L2 = be.tables.ati_links[1].id as string;
    const api = `/api/integrations/ati/v1/links/${L2}/notes/problem/ink`;

    // The new run opens the same note. It has nothing yet and its own counter starts again.
    const opened = await signed(be, api, { mode: 'open', seq: 1, strokes: [] });
    expect(opened.status).toBe(200);
    const answer = (await opened.json()) as { strokes: Array<{ id: string }> };
    expect(answer.strokes.map((x) => x.id).sort()).toEqual(['pen-a', 'pen-b']); // the earlier work goes to the new run
    // Its confirming save and the saves after it are taken, although their counter is below the old run's.
    expect((await signed(be, api, { mode: 'save', seq: 2, strokes: answer.strokes })).status).toBe(200);
    expect((await signed(be, api, { mode: 'save', seq: 3, strokes: [...answer.strokes, pen('pen-c', 500)] })).status).toBe(200);
    const reopened = (await (await signed(be, api, { mode: 'open', seq: 4, strokes: [...answer.strokes, pen('pen-c', 500)] })).json()) as { strokes: Array<{ id: string }> };
    expect(reopened.strokes.map((x) => x.id).sort()).toEqual(['pen-a', 'pen-b', 'pen-c']);
    // The closed link is answered 410, so ATIMATH stops sending for it.
    expect((await signed(be, `/api/integrations/ati/v1/links/${L1}/notes/problem/ink`, { mode: 'save', seq: 13, strokes: [] })).status).toBe(410);
  });

  it('a run ATIMATH made again under the same link starts over too: the note here is not emptied', async () => {
    const be = setup();
    const issued = await issue(be, { caseId: CASE, stage: 'scan', snapshot: snapshot('scan', { problemText: '핵심 문제' }), memoEnabled: true, atiEnabled: true });
    const receipt = (await issued.json()) as { shareToken: string };
    const L1 = be.tables.ati_links[0].id as string;
    const api = `/api/integrations/ati/v1/links/${L1}/notes/problem/ink`;
    const pen = (id: string, x: number) => ({ id, tool: 'pen', color: '#111111', width: 3, points: [{ x, y: 100 }, { x: x + 80, y: 160 }], author: 'student' });
    expect((await signed(be, api, { mode: 'save', seq: 12, strokes: [pen('pen-a', 100), pen('pen-b', 300)] })).status).toBe(200);

    // ATIMATH deleted the run and, at the student's next press, makes it again under the same link id.
    be.atimath.respond = (call) =>
      call.action === 'baeumLinkUpsert'
        ? {
            status: 200,
            body: {
              data: {
                linkId: L1,
                runId: 'run-remade',
                activityId: 'act-2',
                participantId: 'part-9',
                entryUrl: 'https://atimath.app/mini/baeum/run-remade',
                dashboardUrl: 'https://atimath.app/mini/runs/run-remade/dashboard',
                slides: { problem: { screenId: 'screen-new', index: 0, created: true, dashboardUrl: 'https://atimath.app/mini/runs/run-remade/dashboard?view=student&screen=screen-new&student=part-9' } },
              },
            },
          }
        : undefined;
    const pressed = await call(be, `/api/public/receipts/${receipt.shareToken}/ati/open`, { method: 'POST', body: JSON.stringify({ item: 'problem' }) });
    expect(((await pressed.json()) as { url: string }).url).toContain('/mini/baeum/run-remade#');

    // The new run is empty and counts from 1 again, under the SAME link id.
    const opened = await signed(be, api, { mode: 'open', seq: 1, strokes: [] });
    const answer = (await opened.json()) as { strokes: Array<{ id: string }> };
    expect(answer.strokes.map((x) => x.id).sort()).toEqual(['pen-a', 'pen-b']);
    expect((await signed(be, api, { mode: 'save', seq: 2, strokes: answer.strokes })).status).toBe(200);
  });

  it('tells the teacher the truth when a receipt is issued for a lesson that is closed in ATIMATH', async () => {
    // Found by Codex on a real Worker: issuing the same problem again (no new slide) did not ask ATIMATH and
    // answered "ready", while the student would be told the lesson is closed.
    const closed = { status: 409, body: { error: { code: 'BAEUM_RUN_CLOSED', message: '닫힘' } } };
    const again = async (be: FakeBackend) => {
      const res = await issue(be, { caseId: CASE, stage: 'scan', snapshot: snapshot('scan', { problemText: '핵심 문제' }), memoEnabled: true, atiEnabled: true });
      expect(res.status).toBe(200); // the receipt itself is always issued
      return ((await res.json()) as { ati?: { status: string; reason?: string; message?: string } }).ati;
    };
    const closedNotice = { status: 'failed', reason: 'run_closed', message: 'ATIMATH에서 이 학생의 수업이 닫혀 있습니다. ATIMATH에서 수업을 다시 열면 학생이 ati 버튼으로 이어서 풀 수 있습니다.' };
    const upserts = (be: FakeBackend) => be.atimath.calls.filter((c) => c.action === 'baeumLinkUpsert').length;

    // 1. Closed there, and nobody has pressed ati since: we do not know yet. Issuing asks ATIMATH.
    const be = setup();
    expect(await again(be)).toEqual({ status: 'ready' });
    be.atimath.respond = (call) => (call.action === 'baeumLinkUpsert' ? closed : undefined);
    const asked = upserts(be);
    expect(await again(be)).toEqual(closedNotice);
    expect(upserts(be)).toBe(asked + 1);
    expect(be.tables.ati_links[0]).toMatchObject({ status: 'active', last_error: 'BAEUM_RUN_CLOSED' });

    // 2. ATIMATH cannot be asked right now: what we last knew stands (still closed), not "ready".
    be.atimath.respond = () => ({ status: 503, body: { error: { code: 'BUSY', message: 'busy' } } });
    expect(await again(be)).toEqual(closedNotice);
    const token = be.tables.receipts[0].share_token as string;
    const pressed = await call(be, `/api/public/receipts/${token}/ati/open`, { method: 'POST' });
    expect([pressed.status, ((await pressed.json()) as { reason?: string }).reason]).toEqual([409, 'run_closed']);

    // 3. The teacher reopens the lesson: issuing says ready again and the note of the closing is gone.
    be.atimath.respond = undefined;
    expect(await again(be)).toEqual({ status: 'ready' });
    expect(be.tables.ati_links[0]).toMatchObject({ status: 'active', last_error: null });
    expect(be.tables.ati_links).toHaveLength(1);

    // 4. A link not known to be closed keeps its stored address when ATIMATH cannot be asked.
    be.atimath.respond = () => ({ status: 503, body: { error: { code: 'BUSY', message: 'busy' } } });
    expect(await again(be)).toEqual({ status: 'ready' });
  });

  it('issues the receipt even when ATIMATH cannot be reached, and says so', async () => {
    const be = setup();
    be.atimath.respond = () => ({ status: 503, body: { error: { code: 'BUSY', message: 'busy' } } });
    const issued = await issue(be, { caseId: CASE, stage: 'scan', snapshot: snapshot('scan', { problemText: 'P' }), memoEnabled: true, atiEnabled: true });
    expect(issued.status).toBe(200);
    const receipt = (await issued.json()) as { shareToken: string; ati?: { status: string; reason?: string } };
    expect(receipt.ati).toMatchObject({ status: 'failed', reason: 'unavailable' });
    // The student still sees the button; pressing it makes the run once ATIMATH is back.
    expect(((await (await call(be, `/api/public/receipts/${receipt.shareToken}`)).json()) as { ati?: unknown }).ati).toEqual({ status: 'pending', items: ['problem'] });
    be.atimath.respond = undefined;
    const opened = await call(be, `/api/public/receipts/${receipt.shareToken}/ati/open`, { method: 'POST' });
    expect(opened.status).toBe(200);
    expect(be.tables.ati_links).toHaveLength(1);
    expect(be.tables.ati_links[0].status).toBe('active');
  });

  it('ignores the ATIMATH switch for a receipt with nothing to solve or a teacher who has not linked', async () => {
    const be = setup();
    const nothing = (await (await issue(be, { caseId: CASE, stage: 'feedback', snapshot: snapshot('feedback', {}), atiEnabled: true })).json()) as Record<string, unknown>;
    expect(nothing.ati).toBeUndefined();
    expect(be.tables.receipts[0]).toMatchObject({ ati_enabled: false, memo_enabled: false });
    be.tables.teacher_ati_settings[0].enabled = false;
    const unlinked = (await (await issue(be, { caseId: CASE, stage: 'scan', snapshot: snapshot('scan', { problemText: 'P' }), atiEnabled: true })).json()) as Record<string, unknown>;
    expect(unlinked.ati).toBeUndefined();
    expect(be.tables.receipts[1]).toMatchObject({ ati_enabled: false, memo_enabled: false });
    expect(be.atimath.calls).toHaveLength(0);
  });

  it('serves the teacher settings card', async () => {
    const be = setup();
    expect(await (await call(be, '/api/settings/ati', {}, true)).json()).toMatchObject({ available: true, enabled: true, defaultOn: true, canUseGoogle: true });
    expect((await call(be, '/api/settings/ati')).status).toBe(401);
    expect(await (await call(be, '/api/settings/ati/check', { method: 'POST', body: '{}' }, true)).json()).toMatchObject({ linked: true, mode: 'google' });
  });
});

describe('with the link off (how production runs until both sides are ready)', () => {
  it('has no ATIMATH routes and never asks the database for the new columns', async () => {
    const be = setup({ ATI_LINK_ENABLED: undefined });
    const issued = await issue(be, { caseId: CASE, stage: 'scan', snapshot: snapshot('scan', { problemText: 'P' }), memoEnabled: true, atiEnabled: true });
    expect(issued.status).toBe(200);
    const receipt = (await issued.json()) as { id: string; shareToken: string; ati?: unknown };
    expect(receipt.ati).toBeUndefined();
    const inserted = be.tables.receipts[0];
    expect(Object.keys(inserted)).not.toContain('teacher_ati');
    expect(inserted.ati_enabled).toBe(false); // the fake database default: the Worker did not send the column

    const pub = (await (await call(be, `/api/public/receipts/${receipt.shareToken}`)).json()) as Record<string, unknown>;
    expect(pub.ati).toBeUndefined();
    expect(pub.live).toBeTruthy();
    await call(be, '/api/receipts/submissions', {}, true);
    await call(be, `/api/receipts/${receipt.id}`, { method: 'PATCH', body: JSON.stringify({ shareEnabled: false }) }, true);

    // Not one request mentioned the columns or tables of migration 0010.
    const touched = be.requests.map((r) => decodeURIComponent(r.url)).filter((u) => /ati_enabled|ati_links|teacher_ati_settings/.test(u));
    expect(touched).toEqual([]);
    expect(be.atimath.calls).toHaveLength(0);

    expect((await call(be, `/api/public/receipts/${receipt.shareToken}/ati/open`, { method: 'POST' })).status).toBe(404);
    expect((await call(be, '/api/integrations/ati/v1/links/11111111-2222-4333-8444-555555555555/submissions', { method: 'POST', body: '{}' })).status).toBe(404);
    expect(await (await call(be, '/api/settings/ati', {}, true)).json()).toEqual({ available: false });
    expect((await call(be, '/api/settings/ati', { method: 'PUT', body: '{"enabled":true}' }, true)).status).toBe(404);
  });

  it('stays off when only the flag is set and the shared secret is missing', async () => {
    const be = setup({ ATI_BAEUM_LINK_SECRET: undefined });
    expect(await (await call(be, '/api/settings/ati', {}, true)).json()).toEqual({ available: false });
    expect((await call(be, '/api/integrations/ati/v1/links/11111111-2222-4333-8444-555555555555/submissions', { method: 'POST', body: '{}' })).status).toBe(404);
  });
});
