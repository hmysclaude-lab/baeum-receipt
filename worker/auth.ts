import type { WorkerEnv } from './env.ts';

export interface AuthUser {
  id: string;
  email: string;
  role: 'master' | 'teacher';
  accessToken: string;
}

export class AuthServiceUnavailableError extends Error {
  override readonly name = 'AuthServiceUnavailableError';
  constructor(message = '인증 서버와 연결할 수 없습니다.') {
    super(message);
  }
}

export function hasSupabaseConfig(env: WorkerEnv): boolean {
  return Boolean(env.SUPABASE_URL && env.SUPABASE_ANON_KEY && env.SUPABASE_SERVICE_ROLE_KEY);
}

function emailInList(email: string, listRaw?: string): boolean {
  if (!listRaw?.trim() || !email) return false;
  const target = email.trim().toLowerCase();
  return listRaw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .includes(target);
}

export function isMasterEmail(email: string, env: Pick<WorkerEnv, 'MASTER_EMAILS'>): boolean {
  return emailInList(email, env.MASTER_EMAILS);
}

/** The subset of a Supabase Auth user record this app reads (from /auth/v1/user or the admin API). */
export interface SupabaseUserRecord {
  id?: string;
  email?: string | null;
  email_confirmed_at?: string | null;
  is_anonymous?: boolean;
  created_at?: string | null;
  last_sign_in_at?: string | null;
  app_metadata?: {
    role?: unknown;
    is_master?: unknown;
    provider?: unknown;
    providers?: unknown;
    access?: unknown;
    access_decided_at?: unknown;
  } | null;
  user_metadata?: { full_name?: unknown; name?: unknown } | null;
}

/**
 * `approved`: may use the app. `pending`: signed up, waiting for a master. `rejected`: a master
 * declined or revoked the account. `ineligible`: anonymous or unconfirmed email (cannot be approved).
 */
export type AccessState = 'approved' | 'pending' | 'rejected' | 'ineligible';
export type AccessSource = 'master-role' | 'master-email' | 'approved' | 'allowlist' | null;

export interface AccessDecision {
  state: AccessState;
  role: 'master' | 'teacher' | null;
  source: AccessSource;
}

/**
 * Single source of truth for who may use the app. Order matters:
 * master (app_metadata or MASTER_EMAILS) > teacher role set by a master > env allowlist > rejected > pending.
 */
export function classifyAccess(
  data: SupabaseUserRecord | null | undefined,
  env: Pick<WorkerEnv, 'MASTER_EMAILS' | 'ALLOWED_TEACHER_EMAILS'>,
): AccessDecision {
  const meta = data?.app_metadata || {};
  const provider = typeof meta.provider === 'string' ? meta.provider.toLowerCase() : '';
  if (!data?.id || !data.email_confirmed_at || data.is_anonymous === true || provider === 'anonymous') {
    return { state: 'ineligible', role: null, source: null };
  }
  const email = (data.email || '').trim().toLowerCase();
  const rawRole = typeof meta.role === 'string' ? meta.role.trim().toLowerCase() : '';
  if (rawRole === 'master' || meta.is_master === true) {
    return { state: 'approved', role: 'master', source: 'master-role' };
  }
  if (isMasterEmail(email, env)) {
    return { state: 'approved', role: 'master', source: 'master-email' };
  }
  if (rawRole === 'teacher') {
    return { state: 'approved', role: 'teacher', source: 'approved' };
  }
  if (emailInList(email, env.ALLOWED_TEACHER_EMAILS)) {
    return { state: 'approved', role: 'teacher', source: 'allowlist' };
  }
  if (meta.access === 'rejected') {
    return { state: 'rejected', role: null, source: null };
  }
  return { state: 'pending', role: null, source: null };
}

/**
 * Resolves the bearer token to its Supabase user without checking approval.
 * Returns null for a missing/invalid token; throws AuthServiceUnavailableError when Supabase is unreachable.
 */
