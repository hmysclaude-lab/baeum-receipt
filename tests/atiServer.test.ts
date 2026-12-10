import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../worker/auth.ts';
import { ATI_DEFAULT_ENDPOINT, atiEnabled, atiEndpoint, atiText, type AtiWorkerEnv } from '../worker/ati/config.ts';
import { AtiError, atiLinkStatus } from '../worker/ati/client.ts';
import { atiEntryUrl, ensureAtiLink, closeAtiLinkIfUnused, type AtiReceiptRow } from '../worker/ati/links.ts';
import { maskLinkKey, newStudentToken, openAtiSecret, sealAtiSecret } from '../worker/ati/secretBox.ts';
import { signAtiRequest, sha256Hex } from '../worker/ati/signature.ts';
import { buildAtiSlides, type AtiSourceReceipt } from '../worker/ati/slides.ts';
import { handleAtiIntegrationRoute, handleAtiSettingsRoute, handlePublicAtiOpen, loadAtiDashboardLookup, publicAtiInfo } from '../worker/routes/ati.ts';
import { buildRoomMeta } from '../worker/routes/live.ts';
import { PROMPT_FIGURE_EXEMPLAR } from '../worker/ai/prompts.ts';
import { gateFigure } from '../src/lib/figure/gate.ts';
import { LINK_SECRET, addGoogleTeacher, addMagicLinkTeacher, makeBackend, type FakeBackend } from './helpers/fakeBackend.ts';

/** 배움잇다 ↔ ATIMATH 탐구 연동: server side (docs/integration/ATI-BAEUM-LINK-v1.md). */

afterEach(() => vi.restoreAllMocks());

const TEACHER = 'aaaaaaaa-1111-4222-8333-444444444444';
const CASE = 'cccccccc-1111-4222-8333-444444444444';
const later = new Date(Date.now() + 7 * 86_400_000).toISOString();
const KEY = `atk1_${'A'.repeat(43)}`;
/** A real figure (the prompt exemplar passes the gate), as a receipt snapshot stores it. */
const figure = PROMPT_FIGURE_EXEMPLAR as unknown as Record<string, unknown>;

let serial = 0;
function receipt(stage: string, snapshot: Record<string, unknown>, extra: Partial<AtiReceiptRow> = {}): AtiReceiptRow {
  serial += 1;
  const n = String(serial).padStart(12, '0');
  return {
    id: `11111111-0000-4000-8000-${n}`,
    teacher_id: TEACHER,
    case_id: CASE,
    live_scope: 'case',
    expires_at: later,
    share_enabled: true,
    memo_enabled: true,
    reveal_answers: false,
    answer_key: null,
    snapshot: { stage, studentLabel: '7번', unitLabel: '일차방정식의 활용', ...snapshot },
    stage,
    created_at: new Date(Date.UTC(2026, 11, 10, 1, serial)).toISOString(),
    share_token: ['K7M4P9', 'Q8R5T2', 'W9X6Y3', 'Z2A7B4', 'C3D8E5', 'F4G9H6'][serial % 6],
    student_label: '7번',
    unit_label: '일차방정식의 활용',
    ati_enabled: true,
    ...extra,
  } as AtiReceiptRow;
}
const mcKey = { reconstructed: { responseKind: 'multiple-choice', choiceId: 'c2', canonical: 'ANSWER_SECRET', choices: [] } } as unknown as AtiReceiptRow['answer_key'];
const variant = (prompt: string, extra: Record<string, unknown> = {}) => ({ reconstructedItem: { title: '재구성 1', prompt, choices: [{ id: 'c1', text: '$1:2$' }, { id: 'c2', text: '$1:3$' }], hint: '비를 세워 보세요.', figure, ...extra } });
const source = (r: AtiReceiptRow): AtiSourceReceipt => ({ id: r.id, createdAt: r.created_at, snapshot: r.snapshot, answerKey: r.answer_key, notes: buildRoomMeta(r).notes ?? {} });

function setup(opts: { google?: boolean; settings?: Record<string, unknown> | null } = {}): FakeBackend {
  const be = makeBackend();
  if (opts.google === false) addMagicLinkTeacher(be, TEACHER, 't@example.com');
  else addGoogleTeacher(be, TEACHER, 't@example.com');
  if (opts.settings !== null) {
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
      ...opts.settings,
    });
  }
  return be;
}
const env = (be: FakeBackend) => be.env as AtiWorkerEnv;
const upserts = (be: FakeBackend) => be.atimath.calls.filter((c) => c.action === 'baeumLinkUpsert');

describe('feature switch and endpoint', () => {
  it('is on only with the flag and a real secret', () => {
    expect(atiEnabled({ ATI_LINK_ENABLED: '1', ATI_BAEUM_LINK_SECRET: LINK_SECRET } as AtiWorkerEnv)).toBe(true);
    expect(atiEnabled({ ATI_LINK_ENABLED: '1' } as AtiWorkerEnv)).toBe(false);
    expect(atiEnabled({ ATI_LINK_ENABLED: '1', ATI_BAEUM_LINK_SECRET: 'short' } as AtiWorkerEnv)).toBe(false);
    expect(atiEnabled({ ATI_LINK_ENABLED: 'true', ATI_BAEUM_LINK_SECRET: LINK_SECRET } as AtiWorkerEnv)).toBe(false);
    expect(atiEnabled({ ATI_BAEUM_LINK_SECRET: LINK_SECRET } as AtiWorkerEnv)).toBe(false);
  });

  it('never calls a non-https endpoint in production', () => {
    expect(atiEndpoint({} as AtiWorkerEnv)).toBe(ATI_DEFAULT_ENDPOINT);
    expect(atiEndpoint({ ATI_LINK_ENDPOINT: 'http://evil.example/x', APP_ENV: 'production' } as AtiWorkerEnv)).toBe(ATI_DEFAULT_ENDPOINT);
    expect(atiEndpoint({ ATI_LINK_ENDPOINT: 'http://127.0.0.1:54321/functions/v1/mini-classroom', APP_ENV: 'production' } as AtiWorkerEnv)).toBe(ATI_DEFAULT_ENDPOINT);
    expect(atiEndpoint({ ATI_LINK_ENDPOINT: 'http://127.0.0.1:54321/functions/v1/mini-classroom' } as AtiWorkerEnv)).toBe('http://127.0.0.1:54321/functions/v1/mini-classroom');
    expect(atiEndpoint({ ATI_LINK_ENDPOINT: 'not a url' } as AtiWorkerEnv)).toBe(ATI_DEFAULT_ENDPOINT);
  });
});

