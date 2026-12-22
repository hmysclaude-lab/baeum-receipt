import { checkRateLimit, clientIpFromRequest } from './auth.ts';
import { jsonResponse } from './securityHeaders.ts';

/**
 * Limits of the student receipt routes, per minute and per isolate. A whole school shares one internet address, so
 * the address alone says nothing about one person: each receipt (one student) has its own limit, and the address
 * limit is only a ceiling for the busiest minute of a large school. That minute is taken as 600 students (20 classes
 * of 30), and `address` = 600 × what one of them does in it:
 *   open      4 = opening the receipt, and three more loads (reload, back from ATIMATH, automatic retry)
 *   art       8 = two pictures × those four loads
 *   check    10 = ticks on the question list
 *   socket    5 = joining, three quick retries after the Wi-Fi drops, one try from the fallback
 *   exchange 60 = the HTTP fallback: 20 polls (every 3 s), and 40 more while writing
 *   ati       2 = pressing 「ati에서 풀기」, and once more
 * `receipt` leaves one student (two tabs, or a pad and a phone) well clear and stops one that hammers: the fallback
 * sends at most twice a second, 120 a minute per tab.
 */
const WINDOW_MS = 60_000;
const SCHOOL = 600;
const LIMITS = {
  open: { address: SCHOOL * 4, receipt: 30 },
  art: { address: SCHOOL * 8, receipt: 60 },
  check: { address: SCHOOL * 10, receipt: 30 },
  socket: { address: SCHOOL * 5, receipt: 30 },
  exchange: { address: SCHOOL * 60, receipt: 240 },
  ati: { address: SCHOOL * 2, receipt: 12 },
} as const;

/**
 * Guessing codes. A code has 6 characters of 32, so trying one after another is the abuse an address is held to:
 * at most this many codes a minute that turn out not to exist, counted once each (a class that opens an expired
 * receipt again and again counts once per receipt). A code counts from the moment it is looked up, not from the
 * answer, so a burst cannot slip through; it is given back when the receipt exists or the DB did not answer.
 */
const MAX_UNKNOWN_CODES = 120;
/**
 * Past that, one more unknown code is looked up this often per address, and the others wait their turn. Somebody
 * guessing (or four classes opening last month's receipts) slows down the first opening of a receipt at the same
 * school, but does not shut it out. All routes together: at most 120 + 120 guesses a minute.
 */
const TURN_MS = 500;
const WAIT_MAX_MS = 5_000;
const WAIT_POLL_MS = 150;
/** Requests of one address that may wait at a time: a school that opens its receipts at the bell. */
const WAITING_MAX = SCHOOL;
/** A lookup that never reported back (its request ended early) stops counting after this. */
const LOOKUP_MAX_MS = 20_000;
const KNOWN_MAX = 10_000;
const ADDRESSES_MAX = 5_000;

/**
 * `address code` of the receipts an address has opened here, the latest last. Those are not guesses, so they never wait.
 * Only for the address that opened them: to any other one the code is as unknown as every other code, or somebody past
 * the limit could still find the receipts that are being used right now (P4B-11).
 */
const known = new Set<string>();
const knownKey = (ip: string, token: string) => `${ip} ${token}`;

/**
 * The address these limits count for. One IPv6 line may choose any address in its /64, so only those 64 bits say who it
 * is (P4B-14). An IPv4 address stays whole, also when it is written as IPv6.
 */
