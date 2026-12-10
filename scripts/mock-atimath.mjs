import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const EDGE = '/functions/v1/mini-classroom';
const SITE = 'https://atimath.app';
const MAX_BODY = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const NOTE = /^[a-z]+(?::[a-f0-9]{16})?$/;
const KEY = /^atk1_[A-Za-z0-9_-]{43}$/;
const CODE = /^[2-9A-HJ-NP-Z]{6}$/i;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function badRequest() {
  return failure(400, 'BAEUM_BAD_REQUEST', '시험 요청 형식을 확인해 주세요.');
}

function localOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.origin !== value) {
    throw new Error('Use an http://127.0.0.1:<port> origin for the QA fixture.');
  }
  return value;
}

function signingKey(secret) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('A QA shared secret of at least 32 characters is required.');
  return secret;
}

function mac(secret, timestamp, direction, target, bytes) {
  return createHmac('sha256', secret)
    .update(['v1', timestamp, direction, target, sha256(bytes)].join('\n'))
    .digest();
}

function authenticated(secret, headers, action, bytes) {
  const timestamp = headers['x-ati-link-timestamp'];
  const signature = headers['x-ati-link-signature'];
  if (!/^\d+$/.test(timestamp ?? '')) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300 || !/^v1=[0-9a-f]{64}$/.test(signature ?? '')) return false;
  return timingSafeEqual(mac(secret, timestamp, 'baeum>atimath', 'POST ' + action, bytes), Buffer.from(signature.slice(3), 'hex'));
}

// The fixture signs only these two callbacks. The caller owns the note sequence and submission event ID,
// so it can discard an open response, send an acknowledgement, or repeat exactly the same submission.
export function createAtiCallbacks({ workerOrigin, secret }) {
  const base = localOrigin(workerOrigin) + '/api/integrations/ati/v1/links/';
  signingKey(secret);
  function post(linkId, suffix, payload) {
    if (!UUID.test(linkId)) throw badRequest();
    const url = new URL(base + linkId + suffix);
    const bytes = Buffer.from(JSON.stringify(payload));
    if (bytes.length > MAX_BODY) throw failure(413, 'TOO_LARGE', '요청 본문 크기 한도 초과');
    const stamp = String(Math.floor(Date.now() / 1000));
    return fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(payload.mode === 'open' ? 3000 : 8000),
      headers: {
        'Content-Type': 'application/json', 'X-Ati-Link-Timestamp': stamp,
        'X-Ati-Link-Signature': 'v1=' + mac(secret, stamp, 'atimath>baeum', 'POST ' + url.pathname, bytes).toString('hex'),
      },
      body: bytes,
    });
  }
  function ink(linkId, noteKey, payload) {
    if (typeof noteKey !== 'string' || !NOTE.test(noteKey)) throw badRequest();
    return post(linkId, '/notes/' + encodeURIComponent(noteKey) + '/ink', payload);
  }
  return {
    ink,
    async openAndConfirm(linkId, noteKey, { seq, strokes, keepIds = [] }) {
      const response = await ink(linkId, noteKey, { mode: 'open', seq, strokes, keepIds });
      if (!response.ok) throw new Error('Note open returned HTTP ' + response.status);
      const opened = await response.json();
      const omitted = new Set(keepIds);
      const confirmed = opened.strokes.filter(s => !omitted.has(s.id))
        .map(({ t0, t1, ...stroke }) => stroke);
      const ack = await ink(linkId, noteKey, { mode: 'save', seq: seq + 1, strokes: confirmed, keepIds });
      if (!ack.ok) throw new Error('Confirmation save returned HTTP ' + ack.status);
      return { opened, confirmed, ack: await ack.json() };
    },
    submit(linkId, payload) { return post(linkId, '/submissions', payload); },
  };
}

function checkSlide(slide) {
  const limit = () => failure(413, 'BAEUM_LIMIT', '슬라이드의 항목 수 또는 글자 수 한도 초과');
  if (!slide || typeof slide.noteKey !== 'string' || !NOTE.test(slide.noteKey) || typeof slide.title !== 'string' || !Array.isArray(slide.blocks)) throw badRequest();
  if (slide.hint?.length > 1000 || slide.blocks.length > 12 || slide.blocks.filter(b => b?.kind === 'figure').length > 2) throw limit();
  let responses = 0;
  for (const b of slide.blocks) {
    if (!b || typeof b !== 'object') throw badRequest();
    switch (b.kind) {
      case 'text':
        if (typeof b.content !== 'string') throw badRequest();
        if (b.content.length > 4000) throw limit();
        break;
      case 'figure':
        if (b.spec?.schemaVersion !== 'ati-figure/1') throw badRequest();
        break;
      case 'choices':
        if (!Array.isArray(b.choices) || b.choices.length < 2 || b.choices.length > 10 ||
            !b.choices.every(c => typeof c?.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(c.id) && typeof c.text === 'string')) throw badRequest();
        responses++;
        break;
      case 'answer':
        if (!['text', 'math', 'essay'].includes(b.format)) throw badRequest();
        if (b.prompt?.length > 4000) throw limit();
        responses++;
        break;
      default: throw badRequest();
    }
  }
  if (responses !== 1) throw badRequest();
}