describe('secrets at rest', () => {
  it('seals and opens only for the same purpose and owner', async () => {
    const sealed = await sealAtiSecret(KEY, 'unit-test-key-encryption-secret', 'link-key', TEACHER);
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain(KEY.slice(5, 20));
    expect(await openAtiSecret(sealed, 'unit-test-key-encryption-secret', 'link-key', TEACHER)).toBe(KEY);
    expect(await openAtiSecret(sealed, 'unit-test-key-encryption-secret', 'student-token', TEACHER)).toBeNull();
    expect(await openAtiSecret(sealed, 'unit-test-key-encryption-secret', 'link-key', 'someone-else')).toBeNull();
    expect(await openAtiSecret(sealed, 'another-master-secret-0000', 'link-key', TEACHER)).toBeNull();
    expect(await openAtiSecret(`${sealed.slice(0, -2)}AA`, 'unit-test-key-encryption-secret', 'link-key', TEACHER)).toBeNull();
    expect(await openAtiSecret(null, 'unit-test-key-encryption-secret', 'link-key', TEACHER)).toBeNull();
    await expect(sealAtiSecret(KEY, undefined, 'link-key', TEACHER)).rejects.toThrow();
    // Two seals of the same value differ (random nonce).
    expect(await sealAtiSecret(KEY, 'unit-test-key-encryption-secret', 'link-key', TEACHER)).not.toBe(sealed);
  });

  it('makes student tokens in the form ATIMATH accepts, hashed the agreed way', async () => {
    const t = newStudentToken();
    expect(t).toMatch(/^[0-9a-f]{64}$/);
    expect(newStudentToken()).not.toBe(t);
    // Contract §4-2 vector: SHA-256 of the 64-character string, not of 32 bytes.
    expect(await sha256Hex('0123456789abcdef'.repeat(4))).toBe('a8ae6e6ee929abea3afcfc5258c8ccd6f85273e0d4626d26c7279f3250f77c8e');
    expect(maskLinkKey(KEY)).toBe('atk1_••••AAAA');
  });
});

describe('receipt problems → slides', () => {
  it('makes one slide per note, core problem first, and never sends an answer', () => {
    const s = receipt('scan', { problemText: '방정식 $2x+3=11$ 을 풀어라.' });
    const e = receipt('express', { problemText: '고쳐 쓴 문제(무시됨)' });
    const r1 = receipt('reflect', variant('변형 1'), { answer_key: mcKey });
    const r2 = receipt('reflect', variant('변형 2', { choices: undefined, figure: null, figureText: '삼각형 ABC' }), {
      answer_key: { reconstructed: { responseKind: 'math-input', canonical: 'ANSWER_SECRET' } } as unknown as AtiReceiptRow['answer_key'],
    });
    const { slides, omitted } = buildAtiSlides([r2, r1, e, s].map(source));
    expect(omitted).toEqual([]);
    expect(slides.map((x) => x.noteKey)).toEqual(['problem', buildRoomMeta(r1).notes?.reconstructed, buildRoomMeta(r2).notes?.reconstructed]);
    expect(slides[0]).toEqual({
      noteKey: 'problem',
      title: '핵심 문제',
      blocks: [{ kind: 'text', content: '방정식 $2x+3=11$ 을 풀어라.' }, { kind: 'answer', format: 'text', prompt: '답' }],
    });
    expect(slides[1].blocks.map((b) => b.kind)).toEqual(['text', 'figure', 'choices']);
    expect(slides[1].blocks[2]).toEqual({ kind: 'choices', choices: [{ id: 'c1', text: '$1:2$' }, { id: 'c2', text: '$1:3$' }] });
    expect(slides[1].hint).toBe('비를 세워 보세요.');
    expect(slides[2].blocks).toEqual([{ kind: 'text', content: '변형 2' }, { kind: 'text', content: '삼각형 ABC' }, { kind: 'answer', format: 'math', prompt: '답' }]);
    const wire = JSON.stringify(slides);
    expect(wire).not.toContain('ANSWER_SECRET');
    expect(wire).not.toMatch(/canonical|choiceId|answerKey|acceptable/);
  });

  it('writes choices ATIMATH cannot take as text with a typed answer, and essays get a long box', () => {
    const odd = receipt('reflect', variant('보기 id가 맞지 않음', { choices: [{ id: '_1', text: '가' }, { id: '_2', text: '나' }], figure: null }), { answer_key: mcKey });
    const one = receipt('reflect', variant('보기가 하나', { choices: [{ id: 'a', text: '가' }], figure: null }), { answer_key: mcKey });
    const essay = receipt('reflect', variant('설명하시오', { choices: undefined, figure: null }), {
      answer_key: { reconstructed: { responseKind: 'essay', canonical: '' } } as unknown as AtiReceiptRow['answer_key'],
    });
    const { slides } = buildAtiSlides([odd, one, essay].map(source));
    expect(slides[0].blocks.slice(1)).toEqual([{ kind: 'text', content: '① 가\n② 나' }, { kind: 'answer', format: 'text', prompt: '답' }]);
    expect(slides[1].blocks.slice(1)).toEqual([{ kind: 'text', content: '① 가' }, { kind: 'answer', format: 'text', prompt: '답' }]);
    expect(slides[2].blocks.at(-1)).toEqual({ kind: 'answer', format: 'essay', prompt: '풀이와 답' });
  });

  it('keeps slides ATIMATH already has and leaves out what does not fit in 20', () => {
    const s = receipt('scan', { problemText: 'P' });
    const many = Array.from({ length: 22 }, (_, i) => receipt('reflect', variant(`변형 ${i}`, { figure: null })));
    const keys = many.map((r) => buildRoomMeta(r).notes?.reconstructed as string);
    const first = buildAtiSlides([s, ...many].map(source));
    expect(first.slides).toHaveLength(20);
    expect(first.slides[0].noteKey).toBe('problem');
    expect(first.omitted).toEqual(keys.slice(19));
    // The newest one is already in ATIMATH: it keeps its place, an older unsent one is left out instead.
    const second = buildAtiSlides([s, ...many].map(source), ['problem', keys[21]]);
    expect(second.slides.map((x) => x.noteKey)).toContain(keys[21]);
    expect(second.omitted).toEqual([keys[18], keys[19], keys[20]]);
  });

  it('sends a figure only in the form both apps parse, and drops one that would make ATIMATH refuse the request', () => {
    const good = receipt('reflect', variant('그림 있음'));
    const sent = buildAtiSlides([source(good)]).slides[0].blocks.find((b) => b.kind === 'figure');
    const gated = gateFigure(figure);
    expect(gated.ok).toBe(true);
    expect(sent).toEqual({ kind: 'figure', spec: gated.ok ? gated.spec : null, alt: '문제 그림' });
    expect(gateFigure((sent as { spec: unknown }).spec).ok).toBe(true); // what goes out parses again unchanged
    // ATIMATH refuses the whole request on a key the spec does not know: such a figure stays here.
    const odd = receipt('reflect', variant('그림에 모르는 키', { figure: { ...figure, schema: 'ati-figure/1' }, figureText: '그림 설명' }));
    expect(buildAtiSlides([source(odd)]).slides[0].blocks.map((b) => b.kind)).toEqual(['text', 'text', 'choices']);
    const junk = receipt('reflect', variant('그림이 아님', { figure: { hello: 'world' } }));
    expect(buildAtiSlides([source(junk)]).slides[0].blocks.map((b) => b.kind)).toEqual(['text', 'choices']);
  });

  it('skips receipts with nothing to solve', () => {
    expect(buildAtiSlides([source(receipt('feedback', { strategies: [] }))]).slides).toEqual([]);
  });

  it('cleans every text before it leaves: no control characters or broken pairs, emoji and math letters kept', () => {
    expect(atiText('다음을\u0007 구하\u0000시오\u007F', 100)).toBe('다음을 구하시오');
    expect(atiText('줄\n바꿈\t탭', 100)).toBe('줄\n바꿈\t탭');
    expect(atiText('😀 𝑥 + 2 = 5', 100)).toBe('😀 𝑥 + 2 = 5');
    expect(atiText('반쪽\uD83D 문자', 100)).toBe('반쪽 문자'); // half of a pair
    expect(atiText('ab😀', 3)).toBe('ab'); // the cut fell inside the emoji: no orphan half is sent
    expect(atiText('ab😀', 4)).toBe('ab😀');
    expect(atiText(42, 10)).toBe('');
    // ATIMATH refuses a whole link over one such character, so slides are built from cleaned text.
    const r = receipt('scan', { problemText: '😀 다음을\u0007 구하시오: 𝑥 + 2 = 5' });
    expect(buildAtiSlides([source(r)]).slides[0].blocks[0]).toEqual({ kind: 'text', content: '😀 다음을 구하시오: 𝑥 + 2 = 5' });
  });
});

