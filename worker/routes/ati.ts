import { checkRateLimit, clientIpFromRequest, hasSupabaseConfig, sbAdminFetch, type AuthUser } from '../auth.ts';
import { jsonResponse, readBodyCapped } from '../securityHeaders.ts';
import { buildRoomMeta, callRoom, type LiveReceiptRow } from './live.ts';
import type { LiveItemKey } from '../../src/lib/live/protocol.ts';
import { ATI_LIMITS, ATI_LINK_KEY_RE, ATI_NOTE_KEY_RE, atiEnabled, type AtiWorkerEnv } from '../ati/config.ts';
import { AtiError, atiLinkStatus, type AtiLinkStatus, type AtiTeacherIdent } from '../ati/client.ts';
import { EX_MAX_POINTS, EX_MAX_STROKES } from '../ati/inkMerge.ts';
import {
  ATI_RECEIPT_SELECT,
  atiEntryUrl,
  atiNoteKey,
  atiUnitOf,
  closeAtiLinkIfUnused,
  ensureAtiLink,
  findLinkById,
  findOpenLink,
  googleEmailOf,
  loadAtiSettings,
  loadUnitReceipts,
  saveAtiSettings,
  teacherIdent,
  type AtiLinkRow,
  type AtiReceiptRow,
  type AtiUnit,
  type TeacherAtiSettingsRow,
} from '../ati/links.ts';
import { maskLinkKey, sealAtiSecret } from '../ati/secretBox.ts';
import { ATI_SIGNATURE_HEADER, ATI_TIMESTAMP_HEADER, verifyAtiRequest } from '../ati/signature.ts';

export { sweepAtiLinks } from '../ati/links.ts';

/**
 * 배움잇다 ↔ ATIMATH 탐구 연동 routes (docs/integration/ATI-BAEUM-LINK-v1.md). All of them answer 404 while the
 * feature is off (`ATI_LINK_ENABLED` / shared secret).
 *
 * ATIMATH → us  POST /api/integrations/ati/v1/links/:linkId/notes/:noteKey/ink     (signed)
 *               POST /api/integrations/ati/v1/links/:linkId/submissions            (signed)
 * Student       POST /api/public/receipts/:token/ati/open                          → { url }
 * Teacher       GET|PUT /api/settings/ati, POST /api/settings/ati/check
 */

const NO_STORE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
const INK_RE = /^\/api\/integrations\/ati\/v1\/links\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/notes\/([^/]{1,80})\/ink$/i;
const SUBMIT_RE = /^\/api\/integrations\/ati\/v1\/links\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/submissions$/i;
const SLOTS: readonly LiveItemKey[] = ['problem', 'reconstructed'];

const notFound = () => jsonResponse({ error: 'not_found' }, 404, NO_STORE);

function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ ATIMATH → 배움잇다 */

/**
 * The same path may reach us with the note key's ':' percent-encoded or not (proxies differ), so the signature is
 * checked against the path as received and against both spellings of that one segment. They name the same target.
 */
function signedTargets(pathname: string, noteSegment: string | null): string[] {
  const out = new Set([`POST ${pathname}`]);
  const decoded = noteSegment === null ? null : safeDecode(noteSegment);
  if (noteSegment !== null && decoded !== null) {
    out.add(`POST ${pathname.replace(`/notes/${noteSegment}/`, `/notes/${encodeURIComponent(decoded)}/`)}`);
    out.add(`POST ${pathname.replace(`/notes/${noteSegment}/`, `/notes/${decoded}/`)}`);
  }
  return [...out];
}

function unitOfLink(link: AtiLinkRow): AtiUnit | null {
  if (link.case_id) return { caseId: link.case_id };
  if (link.receipt_id) return { receiptId: link.receipt_id };
  return null;
}

/** The first active receipt of the link that shows this note, with the slot it shows it in. */
function receiptForNote(receipts: readonly AtiReceiptRow[], noteKey: string): AtiReceiptRow | null {
  for (const r of receipts) for (const slot of SLOTS) if (atiNoteKey(r, slot) === noteKey) return r;
  return null;
}