function upsert(runs, link) {
  if (!link || !UUID.test(link.id) || !/^[a-f0-9]{64}$/.test(link.studentToken) || !Array.isArray(link.slides) ||
      !link.slides.length || typeof link.title !== 'string' || typeof link.student?.alias !== 'string' ||
      !link.student.alias.trim() || typeof link.student.number !== 'string' || !Number.isFinite(Date.parse(link.expiresAt))) throw badRequest();
  if (link.title?.length > 120 || link.student.alias.length > 40 || link.student.number?.length > 20) {
    throw failure(413, 'BAEUM_LIMIT', '문항 제목 또는 학생 별칭 길이 초과');
  }
  const tokenHash = sha256(link.studentToken);
  const run = runs.get(link.id) ?? {
    id: randomUUID(), activityId: randomUUID(), participantId: randomUUID(), slides: new Map(), tokenHash, closed: false,
  };
  if (run.closed) throw failure(409, 'BAEUM_LINK_CLOSED', '종료한 수업입니다.');
  if (run.tokenHash !== tokenHash) throw badRequest();
  for (const slide of link.slides) checkSlide(slide);
  const incoming = new Set(link.slides.map(s => s.noteKey));
  if (incoming.size !== link.slides.length) throw badRequest();
  if (new Set([...run.slides.keys(), ...incoming]).size > 20) throw failure(413, 'BAEUM_LIMIT', '수업당 슬라이드는 20개까지입니다.');
  const created = new Set();
  const dashboardUrl = SITE + '/mini/runs/' + run.id + '/dashboard';
  for (const slide of link.slides) {
    if (run.slides.has(slide.noteKey)) continue;
    const screenId = randomUUID();
    run.slides.set(slide.noteKey, {
      content: slide, screenId, index: run.slides.size,
      dashboardUrl: dashboardUrl + '?' + new URLSearchParams({ view: 'student', screen: screenId, student: run.participantId }),
    });
    created.add(slide.noteKey);
  }
  runs.set(link.id, run);
  return {
    linkId: link.id, runId: run.id, activityId: run.activityId, participantId: run.participantId,
    entryUrl: SITE + '/mini/baeum/' + run.id, dashboardUrl,
    slides: Object.fromEntries(Array.from(run.slides, ([key, s]) => [key, {
      screenId: s.screenId, index: s.index, dashboardUrl: s.dashboardUrl, created: created.has(key),
    }])),
  };
}

function act(body, runs, fixture) {
  if (!fixture.enabled) throw failure(503, 'BAEUM_LINK_DISABLED', '시험 연동을 잠시 껐습니다.');
  if (body.action === 'baeumLinkClose') {
    if (!UUID.test(body.linkId) || !['revoked', 'expired'].includes(body.reason)) throw badRequest();
    const run = runs.get(body.linkId);
    if (run) run.closed = true;
    return { closed: true };
  }
  if (!['baeumLinkStatus', 'baeumLinkUpsert'].includes(body.action)) throw badRequest();
  const teacher = body.teacher;
  if (!teacher || !['google', 'key'].includes(teacher.mode)) throw badRequest();
  const google = teacher.mode === 'google';
  const known = google ? teacher.email === fixture.googleEmail && Boolean(fixture.googleEmail)
    : KEY.test(teacher.key ?? '') && sha256(teacher.key) === fixture.keyHash;
  if (!known) throw failure(404, 'BAEUM_NO_TEACHER', '연결할 QA 교사를 찾을 수 없습니다.');
  if (!fixture.teacherReady) throw failure(409, 'BAEUM_TEACHER_NOT_READY', 'ATIMATH에서 학교 이용약정을 먼저 확인해 주세요.');
  const consent = { ...fixture.consent, required: google || fixture.keyConsentVersion !== fixture.consent.version };
  if (body.action === 'baeumLinkStatus') return { linked: true, teacher: { displayName: '연동 QA 교사' }, consent };
  if (consent.required || body.consent != null) {
    if (body.consent?.confirmed !== true || !Number.isFinite(Date.parse(body.consent?.at))) {
      throw failure(409, 'BAEUM_CONSENT_REQUIRED', consent.text);
    }
    if (body.consent.version !== consent.version) throw failure(409, 'BAEUM_CONSENT_STALE', consent.text);
  }
  return upsert(runs, body.link);
}

