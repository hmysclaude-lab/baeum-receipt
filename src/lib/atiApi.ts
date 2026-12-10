import { getAccessToken } from './supabase.ts';
import type { LiveItemKey } from './live/protocol.ts';

/**
 * Browser side of the ATIMATH 탐구 link (docs/integration/ATI-BAEUM-LINK-v1.md §8).
 * Teacher: settings card (link the ATIMATH account, confirm ATIMATH's consent text, default for new receipts).
 * Student: the ati button on a receipt asks the server for the ATIMATH address and goes there.
 */

/** ATIMATH's own wording for the guardian-consent confirmation. Show `text` as is, next to the checkbox. */
export interface AtiConsent {
  required: boolean;
  version: string;
  text: string;
}

export interface AtiSettings {
  /** False while the operator has the feature switched off: hide everything about ATIMATH. */
  available: boolean;
  enabled: boolean;
  /** New receipts start with 「ATIMATH 탐구로 풀기」 on. */
  defaultOn: boolean;
  hasKey: boolean;
  /** `atk1_••••abcd` — the stored key is never sent back. */
  keyMask: string | null;
  /** The account signed in with Google, so ATIMATH can find the same account without a key. */
  canUseGoogle: boolean;
  /** The teacher's name in ATIMATH, from the last successful check. */
  accountLabel: string | null;
  checkedAt: string | null;
  consentVersion: string | null;
  consentAt: string | null;
}

export interface AtiCheck {
  linked: boolean;
  /** How ATIMATH found the account. */
  mode: 'google' | 'key';
  account: { displayName: string };
  consent: AtiConsent;
}

/**
 * `code` tells the screen what to do next:
 *   NEEDS_KEY          not a Google account → ask for a link key
 *   CONSENT_REQUIRED   show `consent.text`, send its `version` back as `consentVersion`
 *   BAEUM_NO_TEACHER   no ATIMATH teacher for this account or key
 *   BAEUM_TEACHER_NOT_READY  `message` is ATIMATH's own sentence about what the teacher must do there
 */
export class AtiApiError extends Error {
  override readonly name = 'AtiApiError';
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly consent?: AtiConsent,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit = {}, auth = true): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (auth) {
    const token = await getAccessToken();
    if (!token) throw new AtiApiError('로그인이 필요합니다.', 401);
    headers.set('Authorization', `Bearer ${token}`);
  }
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch {
    throw new AtiApiError('서버와 연결이 끊어졌습니다. 네트워크 상태를 확인해 주세요.', 0);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new AtiApiError(
      String(data.error || `요청 실패 (${res.status})`),
      res.status,
      typeof data.code === 'string' ? data.code : typeof data.reason === 'string' ? data.reason : undefined,
      data.consent && typeof data.consent === 'object' ? (data.consent as AtiConsent) : undefined,
    );
  }
  return data as T;
}

const OFF: AtiSettings = {
  available: false,
  enabled: false,
  defaultOn: false,
  hasKey: false,
  keyMask: null,
  canUseGoogle: false,
  accountLabel: null,
  checkedAt: null,
  consentVersion: null,
  consentAt: null,
};

/** Current link settings. `available: false` (also on any failure to load) means: show nothing. */
export async function fetchAtiSettings(): Promise<AtiSettings> {
  try {
    const data = await call<Partial<AtiSettings>>('/api/settings/ati');
    return data.available ? ({ ...OFF, ...data } as AtiSettings) : OFF;
  } catch {
    return OFF;
  }
}

/** Asks ATIMATH whether it knows this teacher (with `key` if given, else the stored key, else the Google account). */
export function checkAtiLink(key?: string): Promise<AtiCheck> {
  return call<AtiCheck>('/api/settings/ati/check', { method: 'POST', body: JSON.stringify(key ? { key } : {}) });
}

export interface AtiSettingsPatch {
  enabled?: boolean;
  defaultOn?: boolean;
  /** A new link key to store, or null to remove the stored one. */
  key?: string | null;
  /** The `consent.version` the teacher has just ticked. */
  consentVersion?: string;
}

export function saveAtiSettings(patch: AtiSettingsPatch): Promise<AtiSettings> {
  return call<AtiSettings>('/api/settings/ati', { method: 'PUT', body: JSON.stringify(patch) });
}

/** What the public receipt says about its ati button (`fetchPublicReceipt().ati`). */
export interface PublicAtiInfo {
  /** `pending`: the ATIMATH slide is made when the button is first pressed (takes a moment longer). */
  status: 'ready' | 'pending';
  items: LiveItemKey[];
}

/**
 * The ATIMATH address for this receipt's student and problem. Go there with `location.assign(url)` (the address
 * carries the student's entry token after `#`; do not log it or put it in the page).
 */
export async function openAtiForReceipt(token: string, item?: LiveItemKey): Promise<string> {
  const res = await call<{ url: string }>(
    `/api/public/receipts/${encodeURIComponent(token)}/ati/open`,
    { method: 'POST', body: JSON.stringify(item ? { item } : {}) },
    false,
  );
  return res.url;
}