export async function handleAtiIntegrationRoute(request: Request, env: AtiWorkerEnv): Promise<Response> {
  if (!atiEnabled(env) || !hasSupabaseConfig(env)) return notFound();
  const { pathname } = new URL(request.url);
  const inkMatch = INK_RE.exec(pathname);
  const submitMatch = inkMatch ? null : SUBMIT_RE.exec(pathname);
  if (!inkMatch && !submitMatch) return notFound();
  if (request.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405, NO_STORE);

  const body = await readBodyCapped(request, ATI_LIMITS.bodyBytes);
  if (!body.ok) return jsonResponse({ error: 'too_large' }, 413, NO_STORE);

  // Signature first: nothing below runs, and nothing is revealed, for an unsigned caller.
  const noteSegment = inkMatch ? inkMatch[2] : null;
  let signed = false;
  for (const target of signedTargets(pathname, noteSegment)) {
    signed = await verifyAtiRequest(env.ATI_BAEUM_LINK_SECRET, {
      direction: 'atimath>baeum',
      target,
      body: body.text,
      timestampHeader: request.headers.get(ATI_TIMESTAMP_HEADER),
      signatureHeader: request.headers.get(ATI_SIGNATURE_HEADER),
    });
    if (signed) break;
  }
  if (!signed) return jsonResponse({ error: 'unauthorized' }, 401, NO_STORE);

  const linkId = (inkMatch ?? submitMatch)![1].toLowerCase();
  if (!checkRateLimit(`ati:in:${linkId}`, 300, 60_000)) return jsonResponse({ error: 'rate_limited' }, 429, { ...NO_STORE, 'Retry-After': '30' });

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body.text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    payload = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: 'bad_request' }, 400, NO_STORE);
  }
  const noteKey = inkMatch ? safeDecode(inkMatch[2]) : typeof payload.noteKey === 'string' ? payload.noteKey : null;
  if (!noteKey || !ATI_NOTE_KEY_RE.test(noteKey)) return notFound();

  try {
    const link = await findLinkById(env, linkId);
    if (!link) return notFound();
    const unit = unitOfLink(link);
    if (link.status === 'closed' || !unit) return jsonResponse({ error: 'link_closed' }, 410, NO_STORE);
    const receipts = await loadUnitReceipts(env, unit);
    if (!receipts.length) {
      // Every receipt of this link stopped sharing or expired: the link is over. Tell ATIMATH with 410 from now on.
      await closeAtiLinkIfUnused(env, unit, 'expired').catch(() => false);
      return jsonResponse({ error: 'link_closed' }, 410, NO_STORE);
    }
    const row = receiptForNote(receipts, noteKey);
    if (!row) return notFound();

    if (inkMatch) {
      const strokes = payload.strokes;
      if (Array.isArray(strokes)) {
        let points = 0;
        for (const s of strokes) points += Array.isArray((s as { points?: unknown })?.points) ? (s as { points: unknown[] }).points.length : 0;
        if (strokes.length > EX_MAX_STROKES || points > EX_MAX_POINTS) return jsonResponse({ error: 'too_large' }, 413, NO_STORE);
      }
      const res = await callRoom(env, row, '/ext/ink', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // `link`: the room keeps what ATIMATH holds per run, so a new run for the same note starts over. The run
        // is named too, because ATIMATH can make a run again under the same link id.
        body: JSON.stringify({ note: noteKey, link: `${linkId}:${link.am_run_id ?? ''}`, mode: payload.mode, seq: payload.seq, strokes, keepIds: payload.keepIds }),
      });
      return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE } });
    }
    const res = await callRoom(env, row, '/ext/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: noteKey, eventId: payload.eventId, submittedAt: payload.submittedAt, answer: payload.answer ?? null }),
    });
    return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE } });
  } catch (err) {
    console.error('ati_integration_failed', err instanceof Error ? err.message : 'error');
    return jsonResponse({ error: 'unavailable' }, 503, { ...NO_STORE, 'Retry-After': '60' });
  }
}

/* ------------------------------------------------------------------ student: the ati button */

async function loadSharedReceipt(env: AtiWorkerEnv, token: string): Promise<AtiReceiptRow | null> {
  const now = encodeURIComponent(new Date().toISOString());
  const res = await sbAdminFetch(
    env,
    `/rest/v1/receipts?share_token=eq.${encodeURIComponent(token)}&share_enabled=eq.true&expires_at=gt.${now}&select=${ATI_RECEIPT_SELECT}`,
  );
  if (!res.ok) throw new Error(`receipt lookup ${res.status}`);
  return (((await res.json().catch(() => [])) as AtiReceiptRow[]) ?? [])[0] ?? null;
}

