import type { WorkerEnv } from '../env.ts';
import { usableAtiSecret } from './signature.ts';

/**
 * 배움잇다 ↔ ATIMATH 탐구 연동 settings (docs/integration/ATI-BAEUM-LINK-v1.md §9). The whole feature is off
 * unless `ATI_LINK_ENABLED` is "1" AND the shared secret is set: with either missing every route answers as if
 * the feature did not exist.
 */
export interface AtiEnv {
  /** "1" turns the link on. Anything else: off. */
  ATI_LINK_ENABLED?: string;
  /** Shared HMAC secret, same value as ATIMATH's Edge secret of the same name (>= 32 characters). */
  ATI_BAEUM_LINK_SECRET?: string;
  /** ATIMATH Edge Function URL. Defaults to production. */
  ATI_LINK_ENDPOINT?: string;
}

export type AtiWorkerEnv = WorkerEnv & AtiEnv;

export const ATI_DEFAULT_ENDPOINT = 'https://loondnftpwyqaqtndkfc.supabase.co/functions/v1/mini-classroom';

/** Limits ATIMATH enforces on a link (contract §4-2); we never send more. */
export const ATI_LIMITS = {
  slides: 20,
  blocksPerSlide: 12,
  figuresPerSlide: 2,
  text: 4_000,
  hint: 1_000,
  title: 120,
  alias: 40,
  number: 20,
  choicesMin: 2,
  choicesMax: 10,
  bodyBytes: 1024 * 1024,
} as const;

export const ATI_LINK_KEY_RE = /^atk1_[A-Za-z0-9_-]{43}$/;
export const ATI_STUDENT_TOKEN_RE = /^[0-9a-f]{64}$/;
export const ATI_CHOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const ATI_NOTE_KEY_RE = /^[a-z]+(:[0-9a-f]{16})?$/;
export const ATI_RECEIPT_CODE_RE = /^[2-9A-HJ-NP-Z]{6}$/i;

/**
 * Text as ATIMATH accepts it: no control characters (tab, newline and carriage return stay), no half of a
 * surrogate pair, trimmed, at most `max` UTF-16 units. ATIMATH refuses a whole request over one such character,
 * so they are removed here and never block a link. Emoji and mathematical letters are complete pairs and stay.
 */
export function atiText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\p{Cs}/gu, '').trim();
  // Cutting at `max` may split a pair in two: drop the orphan.
  return clean.slice(0, max).replace(/\p{Cs}/gu, '').trim();
}

export function atiEnabled(env: AtiWorkerEnv): boolean {
  return env.ATI_LINK_ENABLED === '1' && usableAtiSecret(env.ATI_BAEUM_LINK_SECRET);
}

/** Only https endpoints (or localhost while developing) are ever called. */
export function atiEndpoint(env: AtiWorkerEnv): string {
  const raw = (env.ATI_LINK_ENDPOINT || '').trim();
  if (!raw) return ATI_DEFAULT_ENDPOINT;
  try {
    const u = new URL(raw);
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (u.protocol === 'https:' || (local && u.protocol === 'http:' && env.APP_ENV !== 'production')) return u.toString();
  } catch {
    // fall through
  }
  return ATI_DEFAULT_ENDPOINT;
}