describe('calls to ATIMATH', () => {
  it('sends exactly the signed bytes as JSON, with no credentials of ours', async () => {
    const be = setup();
    const status = await atiLinkStatus(env(be), { mode: 'google', email: 't@example.com' });
    expect(status).toEqual({ linked: true, teacher: { displayName: '김교사' }, consent: { required: true, version: '2026-12-10', text: expect.any(String) } });
    const call = be.atimath.calls[0];
    expect(call.signed).toBe(true);
    expect(call.headers['content-type']).toBe('application/json');
    expect(Object.keys(call.headers).sort()).toEqual(['content-type', 'x-ati-link-signature', 'x-ati-link-timestamp']);
    expect(call.body).toEqual({ action: 'baeumLinkStatus', teacher: { mode: 'google', email: 't@example.com' } });
    // workerd throws "Invalid redirect value" for anything but "follow" or "manual" before the request leaves
    // (found by Codex on a real local Worker: 'error' made every call fail as unreachable).
    expect(call.redirect).toBe('manual');
  });

  it('never follows a redirect with the signed body: it is refused as a setting problem', async () => {
    const be = setup();
    be.atimath.respond = () => ({ status: 302, body: null });
    const err = (await atiLinkStatus(env(be), { mode: 'key', key: KEY }).catch((e) => e)) as AtiError;
    expect([err.code, err.status, err.retryable]).toEqual(['ATI_REDIRECTED', 502, false]);
    expect(be.atimath.calls).toHaveLength(1); // one request, nothing sent on to the redirect target
  });

  it('turns ATIMATH refusals into typed errors and knows which are worth retrying', async () => {
    const be = setup();
    be.atimath.respond = () => ({ status: 403, body: { error: { code: 'BAEUM_NO_TEACHER', message: '교사를 찾지 못했습니다.' } } });
    const no = await atiLinkStatus(env(be), { mode: 'key', key: KEY }).catch((e) => e as AtiError);
    expect(no).toBeInstanceOf(AtiError);
    expect([(no as AtiError).code, (no as AtiError).status, (no as AtiError).retryable]).toEqual(['BAEUM_NO_TEACHER', 403, false]);
    be.atimath.respond = () => ({ status: 503, body: { error: { code: 'BUSY', message: 'busy' } } });
    expect(((await atiLinkStatus(env(be), { mode: 'key', key: KEY }).catch((e) => e)) as AtiError).retryable).toBe(true);
    be.atimath.respond = () => ({ status: 200, body: { nothing: true } });
    expect(((await atiLinkStatus(env(be), { mode: 'key', key: KEY }).catch((e) => e)) as AtiError).code).toBe('ATI_BAD_RESPONSE');
    // Without a secret nothing is sent at all.
    const before = be.atimath.calls.length;
    const off = await atiLinkStatus({ ...env(be), ATI_BAEUM_LINK_SECRET: undefined } as AtiWorkerEnv, { mode: 'key', key: KEY }).catch((e) => e as AtiError);
    expect((off as AtiError).code).toBe('ATI_NOT_CONFIGURED');
    expect(be.atimath.calls.length).toBe(before);
  });
});