export interface PublicAtiInfo {
  /** `ready`: the ATIMATH slide exists. `pending`: it is made when the button is first pressed. */
  status: 'ready' | 'pending';
  items: LiveItemKey[];
}

type AtiFacts = LiveReceiptRow & { ati_enabled?: boolean | null };

/** What the student's receipt page needs to show the ati button. Undefined = no button. */
export async function publicAtiInfo(env: AtiWorkerEnv, row: AtiFacts): Promise<PublicAtiInfo | undefined> {
  if (!atiEnabled(env) || !row.ati_enabled || !row.memo_enabled) return undefined;
  const meta = buildRoomMeta(row);
  if (!meta.items.length) return undefined;
  try {
    const settings = await loadAtiSettings(env, row.teacher_id);
    if (!settings?.enabled) return undefined;
    const link = await findOpenLink(env, atiUnitOf(row));
    const ready = link?.status === 'active' && meta.items.every((slot) => Boolean(link.slides?.[meta.notes?.[slot] ?? slot]));
    return { status: ready ? 'ready' : 'pending', items: meta.items };
  } catch {
    return undefined;
  }
}

/** POST /api/public/receipts/:token/ati/open → the ATIMATH address for this receipt's student. */
export async function handlePublicAtiOpen(request: Request, env: AtiWorkerEnv, token: string): Promise<Response> {
  if (!atiEnabled(env) || !hasSupabaseConfig(env)) return notFound();
  if (request.method !== 'POST') return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405, NO_STORE);
  // A whole school can sit behind one address and press within the same minute, so the limit per address is
  // generous; one receipt belongs to one student and is pressed a few times at most.
  if (!checkRateLimit(`ati:open:${clientIpFromRequest(request)}`, 300, 60_000) || !checkRateLimit(`ati:open:t:${token}`, 12, 60_000)) {
    return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429, NO_STORE);
  }
  const body = await readBodyCapped(request, 2_000);
  let wanted: unknown = null;
  if (body.ok && body.text) {
    try {
      wanted = (JSON.parse(body.text) as { item?: unknown } | null)?.item ?? null;
    } catch {
      wanted = null;
    }
  }
  try {
    const row = await loadSharedReceipt(env, token);
    if (!row) return jsonResponse({ error: '만료되었거나 비공개로 전환된 영수증입니다.' }, 404, NO_STORE);
    const items = buildRoomMeta(row).items;
    if (!row.ati_enabled || !row.memo_enabled || !items.length) return notFound();
    const slot = items.find((i) => i === wanted) ?? items[0];
    const noteKey = atiNoteKey(row, slot);
    // `verify`: the run may have ended on ATIMATH's side since the address was stored (see AtiEnsureOptions).
    const ensured = await ensureAtiLink(env, row.teacher_id, atiUnitOf(row), { verify: true });
    if (!ensured.ok) {
      // The student cannot fix any of these; the teacher sees the reason in their settings. A lesson the teacher
      // closed in ATIMATH is said as it is: it goes on when the teacher reopens it.
      const status = ensured.reason === 'unavailable' ? 503 : 409;
      const error = ensured.reason === 'run_closed' ? '선생님이 ATIMATH 수업을 닫았어요. 선생님이 다시 열면 이어서 할 수 있어요.' : 'ATIMATH를 열 수 없습니다. 선생님께 알려 주세요.';
      return jsonResponse({ error, reason: ensured.reason }, status, NO_STORE);
    }
    const url = noteKey ? atiEntryUrl(ensured.link, ensured.token, noteKey, row.share_token) : null;
    if (!url) return jsonResponse({ error: '이 문항은 ATIMATH로 열 수 없습니다.', reason: 'no_slide' }, 409, NO_STORE);
    return jsonResponse({ url }, 200, NO_STORE);
  } catch (err) {
    console.error('ati_open_failed', err instanceof Error ? err.message : 'error');
    return jsonResponse({ error: 'ATIMATH에 연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.', reason: 'unavailable' }, 503, NO_STORE);
  }
}

/* ------------------------------------------------------------------ teacher: settings */

export interface AtiSettingsView {
  /** False while the operator has the feature switched off: the settings card is hidden. */
  available: boolean;
  enabled: boolean;
  defaultOn: boolean;
  hasKey: boolean;
  keyMask: string | null;
  /** This account signed in with Google, so ATIMATH can find the same account without a key. */
  canUseGoogle: boolean;
  accountLabel: string | null;
  checkedAt: string | null;
  consentVersion: string | null;
  consentAt: string | null;
}

