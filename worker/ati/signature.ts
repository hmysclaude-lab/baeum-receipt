/**
 * Server-to-server request signing between 배움잇다 and ATIMATH (docs/integration/ATI-BAEUM-LINK-v1.md §3).
 *
 *   X-Ati-Link-Timestamp: <unix seconds>
 *   X-Ati-Link-Signature: v1=<hex(HMAC-SHA256(secret, base))>
 *   base = "v1\n" + timestamp + "\n" + direction + "\n" + target + "\n" + sha256hex(rawBody)
 *
 * `target` is "POST <action>" towards ATIMATH and "<METHOD> <pathname>" towards 배움잇다. The direction is part of
 * the signed text, so a request captured in one direction can never be replayed in the other.
 */

export type AtiDirection = 'baeum>atimath' | 'atimath>baeum';

export const ATI_TIMESTAMP_HEADER = 'X-Ati-Link-Timestamp';
export const ATI_SIGNATURE_HEADER = 'X-Ati-Link-Signature';
export const ATI_MAX_SKEW_SECONDS = 300;
/** The shared secret must be long enough to be a real secret (32 random bytes is ~43 base64url characters). */
export const ATI_SECRET_MIN_LENGTH = 32;

const encoder = new TextEncoder();

function toHex(bytes: ArrayBuffer): string {
  let out = '';
  for (const b of new Uint8Array(bytes)) out += b.toString(16).padStart(2, '0');
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length !== 64 || !/^[0-9a-f]+$/.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

async function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

async function signingBase(timestamp: string, direction: AtiDirection, target: string, body: string): Promise<Uint8Array> {
  return encoder.encode(['v1', timestamp, direction, target, await sha256Hex(body)].join('\n'));
}

export function usableAtiSecret(secret: string | undefined): secret is string {
  return typeof secret === 'string' && secret.length >= ATI_SECRET_MIN_LENGTH;
}

export interface AtiSignInput {
  direction: AtiDirection;
  target: string;
  body: string;
  /** Unix seconds; defaults to now. */
  timestamp?: number;
}

/** Headers to attach to an outgoing request. */
export async function signAtiRequest(secret: string, input: AtiSignInput): Promise<Record<string, string>> {
  const timestamp = String(Math.floor(input.timestamp ?? Date.now() / 1000));
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), await signingBase(timestamp, input.direction, input.target, input.body));
  return { [ATI_TIMESTAMP_HEADER]: timestamp, [ATI_SIGNATURE_HEADER]: `v1=${toHex(mac)}` };
}

export interface AtiVerifyInput {
  direction: AtiDirection;
  target: string;
  body: string;
  timestampHeader: string | null;
  signatureHeader: string | null;
  /** Unix seconds; defaults to now. */
  now?: number;
}

/**
 * True only for a well-formed, fresh signature made with `secret`. The comparison runs inside WebCrypto
 * (`subtle.verify`), which is constant-time; every failure looks the same to the caller.
 */
export async function verifyAtiRequest(secret: string | undefined, input: AtiVerifyInput): Promise<boolean> {
  if (!usableAtiSecret(secret)) return false;
  const ts = input.timestampHeader ?? '';
  if (!/^\d{9,11}$/.test(ts)) return false;
  const now = Math.floor(input.now ?? Date.now() / 1000);
  if (Math.abs(now - Number(ts)) > ATI_MAX_SKEW_SECONDS) return false;
  const match = /^v1=([0-9a-f]{64})$/.exec(input.signatureHeader ?? '');
  const mac = match ? fromHex(match[1]) : null;
  if (!mac) return false;
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), mac, await signingBase(ts, input.direction, input.target, input.body));
  } catch {
    return false;
  }
}
