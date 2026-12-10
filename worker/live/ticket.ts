/**
 * Short-lived teacher tickets for joining a receipt room over WebSocket.
 * Browsers cannot put an Authorization header on a WebSocket, so the teacher first calls an authenticated
 * endpoint and gets `<payload>.<hmac>` valid for 60 s, bound to one receipt and one teacher.
 */

const TICKET_TTL_MS = 60_000;
const enc = new TextEncoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < u8.length; i += 1) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  // Domain-separated from the personal-key encryption use of the same secret.
  return crypto.subtle.importKey('raw', enc.encode(`baeum-live-ticket:v1:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

export async function signLiveTicket(
  secret: string,
  claims: { receiptId: string; teacherId: string },
  now = Date.now(),
): Promise<{ ticket: string; expiresAt: number }> {
  const exp = now + TICKET_TTL_MS;
  const payload = b64url(enc.encode(JSON.stringify({ r: claims.receiptId, t: claims.teacherId, e: exp })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(payload));
  return { ticket: `${payload}.${b64url(sig)}`, expiresAt: exp };
}

/** Returns the teacher id when the ticket is authentic, unexpired and for `receiptId`; otherwise null. */
export async function verifyLiveTicket(
  secret: string,
  ticket: string,
  receiptId: string,
  now = Date.now(),
): Promise<string | null> {
  if (typeof ticket !== 'string' || ticket.length > 600) return null;
  const [payload, sig] = ticket.split('.');
  if (!payload || !sig) return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64url(sig), enc.encode(payload));
  } catch {
    return null;
  }
  if (!ok) return null;
  try {
    const c = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as { r?: string; t?: string; e?: number };
    if (c.r !== receiptId || typeof c.t !== 'string' || typeof c.e !== 'number' || c.e < now) return null;
    return c.t;
  } catch {
    return null;
  }
}