export async function fetchSupabaseUser(
  request: Request,
  env: WorkerEnv,
): Promise<{ token: string; user: SupabaseUserRecord } | null> {
  const auth = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match) return null;
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;
  const token = match[1].trim();
  if (!token || token.length > 8192) return null;

  let res: Response;
  try {
    res = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/user`, {
      method: 'GET',
      signal: AbortSignal.timeout(8_000),
      headers: {
        apikey: env.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
      },
    });
  } catch (err) {
    console.error('supabase_auth_fetch_failed', err);
    throw new AuthServiceUnavailableError();
  }

  if (res.status >= 500 || res.status === 429) {
    throw new AuthServiceUnavailableError();
  }
  if (!res.ok) return null;

  const user = (await res.json().catch(() => null)) as SupabaseUserRecord | null;
  if (!user?.id) return null;
  return { token, user };
}

/**
 * Verifies Supabase JWT and enforces teacher/master role authorization:
 * - Must have confirmed email (`email_confirmed_at`), not anonymous
 * - Must be approved by `classifyAccess` (master role/email, teacher role set by a master, or env allowlist)
 */
export async function verifyTeacherAuth(request: Request, env: WorkerEnv): Promise<AuthUser | null> {
  const resolved = await fetchSupabaseUser(request, env);
  if (!resolved) return null;
  const decision = classifyAccess(resolved.user, env);
  if (decision.state !== 'approved' || !decision.role || !resolved.user.id) return null;
  const email = (resolved.user.email || '').trim().toLowerCase();
  return { id: resolved.user.id, email, role: decision.role, accessToken: resolved.token };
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
  return fetch(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(15_000),
    headers,
  });
}

// ============================================================================
// Per-isolate sliding-window rate limiter (defense-in-depth alongside CF WAF)
// ============================================================================
const rateBuckets = new Map<string, number[]>();
/** A school at its busiest leaves a few keys per student. */
const RATE_BUCKETS_MAX = 20_000;
/** The longest window any caller uses: an older bucket is empty for all of them. */
const RATE_WINDOW_MAX_MS = 10 * 60_000;
const RATE_SWEEP_MS = 10_000;
let rateSweptAt = 0;

/** The hits of a key inside the window, oldest first. Trimmed in place: a school's list can be long. */
function rateHits(key: string, windowMs: number, now: number): number[] {
  const hits = rateBuckets.get(key) ?? [];
  const cutoff = now - windowMs;
  let old = 0;
  while (old < hits.length && hits[old] <= cutoff) old += 1;
  if (old) hits.splice(0, old);
  return hits;
}

/** Whether a key is at its limit, without counting a hit. */
export function isRateLimited(key: string, maxHits: number, windowMs: number): boolean {
  return rateHits(key, windowMs, Date.now()).length >= maxHits;
}

export function checkRateLimit(key: string, maxHits: number, windowMs: number): boolean {
  const now = Date.now();
  const hits = rateHits(key, windowMs, now);
  if (hits.length >= maxHits) return false;
  hits.push(now);
  rateBuckets.set(key, hits);
  // Bounded map eviction to avoid unbounded growth in long-lived isolates
  if (rateBuckets.size > RATE_BUCKETS_MAX && now - rateSweptAt > RATE_SWEEP_MS) {
    rateSweptAt = now;
    for (const [k, list] of rateBuckets.entries()) {
      if (!list.length || list[list.length - 1] <= now - RATE_WINDOW_MAX_MS) rateBuckets.delete(k);
    }
  }
  return true;
}

const EDGE_IP_RE = /^[0-9a-f.:]{3,45}$/i;

/**
 * re.atimath.app is served by a proxy Worker in another Cloudflare account. Cloudflare gives every request
 * from such a Worker the same CF-Connecting-IP, so all visitors would share one rate-limit bucket.
 * The proxy sends the visitor's address together with a shared key; the address counts only when the key matches.
 */
export async function withTrustedClientIp(request: Request, env: Pick<WorkerEnv, 'EDGE_CLIENT_IP_KEY'>): Promise<Request> {
  const sentKey = request.headers.get('X-Atimath-Edge-Key');
  const sentIp = request.headers.get('X-Atimath-Edge-Client-Ip');
  if (sentKey === null && sentIp === null) return request;
  const headers = new Headers(request.headers);
  headers.delete('X-Atimath-Edge-Key');
  headers.delete('X-Atimath-Edge-Client-Ip');
  const key = env.EDGE_CLIENT_IP_KEY?.trim() ?? '';
  if (key.length >= 32 && sentKey && sentIp && EDGE_IP_RE.test(sentIp)) {
    const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
    const [expected, actual] = await Promise.all([digest(key), digest(sentKey)]);
    let diff = 0;
    for (let i = 0; i < expected.length; i += 1) diff |= expected[i] ^ actual[i];
    if (diff === 0) headers.set('CF-Connecting-IP', sentIp);
  }
  return new Request(request, { headers });
}

export function clientIpFromRequest(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

// ============================================================================
// HKDF + AES-256-GCM + AAD encryption for Tier 3 teacher personal API keys
// ============================================================================
const HKDF_SALT = new TextEncoder().encode('baeum-receipt-byok-salt-v1');

async function deriveAesKeyHkdf(secret: string, keyVersion = 1): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HKDF' },
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_SALT,
      info: new TextEncoder().encode(`baeum-receipt:teacher-api-key:v${keyVersion}`),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function buildKeyAad(teacherId: string, provider: string, keyVersion: number): Uint8Array {
  return new TextEncoder().encode(`${teacherId}:${provider}:v${keyVersion}`);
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

export interface KeyEncryptionContext {
  teacherId: string;
  provider: 'anthropic' | 'gemini';
  keyVersion?: number;
}

export async function encryptPersonalKey(
  plaintext: string,
  secret: string,
  ctx: KeyEncryptionContext,
): Promise<{ encryptedKey: string; keyIv: string; keyMask: string; keyVersion: number }> {
  if (!secret || secret.length < 16) {
    throw new Error('KEY_ENCRYPTION_SECRET is not configured.');
  }
  const keyVersion = ctx.keyVersion ?? 1;
  const key = await deriveAesKeyHkdf(secret, keyVersion);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const aad = buildKeyAad(ctx.teacherId, ctx.provider, keyVersion);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad.buffer as ArrayBuffer },
    key,
    encoded,
  );
  const mask =
    plaintext.length > 11
      ? `${plaintext.slice(0, 7)}••••${plaintext.slice(-4)}`
      : `${plaintext.slice(0, 3)}••••`;
  return {
    encryptedKey: toBase64(cipher),
    keyIv: toBase64(iv),
    keyMask: mask,
    keyVersion,
  };
}

export async function decryptPersonalKey(
  encryptedKey: string,
  keyIv: string,
  secret: string,
  ctx: KeyEncryptionContext,
): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new Error('KEY_ENCRYPTION_SECRET is not configured.');
  }
  const keyVersion = ctx.keyVersion ?? 1;
  const key = await deriveAesKeyHkdf(secret, keyVersion);
  const iv = fromBase64(keyIv);
  const data = fromBase64(encryptedKey);
  const aad = buildKeyAad(ctx.teacherId, ctx.provider, keyVersion);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer, additionalData: aad.buffer as ArrayBuffer },
    key,
    data.buffer as ArrayBuffer,
  );
  return new TextDecoder().decode(plain);
}
