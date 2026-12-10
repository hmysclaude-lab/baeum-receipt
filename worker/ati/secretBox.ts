/**
 * Encryption at rest for the two secrets the ATIMATH link stores: the teacher's link key and each link's student
 * entry token. Same building blocks as the personal API keys (HKDF-SHA256 → AES-256-GCM from
 * KEY_ENCRYPTION_SECRET) with its own HKDF label, and the purpose + owner bound in as additional data, so a
 * ciphertext copied to another row or another purpose does not decrypt.
 *
 * Stored form: "v1.<iv base64url>.<ciphertext base64url>".
 */

export type AtiSecretPurpose = 'link-key' | 'student-token';

const encoder = new TextEncoder();
const HKDF_INFO = 'baeum-receipt/ati-link/v1';

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (const b of view) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(text: string): Uint8Array {
  const pad = text.length % 4 === 0 ? '' : '='.repeat(4 - (text.length % 4));
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.length < 16) throw new Error('KEY_ENCRYPTION_SECRET is not configured.');
  const base = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(HKDF_INFO) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const aad = (purpose: AtiSecretPurpose, owner: string) => encoder.encode(`${purpose}\n${owner}`);

export async function sealAtiSecret(plaintext: string, secret: string | undefined, purpose: AtiSecretPurpose, owner: string): Promise<string> {
  const key = await deriveKey(secret ?? '');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(purpose, owner) }, key, encoder.encode(plaintext));
  return `v1.${b64url(iv)}.${b64url(cipher)}`;
}

/** Null when the value is not ours, was moved to another owner or purpose, or the master secret changed. */
export async function openAtiSecret(sealed: string | null | undefined, secret: string | undefined, purpose: AtiSecretPurpose, owner: string): Promise<string | null> {
  const parts = typeof sealed === 'string' ? sealed.split('.') : [];
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  try {
    const key = await deriveKey(secret ?? '');
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(parts[1]), additionalData: aad(purpose, owner) }, key, fromB64url(parts[2]));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

/** 64 lowercase hex characters from 32 random bytes: the student entry token format ATIMATH accepts. */
export function newStudentToken(): string {
  let out = '';
  for (const b of crypto.getRandomValues(new Uint8Array(32))) out += b.toString(16).padStart(2, '0');
  return out;
}

/** Shows only the fixed prefix and the last four characters of a link key. */
export function maskLinkKey(key: string): string {
  return `atk1_••••${key.slice(-4)}`;
}