describe('one ATIMATH run per student case', () => {
  it('creates the run once, adds a slide when a new problem is issued, and builds the student address', async () => {
    const be = setup();
    const s = receipt('scan', { problemText: '핵심 문제' });
    be.tables.receipts.push(s);
    const first = await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(upserts(be)).toHaveLength(1);
    const sent = upserts(be)[0].body as { teacher: unknown; consent: unknown; link: Record<string, unknown> };
    expect(sent.teacher).toEqual({ mode: 'google', email: 't@example.com' });
    expect(sent.consent).toEqual({ confirmed: true, version: '2026-12-10', at: '2026-12-10T00:00:00.000Z' });
    expect(sent.link).toMatchObject({ id: first.link.id, title: '일차방정식의 활용', student: { alias: '7번', number: '' }, expiresAt: later });
    expect(sent.link.studentToken).toMatch(/^[0-9a-f]{64}$/);
    expect((sent.link.slides as unknown[]).length).toBe(1);

    // Stored: active, run ids, and the token only in sealed form.
    const stored = be.tables.ati_links[0];
    expect(stored).toMatchObject({ status: 'active', case_id: CASE, receipt_id: null, am_run_id: `run-${first.link.id.slice(0, 8)}`, last_error: null });
    expect(JSON.stringify(stored)).not.toContain(String(sent.link.studentToken));

    // Asking again costs no ATIMATH call.
    const again = await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    expect(again.ok && again.link.id).toBe(first.link.id);
    expect(upserts(be)).toHaveLength(1);

    // A reconstructed problem is issued later: same link, same token, both slides sent, existing one first.
    const r = receipt('reflect', variant('변형 1'), { answer_key: mcKey });
    be.tables.receipts.push(r);
    const grown = await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    expect(upserts(be)).toHaveLength(2);
    const second = upserts(be)[1].body as { link: { id: string; studentToken: string; slides: Array<{ noteKey: string }> } };
    expect(second.link.id).toBe(first.link.id);
    expect(second.link.studentToken).toBe(sent.link.studentToken);
    const variantKey = buildRoomMeta(r).notes?.reconstructed as string;
    expect(second.link.slides.map((x) => x.noteKey)).toEqual(['problem', variantKey]);
    if (!grown.ok) throw new Error('expected ok');

    const url = atiEntryUrl(grown.link, grown.token, variantKey, r.share_token) as string;
    const [base, frag] = url.split('#');
    expect(base).toBe(`https://atimath.app/mini/baeum/run-${first.link.id.slice(0, 8)}`);
    expect(Object.fromEntries(new URLSearchParams(frag))).toEqual({ t: sent.link.studentToken, s: 'screen-1', c: r.share_token });
    expect(atiEntryUrl(grown.link, grown.token, 'variant:0000000000000000', r.share_token)).toBeNull();
    // An old 32-hex receipt token is not a code ATIMATH may link back to.
    expect(atiEntryUrl(grown.link, grown.token, 'problem', 'a'.repeat(32))).not.toContain('&c=');
  });

  it('uses the link key when one is stored, and needs no consent from us then', async () => {
    const be = setup({ google: false, settings: { link_key_sealed: await sealAtiSecret(KEY, 'unit-test-key-encryption-secret', 'link-key', TEACHER), consent_version: null, consent_at: null } });
    be.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    const res = await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    expect(res.ok).toBe(true);
    const sent = upserts(be)[0].body as Record<string, unknown>;
    expect(sent.teacher).toEqual({ mode: 'key', key: KEY });
    expect('consent' in sent).toBe(false);
  });

  it('does not let an older confirmation stored here stand in the way of a link key', async () => {
    // The teacher confirmed an old text by Google once, ATIMATH has since raised its version, and the teacher
    // now uses a key issued (and confirmed) there.
    const be = setup({ google: false, settings: { link_key_sealed: await sealAtiSecret(KEY, 'unit-test-key-encryption-secret', 'link-key', TEACHER), consent_version: '2026-01-01', consent_at: '2026-01-02T00:00:00.000Z' } });
    be.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    be.atimath.respond = (call) =>
      call.action === 'baeumLinkUpsert' && call.body.consent ? { status: 409, body: { error: { code: 'BAEUM_CONSENT_STALE', message: 'stale' } } } : undefined;
    const res = await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    expect(res.ok).toBe(true);
    expect(upserts(be).map((c) => 'consent' in c.body)).toEqual([true, false]);
    // A Google-matched teacher has no such way round: they must confirm again.
    const google = setup({ settings: { consent_version: '2026-01-01' } });
    google.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    google.atimath.respond = (call) => (call.action === 'baeumLinkUpsert' ? { status: 409, body: { error: { code: 'BAEUM_CONSENT_STALE', message: 'stale' } } } : undefined);
    expect(await ensureAtiLink(env(google), TEACHER, { caseId: CASE })).toMatchObject({ ok: false, reason: 'consent' });
    expect(upserts(google)).toHaveLength(1);
  });

  it('says why it cannot: off, nothing to solve, no account, consent, ATIMATH not ready or unreachable', async () => {
    const off = setup({ settings: { enabled: false } });
    off.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    expect(await ensureAtiLink(env(off), TEACHER, { caseId: CASE })).toMatchObject({ ok: false, reason: 'off' });
    expect(off.atimath.calls).toHaveLength(0);

    const empty = setup();
    expect(await ensureAtiLink(env(empty), TEACHER, { caseId: CASE })).toMatchObject({ ok: false, reason: 'no_receipts' });

    const magic = setup({ google: false });
    magic.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    expect(await ensureAtiLink(env(magic), TEACHER, { caseId: CASE })).toMatchObject({ ok: false, reason: 'no_account' });
    expect(magic.atimath.calls).toHaveLength(0); // an unverified e-mail is never asserted to ATIMATH

    const noConsent = setup({ settings: { consent_version: null, consent_at: null } });
    noConsent.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    expect(await ensureAtiLink(env(noConsent), TEACHER, { caseId: CASE })).toMatchObject({ ok: false, reason: 'consent' });

    const stale = setup();
    stale.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    stale.atimath.respond = () => ({ status: 409, body: { error: { code: 'BAEUM_CONSENT_STALE', message: 'stale' } } });
    expect(await ensureAtiLink(env(stale), TEACHER, { caseId: CASE })).toMatchObject({ ok: false, reason: 'consent' });
    expect(stale.tables.ati_links[0]).toMatchObject({ status: 'pending', last_error: 'BAEUM_CONSENT_STALE' });

    const notReady = setup();
    notReady.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    notReady.atimath.respond = () => ({ status: 409, body: { error: { code: 'BAEUM_TEACHER_NOT_READY', message: 'ATIMATH에서 학교 이용약정을 먼저 확인해 주세요.' } } });
    expect(await ensureAtiLink(env(notReady), TEACHER, { caseId: CASE })).toEqual({ ok: false, reason: 'not_ready', message: 'ATIMATH에서 학교 이용약정을 먼저 확인해 주세요.' });

    const down = setup();
    down.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    down.atimath.respond = () => ({ status: 503, body: { error: { code: 'BUSY', message: 'busy' } } });
    expect(await ensureAtiLink(env(down), TEACHER, { caseId: CASE })).toMatchObject({ ok: false, reason: 'unavailable' });
    // The pending link is reused when ATIMATH is back: same id, so nothing is created twice there.
    down.atimath.respond = undefined;
    const back = await ensureAtiLink(env(down), TEACHER, { caseId: CASE });
    expect(back.ok && back.link.id).toBe(down.tables.ati_links[0].id);
    expect(down.tables.ati_links).toHaveLength(1);
  });

  it('starts a fresh link when ATIMATH has closed the old run', async () => {
    const be = setup();
    be.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    let closedOnce = false;
    be.atimath.respond = (call) => {
      if (call.action !== 'baeumLinkUpsert' || closedOnce) return undefined;
      closedOnce = true;
      return { status: 409, body: { error: { code: 'BAEUM_LINK_CLOSED', message: 'closed' } } };
    };
    const res = await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    expect(res.ok).toBe(true);
    expect(be.tables.ati_links.map((l) => l.status)).toEqual(['closed', 'active']);
    expect(be.tables.ati_links[0].id).not.toBe(be.tables.ati_links[1].id);
  });

  it('closes the link once no receipt of the unit is active, and tells ATIMATH', async () => {
    const be = setup();
    const s = receipt('scan', { problemText: 'P' });
    be.tables.receipts.push(s);
    await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    expect(await closeAtiLinkIfUnused(env(be), { caseId: CASE }, 'revoked')).toBe(false); // still shared
    s.share_enabled = false;
    expect(await closeAtiLinkIfUnused(env(be), { caseId: CASE }, 'revoked')).toBe(true);
    expect(be.tables.ati_links[0]).toMatchObject({ status: 'closed', last_error: null });
    expect(be.atimath.calls.at(-1)).toMatchObject({ action: 'baeumLinkClose', body: { linkId: be.tables.ati_links[0].id, reason: 'revoked' } });
    // A receipt issued later gets a new run.
    be.tables.receipts.push(receipt('express', { problemText: 'P' }));
    const next = await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    expect(next.ok && next.link.id).not.toBe(be.tables.ati_links[0].id);
  });

  it('keeps a receipt without a case in its own run', async () => {
    const be = setup();
    const solo = receipt('reflect', variant('혼자'), { case_id: null, live_scope: 'receipt' });
    be.tables.receipts.push(solo);
    const res = await ensureAtiLink(env(be), TEACHER, { receiptId: solo.id });
    expect(res.ok).toBe(true);
    expect(be.tables.ati_links[0]).toMatchObject({ case_id: null, receipt_id: solo.id });
    expect((upserts(be)[0].body as { link: { slides: Array<{ noteKey: string }> } }).link.slides.map((x) => x.noteKey)).toEqual(['reconstructed']);
  });
});

