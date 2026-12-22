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

/** 한 번도 있은 적 없는 코드. */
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

  it('다른 주소에서 방금 연 영수증도, 추측하는 주소에게는 모르는 코드와 똑같다 (P4B-11)', async () => {
    const be = backend(30);
    const opened = be.tables.receipts.map((r) => (r.share_token = nextGuess()) as string);
    const [classroom, stranger] = [nextSchool(), nextSchool()];
    for (const token of opened) expect((await open(be, classroom, token)).status).toBe(200);
    slowDb(30);
    // The stranger is past its 120, and its waiting places are taken: the rest is refused.
    const asks = [open, join, save];
    const noise = Array.from({ length: 1_500 }, (_, i) => asks[i % 3](be, stranger, nextGuess()));
    await new Promise((r) => setTimeout(r, 200));
    const before = lookups(be);
    const from = Date.now();
    const found = await Promise.all(opened.map(async (token, i) => (await asks[i % 3](be, stranger, token)).status));
    // Two lookups a second are let through; what they hit is chance. Before: all 30, at once.
    expect(found.filter((s) => s === 200).length).toBeLessThanOrEqual(2 + Math.ceil((Date.now() - from) / 500));
    expect(found.filter((s) => s === 429).length).toBeGreaterThanOrEqual(15);
    expect(lookups(be) - before).toBeLessThanOrEqual(Math.ceil(((Date.now() - from) / 1_000) * 2) + 1);
    // The classroom goes on as before, on every route.
    const mine = Date.now();
    for (const ask of asks) expect((await ask(be, classroom, opened[0])).status).toBe(200);
    expect(Date.now() - mine).toBeLessThan(500);
    await Promise.all(noise);
  });

  it('거절하는 답은 있는 번호와 없는 번호에서 같다: 코드, 머리말, 문구, 걸린 시간 (P4B-11)', async () => {
    const be = backend(20);
    const opened = be.tables.receipts.map((r) => (r.share_token = nextGuess()) as string);
    const [classroom, stranger] = [nextSchool(), nextSchool()];
    for (const token of opened) await open(be, classroom, token);
    for (const ask of [open, join, save]) {
      const noise = Array.from({ length: 1_000 }, () => ask(be, stranger, nextGuess()));
      await new Promise((r) => setTimeout(r, 50));
      const answer = async (token: string) => {
        const from = performance.now();
        const res = await ask(be, stranger, token);
        return { status: res.status, text: JSON.stringify([[...res.headers].sort(), await res.text()]), ms: performance.now() - from };
      };
      // Asked in turn, so that a busy machine slows both alike. A lookup every half second may go to one of them.
      const pairs = opened.map((token) => [answer(token), answer(nextGuess())] as const);
      const real = (await Promise.all(pairs.map(([a]) => a))).filter((a) => a.status === 429);
      const made = (await Promise.all(pairs.map(([, b]) => b))).filter((a) => a.status === 429);
      expect(Math.min(real.length, made.length)).toBeGreaterThanOrEqual(17);
      expect(new Set([...real, ...made].map((a) => a.text)).size).toBe(1);
      // No waiting place is left, so neither waits (but for one that takes a place just given up).
      const middle = (list: typeof real) => list.map((a) => a.ms).sort((a, b) => a - b)[Math.floor(list.length / 2)];
      expect(Math.max(middle(real), middle(made))).toBeLessThan(1_000);
      await Promise.all(noise);
    }
  });

  it('차례를 기다리다 거절될 때도 있는 번호와 없는 번호가 같은 만큼 기다린다 (P4B-11)', async () => {
    const be = backend(12);
    const opened = be.tables.receipts.map((r) => (r.share_token = nextGuess()) as string);
    const [classroom, stranger] = [nextSchool(), nextSchool()];
    for (const token of opened) await open(be, classroom, token);
    const noise = Array.from({ length: 500 }, () => open(be, stranger, nextGuess()));
    await new Promise((r) => setTimeout(r, 50));
    const time = async (token: string) => {
      const from = performance.now();
      return { status: (await open(be, stranger, token)).status, ms: performance.now() - from };
    };
    const [real, made] = await Promise.all([Promise.all(opened.map(time)), Promise.all(opened.map(() => time(nextGuess())))]);
    const waited = (list: Array<{ status: number; ms: number }>) => list.filter((a) => a.status === 429).map((a) => a.ms);
    // A turn may come up for one or two of them; every refusal took the whole wait.
    expect(waited(real).length).toBeGreaterThanOrEqual(9);
    expect(waited(made).length).toBeGreaterThanOrEqual(9);
    for (const ms of [...waited(real), ...waited(made)]) expect(ms).toBeGreaterThan(4_900);
    await Promise.all(noise);
  });

  it('IPv6 회선 하나는 그 안에서 주소를 바꿔도 하나로 센다 (P4B-14)', async () => {
    const be = backend(1);
    slowDb(20);
    // The same /64 written in every way it can be: short, full, capitals, zeros dropped or kept.
    const same = (i: number) => [`2001:db8:0:7::${i.toString(16)}`, `2001:DB8:0:7:${i.toString(16)}:1:2:3`, `2001:0db8:0000:0007:0:0:0:${i.toString(16)}`, `2001:db8:0:7:${i.toString(16)}::`][i % 4];
    const from = Date.now();
    await Promise.all(Array.from({ length: 2_000 }, (_, i) => open(be, same(i + 1), nextGuess())));
    expect(lookups(be)).toBeLessThanOrEqual(120 + Math.ceil(((Date.now() - from) / 1_000) * 2) + 1);
    // Another line, and IPv4 addresses written as IPv6, are counted for themselves.
    const quick = Date.now();
    for (const ip of ['2001:db8:0:8::1', '2001:db8::7:0:0:1', '::ffff:203.0.113.5', '::ffff:203.0.113.6', '203.0.113.7']) expect((await open(be, ip, nextGuess())).status).toBe(404);
    expect(Date.now() - quick).toBeLessThan(1_000);
  });

  it('IPv6 를 쓰는 학교에서 기기마다 주소가 달라도, 연 적 있는 영수증은 이어서 쓴다 (P4B-14)', async () => {
    const be = backend(1);
    expect((await open(be, '2001:db8:0:9::a', code(0))).status).toBe(200);
    const flood = Array.from({ length: 1_000 }, (_, i) => open(be, `2001:db8:0:9::${(i + 16).toString(16)}`, nextGuess()));
    const from = Date.now();
    expect((await save(be, '2001:db8:0:9:1:2:3:4', code(0))).status).toBe(200);
    expect(Date.now() - from).toBeLessThan(500);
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