async function enterMockSlide(expected, screens, receiptOrigin, closed, codePattern) {
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname);
  const token = params.get('t') || '';
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const hex = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
  if (closed || hex !== expected) {
    document.querySelector('#state').textContent = '영수증의 ati 버튼으로 다시 들어오세요';
    return;
  }
  const state = document.querySelector('#state');
  state.dataset.screenId = screens.includes(params.get('s')) ? params.get('s') : screens[0];
  state.textContent = '탐구 슬라이드 입장 완료';
  const code = params.get('c') || '';
  if (new RegExp(codePattern, 'i').test(code)) {
    const back = document.querySelector('a');
    back.href = receiptOrigin + '/' + code.toUpperCase();
    back.hidden = false;
  }
}

// Browser requests for https://atimath.app/mini/** are fulfilled from this loopback server by Playwright.
// Only generated screen IDs, a token digest and the local return origin are embedded in this page.
function browserPage(url, runs, receiptOrigin) {
  const route = /^\/mini\/(?:baeum\/([^/]+)|runs\/([^/]+)\/dashboard)$/.exec(url.pathname);
  const run = route && Array.from(runs.values()).find(r => r.id === (route[1] || route[2]));
  if (!run) return null;
  const screens = Array.from(run.slides.values(), s => s.screenId);
  if (route[2]) {
    if (url.searchParams.get('view') !== 'student' || url.searchParams.get('student') !== run.participantId ||
        !screens.includes(url.searchParams.get('screen'))) return null;
    return '<!doctype html><meta charset="utf-8"><title>QA 교사 화면</title><h1>학생 탐구 대시보드</h1>';
  }
  return '<!doctype html><meta charset="utf-8"><title>QA 탐구</title><main><h1>ATIMATH 탐구</h1><p id="state">입장 확인 중</p><a hidden>영수증으로</a></main><script>' +
    '(' + enterMockSlide.toString() + ')(' + [run.tokenHash, screens, receiptOrigin, run.closed, CODE.source].map(v => JSON.stringify(v)).join(',') + ');</script>';
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) throw failure(413, 'TOO_LARGE', '요청 본문 크기 한도 초과');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function startMockAtimath({ secret, googleEmail = 'teacher@example.com', linkKey,
  receiptOrigin = 'http://127.0.0.1:5173', port = 0 } = {}) {
  signingKey(secret);
  localOrigin(receiptOrigin);
  if (linkKey !== undefined && !KEY.test(linkKey)) throw new Error('Invalid QA teacher link key format.');
  const runs = new Map();
  const fixture = {
    enabled: true, teacherReady: true, googleEmail, keyHash: linkKey && sha256(linkKey),
    keyConsentVersion: '2026-12-10',
    consent: { version: '2026-12-10', text: '영수증마다 탐구 수업이 자동으로 열립니다. 보호자 동의를 확인했습니다.' },
  };
  const calls = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET') {
        const html = browserPage(url, runs, receiptOrigin);
        if (html) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return; }
      }
      if (req.method !== 'POST' || url.pathname !== EDGE) throw failure(404, 'NOT_FOUND', '알 수 없는 경로');
      if (!/^application\/json(?:; *charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
        throw failure(415, 'CONTENT_TYPE', 'JSON 본문이 필요합니다.');
      }
      const bytes = await readBody(req);
      let body;
      try { body = JSON.parse(bytes.toString('utf8')); } catch { throw badRequest(); }
      if (!authenticated(secret, req.headers, body?.action, bytes)) throw failure(401, 'BAEUM_AUTH', '인증 실패');
      if (['authorization', 'origin', 'apikey', 'x-mini-guest'].some(h => req.headers[h] !== undefined)) throw failure(403, 'FORBIDDEN', '예상하지 않은 요청 헤더');
      calls.push({ action: body.action, linkId: body.link?.id ?? body.linkId, mode: body.teacher?.mode });
      const data = act(body, runs, fixture);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    } catch (error) {
      req.resume();
      res.writeHead(error.status ?? 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: error.code ?? 'MOCK_ERROR', message: error.status ? error.message : '시험 서버 처리 오류' } }));
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, endpoint: origin + EDGE, runs, calls, fixture, close: () => new Promise(resolve => server.close(resolve)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mock = await startMockAtimath({
    secret: process.env.ATI_MOCK_SECRET, linkKey: process.env.ATI_MOCK_TEACHER_KEY,
    googleEmail: process.env.ATI_MOCK_GOOGLE_EMAIL, receiptOrigin: process.env.ATI_MOCK_RECEIPT_ORIGIN,
    port: Number(process.env.ATI_MOCK_PORT ?? 0),
  });
  console.log(mock.endpoint);
}