describe('student: the ati button', () => {
  const open = (be: FakeBackend, token: string, body?: unknown) =>
    handlePublicAtiOpen(new Request(`https://re.atimath.app/api/public/receipts/${token}/ati/open`, { method: 'POST', body: body ? JSON.stringify(body) : undefined }), env(be), token);

  it('gives the holder of the receipt link the ATIMATH address of that receipt’s slide', async () => {
    const be = setup();
    const s = receipt('scan', { problemText: 'P' });
    const r = receipt('reflect', variant('변형 1'));
    be.tables.receipts.push(s, r);
    expect(await publicAtiInfo(env(be), r)).toEqual({ status: 'pending', items: ['reconstructed'] });
    const res = await open(be, r.share_token);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    const { url } = (await res.json()) as { url: string };
    expect(new URLSearchParams(url.split('#')[1]).get('s')).toBe('screen-1'); // the reconstructed slide, not the first
    expect(new URLSearchParams(url.split('#')[1]).get('c')).toBe(r.share_token);
    expect(await publicAtiInfo(env(be), r)).toEqual({ status: 'ready', items: ['reconstructed'] });
    // The S receipt of the same student lands on the core problem of the same run.
    const sUrl = ((await (await open(be, s.share_token, { item: 'problem' })).json()) as { url: string }).url;
    expect(sUrl.split('#')[0]).toBe(url.split('#')[0]);
    expect(new URLSearchParams(sUrl.split('#')[1]).get('s')).toBe('screen-0');
    // The first press made the run; the second only asked ATIMATH whether it is still there, and wrote nothing.
    expect(upserts(be)).toHaveLength(2);
    expect(be.requests.filter((q) => q.method === 'PATCH' && q.url.includes('/ati_links')).length).toBe(1);
  });

  it('asks ATIMATH at every press: a link closed there is replaced, a run made again there is followed', async () => {
    const be = setup();
    const s = receipt('scan', { problemText: 'P' });
    be.tables.receipts.push(s);
    await ensureAtiLink(env(be), TEACHER, { caseId: CASE }); // made when the receipt was issued
    const L1 = be.tables.ati_links[0].id as string;
    const press = async () => {
      const res = await open(be, s.share_token);
      return { status: res.status, url: ((await res.json()) as { url?: string }).url ?? '' };
    };
    const first = await press();
    expect(first.url).toContain(`/mini/baeum/run-${L1.slice(0, 8)}#`);

    // ATIMATH deleted the run (school archived, end of the school year) and makes it again under the same link:
    // new run, new participant, new screens. The address and every slide we hold are replaced.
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
    const second = await press();
    expect(second.url).toMatch(/^https:\/\/atimath\.app\/mini\/baeum\/run-remade#t=[0-9a-f]{64}&s=screen-new&c=/);
    expect(be.tables.ati_links[0]).toMatchObject({ id: L1, status: 'active', am_run_id: 'run-remade', am_participant_id: 'part-9', slides: { problem: { screenId: 'screen-new' } } });

    // The run no longer exists in ATIMATH and only its link was left: ATIMATH closes the link and says so. A
    // new one is made at once, so the student is not sent to a lesson that is gone.
    be.atimath.respond = (call) =>
      call.action === 'baeumLinkUpsert' && (call.body.link as { id: string }).id === L1 ? { status: 409, body: { error: { code: 'BAEUM_LINK_CLOSED', message: 'closed' } } } : undefined;
    const third = await press();
    expect(third.status).toBe(200);
    expect(be.tables.ati_links.map((l) => l.status)).toEqual(['closed', 'active']);
    expect(third.url).toContain(`/mini/baeum/run-${(be.tables.ati_links[1].id as string).slice(0, 8)}#`);
  });

  it('does not replace a lesson the teacher closed in ATIMATH: the student is told, and goes on when it is reopened', async () => {
    // The user's decision (2026-12-10): closing a lesson in ATIMATH pauses it; reopening continues the same one.
    const be = setup();
    const s = receipt('scan', { problemText: 'P' });
    be.tables.receipts.push(s);
    await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    const L1 = be.tables.ati_links[0].id as string;
    const closed = { status: 409, body: { error: { code: 'BAEUM_RUN_CLOSED', message: '선생님이 ATIMATH에서 수업을 닫았어요.' } } };
    const linkWrites = () => be.requests.filter((q) => q.method === 'PATCH' && q.url.includes('/ati_links')).length;

    // The teacher closes the lesson there. The student presses ati.
    be.atimath.respond = (call) => (call.action === 'baeumLinkUpsert' ? closed : undefined);
    const pressed = await open(be, s.share_token);
    expect(pressed.status).toBe(409);
    expect(await pressed.json()).toEqual({ error: '선생님이 ATIMATH 수업을 닫았어요. 선생님이 다시 열면 이어서 할 수 있어요.', reason: 'run_closed' });
    // The link stays as it is: nothing is closed here or there, no new run is made.
    expect(be.tables.ati_links).toHaveLength(1);
    expect(be.tables.ati_links[0]).toMatchObject({ id: L1, status: 'active', last_error: 'BAEUM_RUN_CLOSED' });
    expect(be.atimath.calls.some((c) => c.action === 'baeumLinkClose')).toBe(false);
    // Pressing again says the same and writes nothing more.
    const writes = linkWrites();
    expect((await open(be, s.share_token)).status).toBe(409);
    expect(linkWrites()).toBe(writes);

    // A receipt issued meanwhile is issued, and the teacher is told why its slide is not in ATIMATH yet.
    const r = receipt('reflect', variant('변형 1'));
    be.tables.receipts.push(r);
    expect(await ensureAtiLink(env(be), TEACHER, { caseId: CASE })).toEqual({
      ok: false,
      reason: 'run_closed',
      message: 'ATIMATH에서 이 학생의 수업이 닫혀 있습니다. ATIMATH에서 수업을 다시 열면 학생이 ati 버튼으로 이어서 풀 수 있습니다.',
    });
    expect(Object.keys(be.tables.ati_links[0].slides as object)).toEqual(['problem']);

    // The teacher reopens the lesson: the same run goes on, and the slide that could not be added is added now.
    be.atimath.respond = undefined;
    const again = await open(be, r.share_token);
    expect(again.status).toBe(200);
    const url = ((await again.json()) as { url: string }).url;
    expect(url).toContain(`/mini/baeum/run-${L1.slice(0, 8)}#`);
    expect(new URLSearchParams(url.split('#')[1]).get('s')).toBe('screen-1');
    expect(be.tables.ati_links).toHaveLength(1);
    expect(be.tables.ati_links[0]).toMatchObject({ id: L1, status: 'active', last_error: null });
  });

  it('hands out the address it has when ATIMATH cannot be asked or says something that is not about this run', async () => {
    const be = setup();
    const s = receipt('scan', { problemText: 'P' });
    be.tables.receipts.push(s);
    await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    const before = JSON.stringify(be.tables.ati_links[0]);
    const expected = `/mini/baeum/run-${(be.tables.ati_links[0].id as string).slice(0, 8)}#`;
    for (const refusal of [
      { status: 503, body: { error: { code: 'BUSY', message: 'busy' } } },
      { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'slow down' } } },
      { status: 409, body: { error: { code: 'BAEUM_CONSENT_STALE', message: 'new text' } } },
      { status: 403, body: { error: { code: 'BAEUM_TEACHER_NOT_READY', message: 'terms' } } },
      { status: 400, body: { error: { code: 'BAEUM_BAD_REQUEST', message: 'format' } } },
      { status: 200, body: { nothing: true } },
    ]) {
      be.atimath.respond = () => refusal;
      const res = await open(be, s.share_token);
      expect([refusal.status, res.status]).toEqual([refusal.status, 200]);
      expect(((await res.json()) as { url: string }).url).toContain(expected);
    }
    expect(JSON.stringify(be.tables.ati_links[0])).toBe(before); // still the working link, nothing written on it
  });

  it('gives the whole check one time limit, however many times ATIMATH has to be asked', async () => {
    // Found by Codex on a real Worker: with a link key and an older confirmation stored here, ATIMATH first
    // answers BAEUM_CONSENT_STALE and is asked again without ours. Each request had the full limit to itself,
    // so the student waited for both (2 s + 3 s instead of 3 s).
    const be = setup({ google: false, settings: { link_key_sealed: await sealAtiSecret(KEY, 'unit-test-key-encryption-secret', 'link-key', TEACHER), consent_version: '2026-01-01', consent_at: '2026-01-02T00:00:00.000Z' } });
    be.tables.receipts.push(receipt('scan', { problemText: 'P' }));
    be.atimath.respond = (call) =>
      call.action === 'baeumLinkUpsert' && call.body.consent ? { status: 409, body: { error: { code: 'BAEUM_CONSENT_STALE', message: 'stale' } } } : undefined;
    expect((await ensureAtiLink(env(be), TEACHER, { caseId: CASE })).ok).toBe(true);
    const held = JSON.stringify(be.tables.ati_links[0]);
    const check = async () => {
      const asked = upserts(be).length;
      const started = Date.now();
      const res = await ensureAtiLink(env(be), TEACHER, { caseId: CASE }, { verify: true, verifyTimeoutMs: 600 });
      return { ok: res.ok, took: Date.now() - started, asked: upserts(be).length - asked };
    };

    // ATIMATH is slow: 400 ms for the first answer, 2 s for the second. The check has 600 ms in all.
    be.atimath.delayMs = (call) => (call.body.consent ? 400 : 2_000);
    const twice = await check();
    expect(twice).toMatchObject({ ok: true, asked: 2 });
    expect(twice.took).toBeGreaterThanOrEqual(550);
    expect(twice.took).toBeLessThan(850); // not 400 + 600
    // The first answer comes when the time is already up: ATIMATH is not asked a second time.
    be.atimath.delayMs = (call) => (call.body.consent ? 590 : 2_000);
    const once = await check();
    expect(once).toMatchObject({ ok: true, asked: 1 });
    expect(once.took).toBeLessThan(850);
    // Either way the student gets the address that was stored, and nothing was written on the link.
    expect(JSON.stringify(be.tables.ati_links[0])).toBe(held);
    // In time, the check goes through as before.
    be.atimath.delayMs = () => 20;
    expect(await check()).toMatchObject({ ok: true, asked: 2 });
  });

  it('leaves a link ATIMATH will never take again (another account, another token) and makes a new one', async () => {
    const be = setup();
    const s = receipt('scan', { problemText: 'P' });
    be.tables.receipts.push(s);
    await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    const L1 = be.tables.ati_links[0].id as string;
    // The teacher has linked another ATIMATH account since: ATIMATH answers 409 for the old link, every time.
    be.atimath.respond = (call) =>
      call.action === 'baeumLinkUpsert' && (call.body.link as { id: string }).id === L1 ? { status: 409, body: { error: { code: 'BAEUM_BAD_REQUEST', message: '다른 교사의 링크입니다.' } } } : undefined;
    const res = await open(be, s.share_token);
    expect(res.status).toBe(200);
    expect(be.tables.ati_links.map((l) => l.status)).toEqual(['closed', 'active']);
    // The old run is closed in ATIMATH as well, so nobody keeps writing where 배움잇다 no longer looks.
    expect(be.atimath.calls.filter((c) => c.action === 'baeumLinkClose').map((c) => c.body)).toEqual([{ action: 'baeumLinkClose', linkId: L1, reason: 'revoked' }]);
    expect(((await res.json()) as { url: string }).url).toContain(`/mini/baeum/run-${(be.tables.ati_links[1].id as string).slice(0, 8)}#`);
  });

  it('lets a whole class press at once from one school address, and one receipt only so often', async () => {
    const be = setup();
    const many = Array.from({ length: 4 }, (_, i) => receipt('scan', { problemText: 'P' }, { id: `22222222-0000-4000-8000-00000000000${i}`, case_id: null, live_scope: 'receipt', share_token: `C${i}C${i}C${i}` }));
    be.tables.receipts.push(...many);
    const from = (token: string) =>
      handlePublicAtiOpen(new Request(`https://re.atimath.app/api/public/receipts/${token}/ati/open`, { method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.77' } }), env(be), token);
    const statuses: number[] = [];
    for (let round = 0; round < 10; round += 1) for (const r of many) statuses.push((await from(r.share_token)).status);
    expect(statuses.filter((x) => x === 200)).toHaveLength(40); // 40 presses in one minute from one address
    // One receipt belongs to one student: more than 12 presses a minute is not a student.
    expect((await from(many[0].share_token)).status).toBe(200);
    expect((await from(many[0].share_token)).status).toBe(200);
    expect((await from(many[0].share_token)).status).toBe(429);
    expect((await from(many[1].share_token)).status).toBe(200);
  });

  it('shows no button and opens nothing when the receipt, the teacher or the operator has it off', async () => {
    const be = setup();
    const plain = receipt('scan', { problemText: 'P' }, { ati_enabled: false });
    const noPad = receipt('scan', { problemText: 'P' }, { memo_enabled: false, share_token: 'N2N2N2' });
    be.tables.receipts.push(plain, noPad);
    expect(await publicAtiInfo(env(be), plain)).toBeUndefined();
    expect(await publicAtiInfo(env(be), noPad)).toBeUndefined();
    expect((await open(be, plain.share_token)).status).toBe(404);
    expect((await open(be, 'ZZZZ99')).status).toBe(404);
    expect((await handlePublicAtiOpen(new Request('https://x/y', { method: 'GET' }), env(be), plain.share_token)).status).toBe(405);

    const teacherOff = setup({ settings: { enabled: false } });
    const r = receipt('scan', { problemText: 'P' });
    teacherOff.tables.receipts.push(r);
    expect(await publicAtiInfo(env(teacherOff), r)).toBeUndefined();
    const refused = await open(teacherOff, r.share_token);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'ATIMATH를 열 수 없습니다. 선생님께 알려 주세요.', reason: 'off' });

    const operatorOff = { ...env(be), ATI_LINK_ENABLED: undefined } as AtiWorkerEnv;
    expect(await publicAtiInfo(operatorOff, r)).toBeUndefined();
    expect((await handlePublicAtiOpen(new Request('https://x/y', { method: 'POST' }), operatorOff, r.share_token)).status).toBe(404);
  });
});

