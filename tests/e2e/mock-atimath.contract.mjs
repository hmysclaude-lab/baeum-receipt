import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createAtiCallbacks, startMockAtimath } from '../../scripts/mock-atimath.mjs';
import { signAtiRequest, verifyAtiRequest } from '../../worker/ati/signature.ts';

const VECTOR_SECRET = 'test-secret-do-not-use-0123456789abcdef';
const TS = 1796900000;
const LINK = '11111111-2222-4333-8444-555555555555';
const GOOGLE = { mode: 'google', email: 'teacher@example.com' };
const VARIANT = 'variant:9f2c61d0a4b7e835';
const slide = noteKey => ({ noteKey, title: '핵심 문제', blocks: [{ kind: 'answer', format: 'text', prompt: '답' }] });

async function fixture(t) {
  const secret = randomBytes(32).toString('base64url');
  const key = 'atk1_' + randomBytes(32).toString('base64url');
  const mock = await startMockAtimath({ secret, linkKey: key });
  t.after(mock.close);
  const send = async (action, payload, modify) => {
    const body = JSON.stringify({ action, ...payload });
    const signed = await signAtiRequest(secret, { direction: 'baeum>atimath', target: 'POST ' + action, body });
    const headers = { 'Content-Type': 'application/json', ...signed };
    modify?.(headers);
    return fetch(mock.endpoint, { method: 'POST', headers, body });
  };
  return { mock, send, key };
}

test('published status vector accepts only its signed bytes and fresh timestamp', async t => {
  const mock = await startMockAtimath({ secret: VECTOR_SECRET });
  t.after(mock.close);
  const clock = t.mock.method(Date, 'now', () => TS * 1000);
  const body = '{"action":"baeumLinkStatus","teacher":{"mode":"google","email":"teacher@example.com"}}';
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'X-Ati-Link-Timestamp': String(TS),
    'X-Ati-Link-Signature': 'v1=4942525dd4eb766bfe6ea6b3ef87b5bb9c21c48b8e5cdbcb7719e8ddd4e24fa6' };
  const post = body => fetch(mock.endpoint, { method: 'POST', body, headers });
  assert.equal((await post(body)).status, 200);
  const changed = await post(body + '\n');
  assert.equal(changed.status, 401);
  assert.equal((await changed.json()).error.code, 'BAEUM_AUTH');
  clock.mock.mockImplementation(() => (TS + 301) * 1000);
  assert.equal((await post(body)).status, 401);
});

test('teacher identity, provider readiness, consent version and key rotation', async t => {
  const { mock, send, key } = await fixture(t);
  const check = teacher => send('baeumLinkStatus', { teacher });
  const keyOwner = { mode: 'key', key };
  assert.deepEqual((await (await check(GOOGLE)).json()).data.consent, { ...mock.fixture.consent, required: true });
  assert.equal((await (await check(keyOwner)).json()).data.consent.required, false);
  mock.fixture.consent.version = 'next';
  assert.equal((await (await check(keyOwner)).json()).data.consent.required, true);
  mock.fixture.keyHash = undefined;
  assert.equal((await (await check(keyOwner)).json()).error.code, 'BAEUM_NO_TEACHER');
  mock.fixture.teacherReady = false;
  assert.equal((await (await check(GOOGLE)).json()).error.code, 'BAEUM_TEACHER_NOT_READY');
  mock.fixture.enabled = false;
  assert.equal((await check(GOOGLE)).status, 503);
});

