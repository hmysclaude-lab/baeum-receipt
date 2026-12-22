/**
 * META-39: 학교 하나는 인터넷 주소 하나를 같이 쓴다. 한 학교 학생들이 같은 1분에 영수증을 열고, 실시간으로 잇고,
 * 예비 길로 저장해도 막히지 않아야 하고, 한 사람이 마구 두드리는 것은 그 사람 것만 막아야 한다.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBackend, type FakeBackend } from './helpers/fakeBackend.ts';
import { handlePublicReceiptRoute } from '../worker/routes/receipts.ts';
import { handlePublicLiveRoute } from '../worker/routes/live.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

/** 한 학교에서 같은 1분에 여는 학생 수(스무 학급 × 30명). */
const STUDENTS = 600;
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const code = (i: number) => '2' + [4, 3, 2, 1, 0].map((p) => ALPHABET[Math.floor(i / 32 ** p) % 32]).join('');

/** 한 번도 있은 적 없는 코드. (앞의 시험이 연 영수증의 코드는 이 격리가 아는 코드라서 추측으로 세지 않는다.) */
let guessed = 100_000;
const nextGuess = () => code((guessed += 1));

let school = 0;
const nextSchool = () => `198.51.100.${(school += 1)}`;

function backend(count: number): FakeBackend {
  const be = makeBackend();
  for (let i = 0; i < count; i += 1) {
    be.tables.receipts.push({
      id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`,
      teacher_id: '11111111-1111-4111-8111-111111111111',
      case_id: null,
      live_scope: 'receipt',
      share_token: code(i),
      share_enabled: true,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      created_at: new Date().toISOString(),
      serial_no: `S-${i}`,
      stage: 'scan',
      memo_enabled: true,
      reveal_answers: false,
      answer_key: null,
      student_checks: {},
      snapshot: { stage: 'scan', problemText: '1+1' },
      ati_enabled: false,
    });
  }
  return be;
}

const open = (be: FakeBackend, ip: string, token: string) =>
  handlePublicReceiptRoute(new Request('https://w.test/api', { headers: { 'CF-Connecting-IP': ip } }), be.env, token);
const save = (be: FakeBackend, ip: string, token: string) =>
  handlePublicLiveRoute(new Request('https://w.test/x', { method: 'POST', body: '{"msgs":[]}', headers: { 'CF-Connecting-IP': ip } }), be.env, token);
const join = (be: FakeBackend, ip: string, token: string) => {
  // A real Request drops the Upgrade header.
  const request = { url: 'https://w.test/x', method: 'GET', headers: new Headers({ 'CF-Connecting-IP': ip, Upgrade: 'websocket', Origin: 'https://w.test' }) };
  const env = { ...be.env, RECEIPT_ROOM: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response('joined') }) } };
  return handlePublicLiveRoute(request as unknown as Request, env as never, token);
};

/** DB 왕복에 걸리는 시간을 넣는다. */
function slowDb(ms: number) {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    await new Promise((r) => setTimeout(r, ms));
    return real(input, init);
  });
}
const lookups = (be: FakeBackend) => be.requests.filter((r) => r.url.includes('share_token=eq.')).length;

describe('한 학교가 주소 하나로 접속할 때 (META-39)', { timeout: 60_000 }, () => {
  it(`같은 1분에 ${STUDENTS}명이 열고 실시간으로 이어도 모두 들어온다`, async () => {
    const be = backend(STUDENTS);
    const ip = nextSchool();
    const refused = { open: 0, join: 0 };
    for (let i = 0; i < STUDENTS; i += 1) {
      if ((await open(be, ip, code(i))).status !== 200) refused.open += 1;
      if ((await join(be, ip, code(i))).status !== 200) refused.join += 1;
    }
    expect(refused).toEqual({ open: 0, join: 0 });
  });

  it('와이파이가 끊겼다 돌아와 모두가 몇 번씩 다시 이어도 들어온다', async () => {
    const be = backend(STUDENTS);
    const ip = nextSchool();
    let refused = 0;
    for (let again = 0; again < 4; again += 1) {
      for (let i = 0; i < STUDENTS; i += 1) if ((await join(be, ip, code(i))).status !== 200) refused += 1;
    }
    expect(refused).toBe(0);
  });

  it('실시간 연결이 막힌 학교에서 두 반이 3초마다 저장해도 거절되지 않는다', async () => {
    const be = backend(60);
    const ip = nextSchool();
    let refused = 0;
    for (let poll = 0; poll < 20; poll += 1) {
      for (let i = 0; i < 60; i += 1) if ((await save(be, ip, code(i))).status !== 200) refused += 1;
    }
    expect(refused).toBe(0);
  });
});

describe('한 사람이 마구 두드릴 때 (META-39)', { timeout: 60_000 }, () => {
  it('자기 영수증만 막히고, 같은 학교의 다른 학생은 그대로 들어온다', async () => {
    const be = backend(2);
    const ip = nextSchool();
    const status = { open: 0, join: 0, save: 0 };
    for (let i = 0; i < 400; i += 1) {
      status.open = (await open(be, ip, code(0))).status;
      status.join = (await join(be, ip, code(0))).status;
      status.save = (await save(be, ip, code(0))).status;
    }
    expect(status).toEqual({ open: 429, join: 429, save: 429 });
    expect((await open(be, ip, code(1))).status).toBe(200);
    expect((await join(be, ip, code(1))).status).toBe(200);
    expect((await save(be, ip, code(1))).status).toBe(200);
  });

  it('없는 코드를 차례로 넣어 보는 주소는 처음 120개 뒤로는 1초에 두 개씩만 DB 에 묻는다', async () => {
    const be = backend(1);
    const ip = nextSchool();
    const from = Date.now();
    for (let i = 1; i <= 126; i += 1) expect((await open(be, ip, nextGuess())).status).toBe(404);
    expect(Date.now() - from).toBeGreaterThanOrEqual(2_000);
  });

  it('기한이 지난 영수증을 반 전체가 거듭 열어도 같은 학교의 다른 반은 열 수 있다', async () => {
    const be = backend(1);
    const ip = nextSchool();
    const expired = Array.from({ length: 30 }, nextGuess);
    for (let again = 0; again < 8; again += 1) for (const token of expired) await open(be, ip, token);
    expect((await open(be, ip, code(0))).status).toBe(200);
  });

  it('모르는 코드를 한꺼번에 쏟아부어도 DB 에 묻는 수는 한도를 넘지 않는다 (P4B-03)', async () => {
    const be = backend(0);
    const ip = nextSchool();
    slowDb(30);
    const from = Date.now();
    const asks = [open, join, save];
    const statuses = await Promise.all(Array.from({ length: 4_000 }, async (_, i) => (await asks[i % 3](be, ip, nextGuess())).status));
    const seconds = (Date.now() - from) / 1_000;
    // Before: 4,000 on the save route and 2,400 on the open route. Two a second are let through while the rest wait.
    expect(lookups(be)).toBeLessThanOrEqual(120 + Math.ceil(seconds * 2) + 1);
    expect(statuses.filter((s) => s === 404).length).toBe(lookups(be));
    expect(statuses.filter((s) => s === 429).length).toBe(4_000 - lookups(be));
  });

  it('종이 울려 600명이 같은 순간에 처음 열어도, 아직 모르는 코드라고 막지 않는다 (P4B-03)', async () => {
    const be = backend(STUDENTS);
    const ip = nextSchool();
    const first = be.tables.receipts.map((r) => (r.share_token = nextGuess()) as string);
    slowDb(60);
    const statuses = await Promise.all(first.map(async (token) => (await open(be, ip, token)).status));
    expect(statuses.filter((s) => s !== 200)).toEqual([]);
  });

  it('DB 가 잠깐 답하지 못한 것은 없는 코드로 세지 않는다 (P4B-03)', async () => {
    const be = backend(200);
    const ip = nextSchool();
    const real = globalThis.fetch;
    let down = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => (down ? new Response('{}', { status: 503 }) : real(input, init)));
    const first = be.tables.receipts.map((r) => (r.share_token = nextGuess()) as string);
    for (const token of first.slice(1)) await open(be, ip, token);
    down = false;
    const from = Date.now();
    expect((await open(be, ip, first[0])).status).toBe(200);
    expect(Date.now() - from).toBeLessThan(200);
  });

  it('없는 코드가 쏟아지는 학교에서도 쓰던 영수증은 열리고 이어지고 저장된다 (P4B-04)', async () => {
    const be = backend(3);
    const ip = nextSchool();
    for (let i = 0; i < 3; i += 1) await open(be, ip, code(i));
    slowDb(5);
    const flood = Array.from({ length: 1_500 }, () => save(be, ip, nextGuess()));
    const from = Date.now();
    for (let i = 0; i < 3; i += 1) {
      expect((await open(be, ip, code(i))).status).toBe(200);
      expect((await join(be, ip, code(i))).status).toBe(200);
      expect((await save(be, ip, code(i))).status).toBe(200);
    }
    expect(Date.now() - from).toBeLessThan(1_000);
    await Promise.all(flood);
  });

  it('네 반이 지난달 영수증을 연 뒤에도, 다른 반은 처음 여는 영수증을 열 수 있다 (P4B-04)', async () => {
    const be = backend(4);
    const ip = nextSchool();
    for (let i = 0; i < 125; i += 1) await open(be, ip, nextGuess());
    // First openings: codes this isolate has not seen.
    const first = be.tables.receipts.map((r) => (r.share_token = nextGuess()) as string);
    const statuses = await Promise.all(first.map(async (token) => (await open(be, ip, token)).status));
    expect(statuses).toEqual([200, 200, 200, 200]);
  });

  it('공유가 끝난 영수증은 더는 아는 영수증이 아니다 (P4B-04)', async () => {
    const be = backend(1);
    const ip = nextSchool();
    expect((await open(be, ip, code(0))).status).toBe(200);
    be.tables.receipts[0].share_enabled = false;
    for (let i = 0; i < 3; i += 1) expect((await open(be, ip, code(0))).status).toBe(404);
  });

  it('막힌 까닭과 할 일을 알리고, 언제 다시 오면 되는지 적는다', async () => {
    const be = backend(1);
    const ip = nextSchool();
    let res = await open(be, ip, code(0));
    for (let i = 0; i < 60 && res.status !== 429; i += 1) res = await open(be, ip, code(0));
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('30');
    const { error } = (await res.json()) as { error: string };
    expect(error).toBe('지금 접속이 몰려 영수증을 열지 못했습니다. 1분쯤 뒤에 다시 열어 주세요. 새 QR 코드는 필요하지 않습니다.');
  });
});