describe('ATIMATH → 배움잇다 (signed)', () => {
  async function post(be: FakeBackend, path: string, body: unknown, opts: { secret?: string; signPath?: string; raw?: string } = {}) {
    const text = opts.raw ?? JSON.stringify(body);
    const headers = await signAtiRequest(opts.secret ?? LINK_SECRET, { direction: 'atimath>baeum', target: `POST ${opts.signPath ?? path}`, body: text });
    return handleAtiIntegrationRoute(new Request(`https://baeum-receipt.baeum-receipt.workers.dev${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: text }), env(be));
  }
  const stroke = (id: string) => ({ id, tool: 'pen', color: '#111111', width: 3, points: [{ x: 10, y: 10 }, { x: 60, y: 60 }], author: 'student' });
  async function linked() {
    const be = setup();
    const s = receipt('scan', { problemText: 'P' });
    const r = receipt('reflect', variant('변형 1'), { answer_key: mcKey });
    be.tables.receipts.push(s, r);
    const ensured = await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    if (!ensured.ok) throw new Error('link');
    const base = `/api/integrations/ati/v1/links/${ensured.link.id}`;
    return { be, s, r, base, variantKey: buildRoomMeta(r).notes?.reconstructed as string };
  }

  it('refuses anything that is not signed with the shared secret, before looking anything up', async () => {
    const { be, base } = await linked();
    const before = be.requests.length;
    const body = { mode: 'save', seq: 1, strokes: [stroke('a')] };
    expect((await post(be, `${base}/notes/problem/ink`, body, { secret: 'another-secret-0123456789abcdef0123' })).status).toBe(401);
    expect((await post(be, `${base}/notes/problem/ink`, body, { signPath: `${base}/notes/problem/inx` })).status).toBe(401);
    const unsigned = await handleAtiIntegrationRoute(new Request(`https://w${base}/notes/problem/ink`, { method: 'POST', body: JSON.stringify(body) }), env(be));
    expect(unsigned.status).toBe(401);
    expect(be.requests.length).toBe(before); // no database read for an unsigned caller
    expect(be.rooms.size).toBe(0);
  });

  it('merges pushed ink into the student’s note and answers open with what is here', async () => {
    const { be, base, s } = await linked();
    const saved = await post(be, `${base}/notes/problem/ink`, { mode: 'save', seq: 1, strokes: [stroke('am1')] });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ pending: 0 });
    const room = be.rooms.get(`case:${CASE}`)!.room;
    const ws = (await (await room.fetch(new Request('https://room/workspace', { headers: { 'x-live-meta': JSON.stringify(buildRoomMeta(s)) } }))).json()) as { state: { items: Record<string, { strokes: Array<{ id: string }> }> } };
    expect(ws.state.items.problem.strokes.map((x) => x.id)).toEqual(['am1']);
    const opened = (await (await post(be, `${base}/notes/problem/ink`, { mode: 'open', seq: 2, strokes: [stroke('am1')] })).json()) as { strokes: Array<{ id: string }> };
    expect(opened.strokes.map((x) => x.id)).toEqual(['am1']);
    expect((await post(be, `${base}/notes/problem/ink`, { mode: 'save', seq: 1, strokes: [] })).status).toBe(409); // stale
  });

  it('accepts the note key with its colon encoded or not, whichever way it was signed', async () => {
    const { be, base, variantKey } = await linked();
    const encoded = `${base}/notes/${encodeURIComponent(variantKey)}/ink`;
    const plain = `${base}/notes/${variantKey}/ink`;
    expect((await post(be, encoded, { mode: 'save', seq: 1, strokes: [stroke('v1')] })).status).toBe(200);
    expect((await post(be, plain, { mode: 'save', seq: 2, strokes: [stroke('v1')] })).status).toBe(200);
    // A proxy re-encoded the path after ATIMATH signed it: still the same target.
    expect((await post(be, encoded, { mode: 'save', seq: 3, strokes: [stroke('v1')] }, { signPath: plain })).status).toBe(200);
    expect((await post(be, plain, { mode: 'save', seq: 4, strokes: [stroke('v1')] }, { signPath: encoded })).status).toBe(200);
  });

  it('records a submission as the receipt’s own and grades it here', async () => {
    const { be, base, r, variantKey } = await linked();
    const res = await post(be, `${base}/submissions`, { eventId: 'run:part:screen:1', noteKey: variantKey, attempt: 1, submittedAt: new Date().toISOString(), answer: { choiceId: 'c2' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, submitCount: 1 });
    const row = be.tables.receipt_solutions.find((x) => x.receipt_id === r.id && x.item_key === 'reconstructed');
    expect(row).toMatchObject({ submit_count: 1, answer: { choiceId: 'c2' }, result: { correct: true } });
    const again = await post(be, `${base}/submissions`, { eventId: 'run:part:screen:1', noteKey: variantKey, attempt: 1, answer: { choiceId: 'c1' } });
    expect(await again.json()).toEqual({ ok: true, submitCount: 1, duplicate: true });
  });

  it('answers 404 for what it does not know, 410 once the link is over, 413 and 400 for bad pushes', async () => {
    const { be, base, s, r } = await linked();
    expect((await post(be, '/api/integrations/ati/v1/links/99999999-9999-4999-8999-999999999999/notes/problem/ink', { mode: 'save', seq: 1, strokes: [] })).status).toBe(404);
    expect((await post(be, `${base}/notes/variant%3A0000000000000000/ink`, { mode: 'save', seq: 1, strokes: [] })).status).toBe(404);
    expect((await post(be, `${base}/notes/BAD%20KEY/ink`, { mode: 'save', seq: 1, strokes: [] })).status).toBe(404);
    expect((await post(be, `${base}/submissions`, { eventId: 'e', noteKey: 'nope', answer: null })).status).toBe(404);
    expect((await post(be, `${base}/notes/problem/ink`, null, { raw: '[1,2]' })).status).toBe(400);
    expect((await post(be, `${base}/notes/problem/ink`, { mode: 'save', seq: 9, strokes: [{ id: 'x' }] })).status).toBe(400);
    const tooMany = Array.from({ length: 4001 }, (_, i) => stroke(`s${i}`));
    expect((await post(be, `${base}/notes/problem/ink`, { mode: 'save', seq: 9, strokes: tooMany })).status).toBe(413);
    expect((await handleAtiIntegrationRoute(new Request(`https://w${base}/submissions`, { method: 'GET' }), env(be))).status).toBe(405);

    // Both receipts stop sharing: the link is over, ATIMATH is told to stop, and our row is closed.
    s.share_enabled = false;
    r.share_enabled = false;
    expect((await post(be, `${base}/notes/problem/ink`, { mode: 'save', seq: 10, strokes: [] })).status).toBe(410);
    expect(be.tables.ati_links[0].status).toBe('closed');
    expect(be.atimath.calls.at(-1)?.action).toBe('baeumLinkClose');
    expect((await post(be, `${base}/submissions`, { eventId: 'e2', noteKey: 'problem', answer: null })).status).toBe(410);
  });

  it('does not exist while the feature is off', async () => {
    const { be, base } = await linked();
    const off = { ...env(be), ATI_LINK_ENABLED: '0' } as AtiWorkerEnv;
    const res = await handleAtiIntegrationRoute(new Request(`https://w${base}/submissions`, { method: 'POST', body: '{}' }), off);
    expect(res.status).toBe(404);
  });
});