async function settingsView(env: AtiWorkerEnv, userId: string, row: TeacherAtiSettingsRow | null): Promise<AtiSettingsView> {
  return {
    available: true,
    enabled: Boolean(row?.enabled),
    defaultOn: Boolean(row?.default_on),
    hasKey: Boolean(row?.link_key_sealed),
    keyMask: row?.link_key_mask ?? null,
    canUseGoogle: (await googleEmailOf(env, userId).catch(() => null)) !== null,
    accountLabel: row?.account_label ?? null,
    checkedAt: row?.checked_at ?? null,
    consentVersion: row?.consent_version ?? null,
    consentAt: row?.consent_at ?? null,
  };
}

const TEACHER_TEXT: Record<string, string> = {
  BAEUM_NO_TEACHER: 'ATIMATH에서 이 계정을 찾지 못했습니다. 같은 구글 계정으로 ATIMATH에 가입했는지 확인하거나, ATIMATH에서 연동 키를 발급해 붙여넣어 주세요.',
  BAEUM_LINK_DISABLED: 'ATIMATH 쪽 연동이 아직 켜져 있지 않습니다.',
  BAEUM_AUTH: 'ATIMATH와의 연결 설정에 문제가 있습니다. 운영자에게 알려 주세요.',
};

function atiFailure(err: unknown): Response {
  if (err instanceof AtiError) {
    const message = err.code === 'BAEUM_TEACHER_NOT_READY' ? err.message : (TEACHER_TEXT[err.code] ?? 'ATIMATH에 연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.');
    return jsonResponse({ error: message, code: err.code }, err.retryable ? 503 : 409, NO_STORE);
  }
  console.error('ati_settings_failed', err instanceof Error ? err.message : 'error');
  return jsonResponse({ error: 'ATIMATH 연동 설정을 처리하지 못했습니다.' }, 500, NO_STORE);
}

const NEEDS_KEY = '이 계정은 구글 로그인이 아니어서 자동으로 연결할 수 없습니다. ATIMATH에서 연동 키를 발급해 붙여넣어 주세요.';