function lineOf(request: Request): string {
  const ip = clientIpFromRequest(request).toLowerCase();
  if (!ip.includes(':')) return ip;
  const v4 = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (v4) return v4[1];
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

interface AddressLookups {
  /** Codes being looked up now → since when. */
  open: Map<string, number>;
  /** Codes that did not exist → when that was found out, oldest first. */
  missed: Map<string, number>;
  waiting: number;
  lastTurn: number;
}
const lookups = new Map<string, AddressLookups>();

function dropOld(times: Map<string, number>, cutoff: number): void {
  for (const [code, at] of times) {
    if (at > cutoff) break;
    times.delete(code);
  }
}

function lookupsOf(ip: string, now: number): AddressLookups {
  let mine = lookups.get(ip);
  if (!mine) {
    if (lookups.size >= ADDRESSES_MAX) {
      for (const [key, l] of lookups) {
        dropOld(l.missed, now - WINDOW_MS);
        dropOld(l.open, now - LOOKUP_MAX_MS);
        if (!l.missed.size && !l.open.size && !l.waiting) lookups.delete(key);
      }
    }
    mine = { open: new Map(), missed: new Map(), waiting: 0, lastTurn: 0 };
    lookups.set(ip, mine);
  }
  dropOld(mine.missed, now - WINDOW_MS);
  dropOld(mine.open, now - LOOKUP_MAX_MS);
  return mine;
}

/** Lets this code be looked up now, and counts it; false when it has to wait. */
function takeTurn(ip: string, token: string): boolean {
  if (known.has(knownKey(ip, token))) return true;
  const now = Date.now();
  const mine = lookupsOf(ip, now);
  // Counted already: asking for it again finds out nothing new.
  if (mine.missed.has(token) || mine.open.has(token)) return true;
  if (mine.missed.size + mine.open.size >= MAX_UNKNOWN_CODES) {
    if (now - mine.lastTurn < TURN_MS) return false;
    mine.lastTurn = now;
  }
  mine.open.set(token, now);
  return true;
}

async function waitForTurn(ip: string, token: string): Promise<boolean> {
  if (takeTurn(ip, token)) return true;
  const mine = lookupsOf(ip, Date.now());
  if (mine.waiting >= WAITING_MAX) return false;
  mine.waiting += 1;
  try {
    for (const until = Date.now() + WAIT_MAX_MS; Date.now() < until; ) {
      await new Promise((r) => setTimeout(r, WAIT_POLL_MS * (0.5 + Math.random())));
      if (takeTurn(ip, token)) return true;
    }
    return false;
  } finally {
    mine.waiting -= 1;
  }
}

/**
 * What the lookup `limitPublicReceipt` let through found out: the receipt exists, it does not (or no longer), or
 * `unknown` when the DB did not answer or was not asked after all.
 */
export function settlePublicReceipt(request: Request, token: string, found: 'exists' | 'missing' | 'unknown'): void {
  const now = Date.now();
  const ip = lineOf(request);
  const mine = lookupsOf(ip, now);
  mine.open.delete(token);
  if (found === 'unknown') return;
  known.delete(knownKey(ip, token));
  if (found === 'missing') {
    if (!mine.missed.has(token)) mine.missed.set(token, now);
    return;
  }
  mine.missed.delete(token);
  known.add(knownKey(ip, token));
  if (known.size > KNOWN_MAX) known.delete(known.values().next().value!);
}

const RETRY_AFTER_S = 30;

const TEXT: Partial<Record<keyof typeof LIMITS, string>> = {
  open: '지금 접속이 몰려 영수증을 열지 못했습니다. 1분쯤 뒤에 다시 열어 주세요. 새 QR 코드는 필요하지 않습니다.',
  socket: '지금 접속이 몰려 있습니다. 화면을 닫지 말고 기다려 주세요. 잠시 뒤 자동으로 다시 연결합니다.',
  exchange: '지금 접속이 몰려 저장이 늦어지고 있습니다. 화면을 닫지 말고 기다려 주세요. 잠시 뒤 자동으로 다시 저장합니다.',
};

/**
 * The 429 answer when this request is over a limit, else null (and the request is counted). After null the caller looks
 * the receipt up and reports with `settlePublicReceipt`.
 */
export async function limitPublicReceipt(
  request: Request,
  kind: keyof typeof LIMITS,
  token: string,
  headers: Record<string, string>,
): Promise<Response | null> {
  const ip = lineOf(request);
  const { address, receipt } = LIMITS[kind];
  // Guesses first, so they do not use up what the school may do; then the receipt, so that what one client sends over
  // its own limit does not either.
  if (await waitForTurn(ip, token)) {
    if (checkRateLimit(`pub:${kind}:${ip}:${token}`, receipt, WINDOW_MS) && checkRateLimit(`pub:${kind}:${ip}`, address, WINDOW_MS)) return null;
    settlePublicReceipt(request, token, 'unknown');
  }
  return jsonResponse({ error: TEXT[kind] ?? '요청이 너무 많습니다. 1분쯤 뒤에 다시 시도해 주세요.' }, 429, {
    ...headers,
    'Retry-After': String(RETRY_AFTER_S),
  });
}