describe('teacher settings', () => {
  const user: AuthUser = { id: TEACHER, email: 't@example.com', role: 'teacher', accessToken: 'x' };
  const call = (be: FakeBackend, method: string, sub: string, body?: unknown) =>
    handleAtiSettingsRoute(new Request(`https://w/api/settings/ati${sub}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }), env(be), user, sub);

  it('hides itself while the operator has the feature off', async () => {
    const be = setup({ settings: null });
    const off = { ...env(be), ATI_LINK_ENABLED: undefined } as AtiWorkerEnv;
    const get = await handleAtiSettingsRoute(new Request('https://w/api/settings/ati'), off, user, '');
    expect(await get.json()).toEqual({ available: false });
    expect((await handleAtiSettingsRoute(new Request('https://w/api/settings/ati', { method: 'PUT', body: '{}' }), off, user, '')).status).toBe(404);
  });

  it('links a Google account after the teacher confirms ATIMATH’s consent text', async () => {
    const be = setup({ settings: null });
    expect(await (await call(be, 'GET', '')).json()).toMatchObject({ available: true, enabled: false, hasKey: false, canUseGoogle: true });

    const check = (await (await call(be, 'POST', '/check', {})).json()) as { linked: boolean; mode: string; consent: { required: boolean; version: string; text: string } };
    expect(check).toMatchObject({ linked: true, mode: 'google', account: { displayName: '김교사' }, consent: { required: true, version: '2026-12-10' } });

    const refused = await call(be, 'PUT', '', { enabled: true });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'CONSENT_REQUIRED', consent: { version: '2026-12-10', text: check.consent.text } });
    expect(be.tables.teacher_ati_settings).toHaveLength(0);
    expect((await call(be, 'PUT', '', { enabled: true, consentVersion: 'older' })).status).toBe(409);

    const ok = await call(be, 'PUT', '', { enabled: true, defaultOn: true, consentVersion: '2026-12-10' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ enabled: true, defaultOn: true, accountLabel: '김교사', consentVersion: '2026-12-10', hasKey: false });
    expect(be.tables.teacher_ati_settings[0]).toMatchObject({ enabled: true, consent_version: '2026-12-10' });
    expect(Date.parse(String(be.tables.teacher_ati_settings[0].consent_at))).toBeGreaterThan(Date.now() - 5_000);

    // When ATIMATH raises the version, turning it on again asks again.
    be.atimath.consentVersion = '2027-03-01';
    await call(be, 'PUT', '', { enabled: false });
    expect((await call(be, 'PUT', '', { enabled: true })).status).toBe(409);
    expect((await call(be, 'PUT', '', { enabled: true, consentVersion: '2027-03-01' })).status).toBe(200);
    // Switching it off needs nothing.
    expect(await (await call(be, 'PUT', '', { enabled: false, defaultOn: false })).json()).toMatchObject({ enabled: false, defaultOn: false });
  });

  it('stores a pasted link key sealed, shows only a mask, and uses it', async () => {
    const be = setup({ google: false, settings: null });
    expect(await (await call(be, 'GET', '')).json()).toMatchObject({ canUseGoogle: false });
    const needsKey = await call(be, 'PUT', '', { enabled: true });
    expect([needsKey.status, ((await needsKey.json()) as { code: string }).code]).toEqual([409, 'NEEDS_KEY']);
    expect((await call(be, 'POST', '/check', {})).status).toBe(409);
    expect((await call(be, 'POST', '/check', { key: 'atk1_short' })).status).toBe(400);
    expect((await call(be, 'PUT', '', { key: 'not-a-key', enabled: true })).status).toBe(400);
    expect(be.atimath.calls).toHaveLength(0);

    expect(await (await call(be, 'POST', '/check', { key: KEY })).json()).toMatchObject({ linked: true, mode: 'key', consent: { required: false } });
    const saved = await call(be, 'PUT', '', { key: KEY, enabled: true });
    expect(saved.status).toBe(200);
    const view = (await saved.json()) as Record<string, unknown>;
    expect(view).toMatchObject({ enabled: true, hasKey: true, keyMask: 'atk1_••••AAAA' });
    expect(JSON.stringify(view)).not.toContain(KEY);
    const row = be.tables.teacher_ati_settings[0];
    expect(JSON.stringify(row)).not.toContain(KEY);
    expect(await openAtiSecret(String(row.link_key_sealed), 'unit-test-key-encryption-secret', 'link-key', TEACHER)).toBe(KEY);
    expect(be.atimath.calls.at(-1)?.body.teacher).toEqual({ mode: 'key', key: KEY });

    // Removing the key while on must be confirmed again; this account has no other way, so it is refused.
    const removed = await call(be, 'PUT', '', { key: null });
    expect(removed.status).toBe(409);
    expect(be.tables.teacher_ati_settings[0].link_key_sealed).not.toBeNull();
  });

  it('passes ATIMATH’s own explanation on when the teacher cannot open classes there yet', async () => {
    const be = setup({ settings: null });
    be.atimath.respond = () => ({ status: 409, body: { error: { code: 'BAEUM_TEACHER_NOT_READY', message: 'ATIMATH에서 학교 이용약정을 먼저 확인해 주세요.' } } });
    const res = await call(be, 'PUT', '', { enabled: true, consentVersion: '2026-12-10' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'ATIMATH에서 학교 이용약정을 먼저 확인해 주세요.', code: 'BAEUM_TEACHER_NOT_READY' });
    be.atimath.respond = () => ({ status: 404, body: { error: { code: 'BAEUM_NO_TEACHER', message: 'x' } } });
    expect(((await (await call(be, 'POST', '/check', {})).json()) as { code: string }).code).toBe('BAEUM_NO_TEACHER');
  });
});

describe('teacher inbox: 「탐구에서 보기」', () => {
  it('finds the ATIMATH dashboard address of a receipt’s slide', async () => {
    const be = setup();
    const s = receipt('scan', { problemText: 'P' });
    const r = receipt('reflect', variant('변형 1'));
    const other = receipt('scan', { problemText: 'Q' }, { case_id: 'dddddddd-1111-4222-8333-444444444444' });
    be.tables.receipts.push(s, r, other);
    await ensureAtiLink(env(be), TEACHER, { caseId: CASE });
    const lookup = await loadAtiDashboardLookup(env(be), TEACHER);
    expect(lookup(s, 'problem')).toMatch(/^https:\/\/atimath\.app\/mini\/runs\/run-[0-9a-f]{8}\/dashboard\?view=student&screen=screen-0&student=part-1$/);
    expect(lookup(r, 'reconstructed')).toContain('screen=screen-1');
    expect(lookup(s, 'reconstructed')).toBeUndefined();
    expect(lookup(other, 'problem')).toBeUndefined();
    const off = await loadAtiDashboardLookup({ ...env(be), ATI_LINK_ENABLED: undefined } as AtiWorkerEnv, TEACHER);
    expect(off(s, 'problem')).toBeUndefined();
  });
});