async function parseBody(request: Request): Promise<Record<string, unknown> | null> {
  const body = await readBodyCapped(request, 4_000);
  if (!body.ok) return null;
  try {
    const parsed = JSON.parse(body.text || '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** GET|PUT /api/settings/ati and POST /api/settings/ati/check (`subpath` is '' or '/check'). */
export async function handleAtiSettingsRoute(request: Request, env: AtiWorkerEnv, user: AuthUser, subpath: string): Promise<Response> {
  if (!atiEnabled(env)) {
    return request.method === 'GET' && subpath === '' ? jsonResponse({ available: false }, 200, NO_STORE) : notFound();
  }
  try {
    const current = await loadAtiSettings(env, user.id);

    if (subpath === '' && request.method === 'GET') return jsonResponse(await settingsView(env, user.id, current), 200, NO_STORE);

    if (subpath === '/check' && request.method === 'POST') {
      const body = await parseBody(request);
      if (!body) return jsonResponse({ error: '요청 형식이 올바르지 않습니다.' }, 400, NO_STORE);
      let ident: AtiTeacherIdent | null;
      if (typeof body.key === 'string' && body.key.trim()) {
        const key = body.key.trim();
        if (!ATI_LINK_KEY_RE.test(key)) return jsonResponse({ error: '연동 키 형식이 올바르지 않습니다. ATIMATH에서 복사한 키를 그대로 붙여넣어 주세요.' }, 400, NO_STORE);
        ident = { mode: 'key', key };
      } else {
        ident = await teacherIdent(env, current, user.id);
      }
      if (!ident) return jsonResponse({ error: NEEDS_KEY, code: 'NEEDS_KEY' }, 409, NO_STORE);
      const status = await atiLinkStatus(env, ident);
      return jsonResponse({ linked: status.linked, mode: ident.mode, account: status.teacher, consent: status.consent }, 200, NO_STORE);
    }

    if (subpath === '' && request.method === 'PUT') {
      const body = await parseBody(request);
      if (!body) return jsonResponse({ error: '요청 형식이 올바르지 않습니다.' }, 400, NO_STORE);
      const patch: Partial<Omit<TeacherAtiSettingsRow, 'teacher_id'>> = {};
      let next: TeacherAtiSettingsRow | null = current;

      if (body.key === null) {
        patch.link_key_sealed = null;
        patch.link_key_mask = null;
      } else if (typeof body.key === 'string') {
        const key = body.key.trim();
        if (!ATI_LINK_KEY_RE.test(key)) return jsonResponse({ error: '연동 키 형식이 올바르지 않습니다. ATIMATH에서 복사한 키를 그대로 붙여넣어 주세요.' }, 400, NO_STORE);
        patch.link_key_sealed = await sealAtiSecret(key, env.KEY_ENCRYPTION_SECRET, 'link-key', user.id);
        patch.link_key_mask = maskLinkKey(key);
      }
      if (typeof body.defaultOn === 'boolean') patch.default_on = body.defaultOn;
      if (body.enabled === false) patch.enabled = false;

      const wantsOn = body.enabled === true || (body.enabled === undefined && Boolean(current?.enabled) && 'key' in body);
      if (wantsOn) {
        // Turning it on (or changing the key while on) must be confirmed against ATIMATH with the new facts.
        const preview = { ...(current ?? ({} as TeacherAtiSettingsRow)), ...patch } as TeacherAtiSettingsRow;
        const ident = await teacherIdent(env, preview, user.id);
        if (!ident) return jsonResponse({ error: NEEDS_KEY, code: 'NEEDS_KEY' }, 409, NO_STORE);
        const status: AtiLinkStatus = await atiLinkStatus(env, ident);
        if (!status.linked) return jsonResponse({ error: TEACHER_TEXT.BAEUM_NO_TEACHER, code: 'BAEUM_NO_TEACHER' }, 409, NO_STORE);
        const justConfirmed = typeof body.consentVersion === 'string' && body.consentVersion === status.consent.version;
        const stillValid = Boolean(current?.consent_at) && current?.consent_version === status.consent.version;
        if (status.consent.required && !justConfirmed && !stillValid) {
          return jsonResponse({ error: '보호자 동의 확인이 필요합니다.', code: 'CONSENT_REQUIRED', consent: status.consent }, 409, NO_STORE);
        }
        if (justConfirmed) {
          patch.consent_version = status.consent.version;
          patch.consent_at = new Date().toISOString();
        }
        patch.enabled = true;
        patch.account_label = status.teacher.displayName || null;
        patch.checked_at = new Date().toISOString();
      }
      if (Object.keys(patch).length) next = await saveAtiSettings(env, user.id, patch);
      return jsonResponse(await settingsView(env, user.id, next), 200, NO_STORE);
    }

    return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405, NO_STORE);
  } catch (err) {
    return atiFailure(err);
  }
}

/* ------------------------------------------------------------------ teacher: 「탐구에서 보기」 */

/**
 * ATIMATH dashboard addresses for the teacher's inbox: one read for all of this teacher's active links, then a
 * lookup per (receipt, slot). Empty when the feature is off.
 */
export async function loadAtiDashboardLookup(env: AtiWorkerEnv, teacherId: string): Promise<(row: LiveReceiptRow, slot: LiveItemKey) => string | undefined> {
  const none = () => undefined;
  if (!atiEnabled(env)) return none;
  try {
    const res = await sbAdminFetch(
      env,
      `/rest/v1/ati_links?teacher_id=eq.${encodeURIComponent(teacherId)}&status=eq.active&select=case_id,receipt_id,slides&order=updated_at.desc&limit=500`,
    );
    if (!res.ok) return none;
    const links = ((await res.json().catch(() => [])) as Array<Pick<AtiLinkRow, 'case_id' | 'receipt_id' | 'slides'>>) ?? [];
    const byUnit = new Map<string, AtiLinkRow['slides']>();
    for (const l of links) byUnit.set(l.case_id ? `case:${l.case_id}` : `receipt:${l.receipt_id}`, l.slides ?? {});
    return (row, slot) => {
      const unit = atiUnitOf(row);
      const slides = byUnit.get('caseId' in unit ? `case:${unit.caseId}` : `receipt:${unit.receiptId}`);
      const noteKey = atiNoteKey(row, slot);
      return (noteKey && slides?.[noteKey]?.dashboardUrl) || undefined;
    };
  } catch {
    return none;
  }
}
