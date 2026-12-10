import { atiEndpoint, type AtiWorkerEnv } from './config.ts';
import { signAtiRequest, usableAtiSecret } from './signature.ts';
import type { FigureSpec } from '../../src/lib/figure/spec.ts';

/**
 * Calls to ATIMATH (docs/integration/ATI-BAEUM-LINK-v1.md §4). One signed POST per call: exactly the signed bytes
 * go out, with `Content-Type: application/json` and no Authorization / Origin / apikey headers.
 */

/** How a call identifies the teacher: the link key they pasted, or their Google-verified e-mail. */
export type AtiTeacherIdent = { mode: 'key'; key: string } | { mode: 'google'; email: string };

export interface AtiConsent {
  required: boolean;
  version: string;
  text: string;
}

export interface AtiLinkStatus {
  linked: boolean;
  teacher: { displayName: string };
  consent: AtiConsent;
}

export type AtiSlideBlock =
  | { kind: 'text'; content: string }
  | { kind: 'figure'; spec: FigureSpec; alt?: string }
  | { kind: 'choices'; choices: Array<{ id: string; text: string }> }
  | { kind: 'answer'; format: 'text' | 'math' | 'essay'; prompt?: string };

export interface AtiSlide {
  noteKey: string;
  title: string;
  blocks: AtiSlideBlock[];
  hint?: string;
}

export interface AtiLinkUpsertInput {
  id: string;
  title: string;
  student: { alias: string; number: string };
  studentToken: string;
  expiresAt: string;
  slides: AtiSlide[];
}

export interface AtiLinkUpsertResult {
  linkId: string;
  runId: string;
  activityId: string;
  participantId: string;
  entryUrl: string;
  dashboardUrl: string;
  slides: Record<string, { screenId: string; dashboardUrl: string; index?: number; created?: boolean }>;
}

/** A refusal or failure from ATIMATH. `code` is its error code, or one of ours for transport problems. */
export class AtiError extends Error {
  override readonly name = 'AtiError';
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
  /** Worth trying again later without changing anything. */
  get retryable(): boolean {
    if (this.code === 'ATI_REDIRECTED' || this.code === 'ATI_NOT_CONFIGURED') return false; // a setting to fix, not a hiccup
    return this.status === 429 || this.status >= 500 || this.code === 'ATI_TIMEOUT' || this.code === 'ATI_UNREACHABLE';
  }
}

const CALL_TIMEOUT_MS = 8_000;

async function callAtimath<T>(env: AtiWorkerEnv, action: string, payload: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
  const secret = env.ATI_BAEUM_LINK_SECRET;
  if (!usableAtiSecret(secret)) throw new AtiError('ATI_NOT_CONFIGURED', 503, 'ATIMATH 연동이 설정되지 않았습니다.');
  const body = JSON.stringify({ action, ...payload });
  const headers = { 'Content-Type': 'application/json', ...(await signAtiRequest(secret, { direction: 'baeum>atimath', target: `POST ${action}`, body })) };
  let res: Response;
  try {
    // `redirect: 'manual'`, not 'error': workerd only accepts "follow" and "manual" (anything else throws before
    // the request leaves). A redirect is refused below, so the signed body never travels to another address.
    res = await fetch(atiEndpoint(env), { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    console.error('ati_call_failed', action, err instanceof Error ? err.name : 'error');
    throw new AtiError(timedOut ? 'ATI_TIMEOUT' : 'ATI_UNREACHABLE', 504, 'ATIMATH에 연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.');
  }
  if (res.status >= 300 && res.status < 400) {
    throw new AtiError('ATI_REDIRECTED', 502, 'ATIMATH 주소 설정을 확인해 주세요.');
  }
  const json = (await res.json().catch(() => null)) as { data?: unknown; error?: { code?: unknown; message?: unknown } } | null;
  if (res.ok && json && typeof json === 'object' && 'data' in json && json.data && typeof json.data === 'object') return json.data as T;
  const code = typeof json?.error?.code === 'string' ? json.error.code : res.ok ? 'ATI_BAD_RESPONSE' : `HTTP_${res.status}`;
  const message = typeof json?.error?.message === 'string' ? json.error.message.slice(0, 300) : 'ATIMATH가 요청을 처리하지 못했습니다.';
  throw new AtiError(code, res.ok ? 502 : res.status, message);
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

export async function atiLinkStatus(env: AtiWorkerEnv, teacher: AtiTeacherIdent): Promise<AtiLinkStatus> {
  const data = await callAtimath<Record<string, unknown>>(env, 'baeumLinkStatus', { teacher });
  const consent = (data.consent ?? {}) as Record<string, unknown>;
  const who = (data.teacher ?? {}) as Record<string, unknown>;
  return {
    linked: data.linked === true,
    teacher: { displayName: str(who.displayName, 80) },
    consent: { required: consent.required !== false, version: str(consent.version, 40), text: str(consent.text, 1_000) },
  };
}

/** ATIMATH pages we may send a browser to: https on atimath.app only. Anything else is dropped. */
function atimathUrl(v: unknown): string {
  const raw = str(v, 600);
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && (u.hostname === 'atimath.app' || u.hostname.endsWith('.atimath.app')) ? u.toString() : '';
  } catch {
    return '';
  }
}

export async function atiLinkUpsert(
  env: AtiWorkerEnv,
  teacher: AtiTeacherIdent,
  consent: { confirmed: true; version: string; at: string } | null,
  link: AtiLinkUpsertInput,
  timeoutMs?: number,
): Promise<AtiLinkUpsertResult> {
  const data = await callAtimath<Record<string, unknown>>(env, 'baeumLinkUpsert', { teacher, ...(consent ? { consent } : {}), link }, timeoutMs);
  const slides: AtiLinkUpsertResult['slides'] = {};
  for (const [noteKey, raw] of Object.entries((data.slides ?? {}) as Record<string, unknown>)) {
    const s = (raw ?? {}) as Record<string, unknown>;
    const screenId = str(s.screenId, 80);
    if (screenId) slides[noteKey] = { screenId, dashboardUrl: atimathUrl(s.dashboardUrl) };
  }
  const out: AtiLinkUpsertResult = {
    linkId: str(data.linkId, 80),
    runId: str(data.runId, 80),
    activityId: str(data.activityId, 80),
    participantId: str(data.participantId, 80),
    entryUrl: atimathUrl(data.entryUrl),
    dashboardUrl: atimathUrl(data.dashboardUrl),
    slides,
  };
  if (!out.runId || !out.entryUrl || out.linkId !== link.id) throw new AtiError('ATI_BAD_RESPONSE', 502, 'ATIMATH 응답을 이해하지 못했습니다.');
  return out;
}

export async function atiLinkClose(env: AtiWorkerEnv, linkId: string, reason: 'expired' | 'revoked'): Promise<void> {
  await callAtimath<Record<string, unknown>>(env, 'baeumLinkClose', { linkId, reason });
}