test('upsert adds only new slides, keeps IDs and rejects a changed token or closed run', async t => {
  const { mock, send } = await fixture(t);
  const link = { id: LINK, title: '덧셈', student: { alias: '7번', number: '' }, studentToken: randomBytes(32).toString('hex'),
    expiresAt: '2027-01-10T01:23:00Z', slides: [slide('problem')] };
  const consent = { confirmed: true, version: mock.fixture.consent.version, at: new Date().toISOString() };
  const upsert = (link, consent) => send('baeumLinkUpsert', { link, teacher: GOOGLE, consent });
  assert.equal((await (await upsert(link)).json()).error.code, 'BAEUM_CONSENT_REQUIRED');
  assert.equal((await (await upsert(link, { ...consent, version: 'old' })).json()).error.code, 'BAEUM_CONSENT_STALE');
  const first = (await (await upsert(link, consent)).json()).data;
  const second = (await (await upsert({ ...link, slides: [{ ...slide('problem'), title: '수정' }, slide(VARIANT)] }, consent)).json()).data;
  assert.equal(second.runId, first.runId);
  assert.equal(second.slides.problem.created, false);
  assert.equal(second.slides.problem.screenId, first.slides.problem.screenId);
  assert.equal(second.slides[VARIANT].index, 1);
  assert.equal(mock.runs.get(LINK).slides.get('problem').content.title, '핵심 문제');
  assert.equal((await upsert({ ...link, studentToken: randomBytes(32).toString('hex') }, consent)).status, 400);
  const close = () => send('baeumLinkClose', { linkId: LINK, reason: 'revoked' });
  assert.deepEqual((await (await close()).json()).data, { closed: true });
  assert.equal((await close()).status, 200);
  assert.equal((await (await upsert(link, consent)).json()).error.code, 'BAEUM_LINK_CLOSED');
});

test('HTTP envelope enforces JSON, byte limit and server-only headers', async t => {
  const { mock, send } = await fixture(t);
  for (const [body, contentType, expected] of [
    ['{}', 'text/plain', 415], ['x'.repeat(1024 * 1024 + 1), 'application/json', 413],
  ]) {
    assert.equal((await fetch(mock.endpoint, { method: 'POST', headers: { 'Content-Type': contentType }, body })).status, expected);
  }
  assert.equal((await send('baeumLinkStatus', { teacher: GOOGLE }, h => { h.Origin = 'http://127.0.0.1'; })).status, 403);
});

test('reverse callbacks match the submission vector and acknowledge the exact note on encoded paths', async t => {
  t.mock.method(Date, 'now', () => TS * 1000);
  const requests = [];
  const here = { id: 'br1', tool: 'pen', color: '#123456', width: 3, author: 'student', points: [{ x: 10, y: 20 }] };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const payload = JSON.parse(body);
    const signature = req.headers['x-ati-link-signature'];
    const valid = await verifyAtiRequest(VECTOR_SECRET, { direction: 'atimath>baeum', target: 'POST ' + req.url, body,
      timestampHeader: req.headers['x-ati-link-timestamp'], signatureHeader: signature, now: TS });
    requests.push({ path: req.url, payload, signature, valid });
    res.writeHead(valid ? 200 : 401, { 'Content-Type': 'application/json' });
    const reply = payload.mode === 'open' ? { rev: 1, pending: 1, strokes: [{ ...here, t0: 123, t1: 456 }] } : { ok: true };
    res.end(JSON.stringify(reply));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const calls = createAtiCallbacks({ workerOrigin: 'http://127.0.0.1:' + server.address().port, secret: VECTOR_SECRET });
  const submission = { eventId: 'evt_1', noteKey: 'problem', attempt: 1, submittedAt: '2026-12-10T10:00:00.000Z', answer: { text: '3' } };
  assert.equal((await calls.submit(LINK, submission)).status, 200);
  assert.equal(requests[0].signature, 'v1=043efef56eece4f5960953b5dd11b74b65e9c50bb553f0e3f728dbfc82de0401');
  const { confirmed } = await calls.openAndConfirm(LINK, VARIANT, { seq: 1, strokes: [] });
  assert.deepEqual(confirmed, [here]);
  assert.deepEqual(requests.slice(1).map(r => [r.payload.mode, r.payload.seq, r.valid]), [['open', 1, true], ['save', 2, true]]);
  assert.equal(requests[2].path, '/api/integrations/ati/v1/links/' + LINK + '/notes/variant%3A9f2c61d0a4b7e835/ink');
  assert.deepEqual(requests[2].payload.strokes, [here]);
  assert.throws(() => createAtiCallbacks({ workerOrigin: 'https://re.atimath.app', secret: VECTOR_SECRET }));
});

