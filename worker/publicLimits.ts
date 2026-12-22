import { checkRateLimit, clientIpFromRequest, isRateLimited } from './auth.ts';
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
 * Different codes from one address that turned out not to exist. The codes have 6 characters of 32, so trying them
 * one after another is the abuse an address limit is for; it is counted apart from real receipts. A class that opens
 * an expired receipt again and again counts once per receipt.
 */
const MAX_MISSED_CODES = 120;

const RETRY_AFTER_S = 30;

const TEXT: Partial<Record<keyof typeof LIMITS, string>> = {
  open: '지금 접속이 몰려 영수증을 열지 못했습니다. 1분쯤 뒤에 다시 열어 주세요. 새 QR 코드는 필요하지 않습니다.',
  socket: '지금 접속이 몰려 있습니다. 화면을 닫지 말고 기다려 주세요. 잠시 뒤 자동으로 다시 연결합니다.',
  exchange: '지금 접속이 몰려 저장이 늦어지고 있습니다. 화면을 닫지 말고 기다려 주세요. 잠시 뒤 자동으로 다시 저장합니다.',
};

/** The 429 answer when this request is over a limit, else null (and the request is counted). */
export function limitPublicReceipt(
  request: Request,
  kind: keyof typeof LIMITS,
  token: string,
  headers: Record<string, string>,
): Response | null {
  const ip = clientIpFromRequest(request);
  const { address, receipt } = LIMITS[kind];
  if (
    !isRateLimited(`pub:miss:${ip}`, MAX_MISSED_CODES, WINDOW_MS) &&
    // The receipt first: what one client sends over its own limit does not use up the school's.
    checkRateLimit(`pub:${kind}:${ip}:${token}`, receipt, WINDOW_MS) &&
    checkRateLimit(`pub:${kind}:${ip}`, address, WINDOW_MS)
  ) {
    return null;
  }
  return jsonResponse({ error: TEXT[kind] ?? '요청이 너무 많습니다. 1분쯤 뒤에 다시 시도해 주세요.' }, 429, {
    ...headers,
    'Retry-After': String(RETRY_AFTER_S),
  });
}

/** This address asked for a receipt that does not exist (or no longer does). */
export function countMissedReceipt(request: Request, token: string): void {
  const ip = clientIpFromRequest(request);
  if (checkRateLimit(`pub:miss:${ip}:${token}`, 1, WINDOW_MS)) checkRateLimit(`pub:miss:${ip}`, MAX_MISSED_CODES, WINDOW_MS);
}
