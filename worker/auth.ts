import type { WorkerEnv } from './env.ts';

export interface AuthUser {
  id: string;
  email: string;
  accessToken: string;
}

export function hasSupabaseConfig(env: WorkerEnv): boolean {
  return Boolean(env.SUPABASE_URL && env.SUPABASE_ANON_KEY && env.SUPABASE_SERVICE_ROLE_KEY);
}

export async function verifyTeacherAuth(request: Request, env: WorkerEnv): Promise<AuthUser | null> {
  const auth = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match) return null;
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;
  const token = match[1].trim();
  if (!token) return null;

  const res = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/user`, {
    method: 'GET',
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as { id?: string; email?: string } | null;
  if (!data?.id) return null;
  return { id: data.id, email: data.email || '', accessToken: token };
}

export async function sbAdminFetch(
  env: WorkerEnv,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('SUPABASE_NOT_CONFIGURED');
  }
  const url = `${env.SUPABASE_URL.replace(/\/$/, '')}${path}`;
  const headers = new Headers(init.headers || {});
  headers.set('apikey', env.SUPABASE_SERVICE_ROLE_KEY);
  headers.set('Authorization', `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
  if (!headers.has('Content-Type') && init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(url, { ...init, headers });
}

// ============================================================================
// AES-256-GCM encryption for Tier 3 teacher personal API keys (WebCrypto)
// ============================================================================
async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const bytes = new TextEncoder().encode(secret);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function toBase64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export async function encryptPersonalKey(
  plaintext: string,
  secret: string,
): Promise<{ encryptedKey: string; keyIv: string; keyMask: string }> {
  if (!secret || secret.length < 16) {
    throw new Error('KEY_ENCRYPTION_SECRET is not configured.');
  }
  const key = await deriveAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  const mask =
    plaintext.length > 11
      ? `${plaintext.slice(0, 7)}••••${plaintext.slice(-4)}`
      : `${plaintext.slice(0, 3)}••••`;
  return {
    encryptedKey: toBase64(cipher),
    keyIv: toBase64(iv),
    keyMask: mask,
  };
}

export async function decryptPersonalKey(
  encryptedKey: string,
  keyIv: string,
  secret: string,
): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new Error('KEY_ENCRYPTION_SECRET is not configured.');
  }
  const key = await deriveAesKey(secret);
  const iv = fromBase64(keyIv);
  const data = fromBase64(encryptedKey);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    key,
    data.buffer as ArrayBuffer,
  );
  return new TextDecoder().decode(plain);
}
