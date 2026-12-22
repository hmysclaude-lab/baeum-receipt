import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const isSupabaseConfigured = Boolean(url && anonKey && !url.includes('YOUR-PROJECT'));

const EMBEDDED_IN_APP_BROWSER_RE =
  /(KAKAOTALK|NAVER|Instagram|FBAN|FBAV|FB_IAB|Line\/|DaumApps|Everytime|Band\/|;\s*wv\))/i;

let client: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient | null {
  if (!isSupabaseConfigured) return null;
  if (!client) {
    client = createClient(url!, anonKey!, {
      auth: {
        flowType: 'pkce',
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    });
  }
  return client;
}

export async function getAccessToken(): Promise<string | null> {
  const sb = getSupabase();
  if (!sb) return null;
  const { data } = await sb.auth.getSession();
  return data.session?.access_token ?? null;
}

/**
 * Signs out and says whether this device still holds a session. The auth library does not throw on a dropped
 * connection or a 5xx: it returns the error and keeps the session, which on a shared PC opens the account for the next
 * person. Then only this device is signed out (`local` removes the stored session before it asks the server).
 */
export async function signOutThisDevice(): Promise<boolean> {
  const sb = getSupabase();
  if (!sb) return true;
  try {
    const { error } = await sb.auth.signOut();
    if (error) await sb.auth.signOut({ scope: 'local' });
  } catch {
    await sb.auth.signOut({ scope: 'local' }).catch(() => undefined);
  }
  try {
    const { data, error } = await sb.auth.getSession();
    return !data.session && !error;
  } catch {
    return false;
  }
}

/**
 * Detects embedded in-app WebViews (KakaoTalk, Naver, Instagram, Line, etc.)
 * where Google OAuth rejects sign-in with `403 disallowed_useragent`.
 */
export function isEmbeddedInAppBrowser(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  if (!ua) return false;
  return EMBEDDED_IN_APP_BROWSER_RE.test(ua);
}

export function translateOAuthError(code?: string | null, description?: string | null): string {
  const rawCode = (code || '').trim().toLowerCase();
  const rawDesc = (description || '').trim().toLowerCase();
  const combined = `${rawCode} ${rawDesc}`;

  if (combined.includes('disallowed_useragent')) {
    return '앱 내장 브라우저에서는 Google 로그인이 차단됩니다. 오른쪽 상단 메뉴에서 Safari 또는 Chrome으로 열어 로그인해 주세요.';
  }
  if (combined.includes('provider is not enabled') || rawCode === 'unsupported_provider') {
    return 'Google 로그인 제공자가 아직 활성화되지 않았습니다. 관리자에게 설정을 요청해 주세요.';
  }
  if (
    rawCode === 'access_denied' ||
    combined.includes('access_denied') ||
    combined.includes('user denied') ||
    combined.includes('canceled') ||
    combined.includes('cancelled')
  ) {
    return 'Google 로그인이 취소되었거나 권한 요청이 거절되었습니다. 다시 시도해 주세요.';
  }
  if (
    rawCode === 'bad_oauth_state' ||
    rawCode === 'invalid_state' ||
    rawCode === 'flow_state_expired' ||
    rawCode === 'flow_state_not_found' ||
    combined.includes('pkce') ||
    combined.includes('code verifier') ||
    combined.includes('oauth state')
  ) {
    return '로그인 보안 검증(PKCE)이 만료되었거나 다른 탭에서 열렸습니다. 같은 브라우저 창에서 다시 Google 로그인을 시도해 주세요.';
  }
  if (combined.includes('unable to exchange external code')) {
    return 'Google 인증 코드 확인에 실패했습니다. 잠시 후 다시 로그인해 주세요.';
  }
  if (rawCode === 'server_error' || rawCode === 'temporarily_unavailable') {
    return 'Google 인증 서버 응답이 지연되고 있습니다. 잠시 후 다시 시도해 주세요.';
  }
  return 'Google 로그인 처리 중 오류가 발생했습니다. 브라우저를 새로고침한 뒤 다시 시도해 주세요.';
}

export interface ParsedOAuthError {
  code: string;
  message: string;
}

export function parseOAuthErrorFromLocation(search: string, hash: string): ParsedOAuthError | null {
  const searchParams = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const hashClean = hash.startsWith('#') ? hash.slice(1) : hash;
  const hashParams = new URLSearchParams(hashClean.includes('=') ? hashClean : '');

  const errorCode =
    searchParams.get('error_code') ||
    searchParams.get('error') ||
    hashParams.get('error_code') ||
    hashParams.get('error');
  const errorDesc = searchParams.get('error_description') || hashParams.get('error_description');

  if (!errorCode && !errorDesc) return null;
  return {
    code: (errorCode || 'oauth_error').trim(),
    message: translateOAuthError(errorCode, errorDesc),
  };
}

/**
 * Reads OAuth callback error params from `?error=...` or `#error=...` and strips ONLY
 * error parameters from the URL bar (never stripping PKCE `?code=` before Supabase exchanges it).
 */
export function consumeOAuthErrorFromUrl(): ParsedOAuthError | null {
  if (typeof window === 'undefined') return null;
  const parsed = parseOAuthErrorFromLocation(window.location.search, window.location.hash);
  if (!parsed) return null;

  try {
    const urlObj = new URL(window.location.href);
    urlObj.searchParams.delete('error');
    urlObj.searchParams.delete('error_code');
    urlObj.searchParams.delete('error_description');
    if (urlObj.hash && /(?:^|[#&])(error|error_code|error_description)=/i.test(urlObj.hash)) {
      urlObj.hash = '';
    }
    const nextUrl = `${urlObj.pathname}${urlObj.search}${urlObj.hash}`;
    window.history.replaceState(null, '', nextUrl);
  } catch {
    // ignore history API failures in restricted contexts
  }
  return parsed;
}

export type GoogleSignInResult =
  | { ok: true }
  | { ok: false; reason: 'in_app_browser' | 'unconfigured' | 'oauth_error'; message: string };

export async function startGoogleSignIn(): Promise<GoogleSignInResult> {
  if (isEmbeddedInAppBrowser()) {
    return {
      ok: false,
      reason: 'in_app_browser',
      message:
        '카카오톡·네이버 등 앱 내장 브라우저에서는 Google 로그인이 차단될 수 있습니다. Safari 또는 Chrome에서 열어 로그인해 주세요.',
    };
  }
  const sb = getSupabase();
  if (!sb) {
    return {
      ok: false,
      reason: 'unconfigured',
      message: 'Supabase 인증 설정이 연결되면 Google 로그인이 활성화됩니다.',
    };
  }
  const { error } = await sb.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: window.location.origin,
      queryParams: {
        prompt: 'select_account',
      },
    },
  });
  if (error) {
    return {
      ok: false,
      reason: 'oauth_error',
      message: translateOAuthError(error.name, error.message),
    };
  }
  return { ok: true };
}
