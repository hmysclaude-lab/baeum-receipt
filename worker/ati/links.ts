import { sbAdminFetch } from '../auth.ts';
import { buildRoomMeta, isCaseScoped, type LiveReceiptRow } from '../routes/live.ts';
import type { LiveItemKey } from '../../src/lib/live/protocol.ts';
import { ATI_LIMITS, ATI_RECEIPT_CODE_RE, atiEnabled, atiText, type AtiWorkerEnv } from './config.ts';
import { AtiError, atiLinkClose, atiLinkUpsert, type AtiTeacherIdent } from './client.ts';
import { newStudentToken, openAtiSecret, sealAtiSecret } from './secretBox.ts';
import { buildAtiSlides, type AtiSourceReceipt } from './slides.ts';

/**
 * A "link" is one ATIMATH run for one student: per student case when the receipts share case notes, else per
 * receipt (docs/integration/ATI-BAEUM-LINK-v1.md §1-2). This module keeps the link rows and talks to ATIMATH
 * when a receipt needs a slide that is not there yet.
 */

export interface TeacherAtiSettingsRow {
  teacher_id: string;
  enabled: boolean;
  default_on: boolean;
  link_key_sealed: string | null;
  link_key_mask: string | null;
  consent_version: string | null;
  consent_at: string | null;
  account_label: string | null;
  checked_at: string | null;
}

export interface AtiLinkSlide {
  screenId: string;
  dashboardUrl: string;
}

export interface AtiLinkRow {
  id: string;
  teacher_id: string;
  case_id: string | null;
  receipt_id: string | null;
  status: 'pending' | 'active' | 'closed';
  student_token_sealed: string;
  am_run_id: string | null;
  am_participant_id: string | null;
  entry_url: string | null;
  dashboard_url: string | null;
  slides: Record<string, AtiLinkSlide>;
  last_error: string | null;
}

/** A receipt as the link code reads it: the live-room facts plus what names the ATIMATH run. */
export interface AtiReceiptRow extends LiveReceiptRow {
  stage: string;
  created_at: string;
  share_token: string;
  student_label: string | null;
  unit_label: string | null;
  ati_enabled: boolean;
}

export const ATI_RECEIPT_SELECT =
  'id,teacher_id,case_id,live_scope,expires_at,share_enabled,memo_enabled,reveal_answers,answer_key,snapshot,stage,created_at,share_token,student_label,unit_label,ati_enabled';

export type AtiUnit = { caseId: string } | { receiptId: string };

const enc = encodeURIComponent;
const json = async <T>(res: Response): Promise<T[]> => ((await res.json().catch(() => [])) as T[]) ?? [];

/** The unit a receipt's link belongs to: the same grouping as its live room. */
export function atiUnitOf(row: Pick<LiveReceiptRow, 'id' | 'case_id' | 'live_scope'>): AtiUnit {
  return isCaseScoped(row) ? { caseId: row.case_id as string } : { receiptId: row.id };
}

/** Note key of one pad slot of a receipt (`problem`, `variant:<hash>`, or the slot name without case notes). */
export function atiNoteKey(row: LiveReceiptRow, slot: LiveItemKey): string | null {
  const meta = buildRoomMeta(row);
  return meta.items.includes(slot) ? (meta.notes?.[slot] ?? slot) : null;
}

/* ------------------------------------------------------------------ settings */

export async function loadAtiSettings(env: AtiWorkerEnv, teacherId: string): Promise<TeacherAtiSettingsRow | null> {
  const res = await sbAdminFetch(env, `/rest/v1/teacher_ati_settings?teacher_id=eq.${enc(teacherId)}&select=*`);
  if (!res.ok) throw new Error(`ati settings lookup ${res.status}`);
  return (await json<TeacherAtiSettingsRow>(res))[0] ?? null;
}

export async function saveAtiSettings(env: AtiWorkerEnv, teacherId: string, patch: Partial<Omit<TeacherAtiSettingsRow, 'teacher_id'>>): Promise<TeacherAtiSettingsRow> {
  const res = await sbAdminFetch(env, '/rest/v1/teacher_ati_settings?on_conflict=teacher_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ teacher_id: teacherId, ...patch }),
  });
  if (!res.ok) throw new Error(`ati settings save ${res.status}`);
  const row = (await json<TeacherAtiSettingsRow>(res))[0];
  if (!row) throw new Error('ati settings save: empty');
  return row;
}

/**
 * The teacher's e-mail if they have a Google identity with that same address, else null. Accounts that only ever
 * used a magic link are not asserted to ATIMATH by e-mail: they link with a key instead.
 */
export async function googleEmailOf(env: AtiWorkerEnv, teacherId: string): Promise<string | null> {
  const res = await sbAdminFetch(env, `/auth/v1/admin/users/${enc(teacherId)}`);
  if (!res.ok) return null;
  const user = (await res.json().catch(() => null)) as {
    email?: unknown;
    email_confirmed_at?: unknown;
    identities?: Array<{ provider?: unknown; identity_data?: { email?: unknown; email_verified?: unknown } | null }> | null;
  } | null;
  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  if (!email || !user?.email_confirmed_at) return null;
  const google = (user.identities ?? []).some(
    (i) => i?.provider === 'google' && typeof i.identity_data?.email === 'string' && i.identity_data.email.trim().toLowerCase() === email && i.identity_data.email_verified !== false,
  );
  return google ? email : null;
}

/** How to name this teacher to ATIMATH: their link key when one is stored, else their Google e-mail. */
export async function teacherIdent(env: AtiWorkerEnv, settings: TeacherAtiSettingsRow | null, teacherId: string): Promise<AtiTeacherIdent | null> {
  const key = await openAtiSecret(settings?.link_key_sealed, env.KEY_ENCRYPTION_SECRET, 'link-key', teacherId);
  if (key) return { mode: 'key', key };
  const email = await googleEmailOf(env, teacherId);
  return email ? { mode: 'google', email } : null;
}

/* ------------------------------------------------------------------ rows */

/** Shared, unexpired receipts of a unit that asked for ATIMATH, oldest first. */
export async function loadUnitReceipts(env: AtiWorkerEnv, unit: AtiUnit): Promise<AtiReceiptRow[]> {
  const now = enc(new Date().toISOString());
  const scope = 'caseId' in unit ? `case_id=eq.${enc(unit.caseId)}&live_scope=eq.case` : `id=eq.${enc(unit.receiptId)}`;
  const res = await sbAdminFetch(
    env,
    `/rest/v1/receipts?${scope}&ati_enabled=eq.true&memo_enabled=eq.true&share_enabled=eq.true&expires_at=gt.${now}&select=${ATI_RECEIPT_SELECT}&order=created_at.asc&limit=200`,
  );
  if (!res.ok) throw new Error(`ati receipts lookup ${res.status}`);
  const rows = await json<AtiReceiptRow>(res);
  // A receipt that left its case scope (or never had one) is its own unit.
  return 'caseId' in unit ? rows.filter(isCaseScoped) : rows.filter((r) => !isCaseScoped(r));
}

const unitFilter = (unit: AtiUnit) => ('caseId' in unit ? `case_id=eq.${enc(unit.caseId)}` : `receipt_id=eq.${enc(unit.receiptId)}`);

export async function findOpenLink(env: AtiWorkerEnv, unit: AtiUnit): Promise<AtiLinkRow | null> {
  const res = await sbAdminFetch(env, `/rest/v1/ati_links?${unitFilter(unit)}&status=neq.closed&select=*&limit=1`);
  if (!res.ok) throw new Error(`ati link lookup ${res.status}`);
  return (await json<AtiLinkRow>(res))[0] ?? null;
}

export async function findLinkById(env: AtiWorkerEnv, id: string): Promise<AtiLinkRow | null> {
  const res = await sbAdminFetch(env, `/rest/v1/ati_links?id=eq.${enc(id)}&select=*&limit=1`);
  if (!res.ok) throw new Error(`ati link lookup ${res.status}`);
  return (await json<AtiLinkRow>(res))[0] ?? null;
}

async function patchLink(env: AtiWorkerEnv, id: string, patch: Partial<AtiLinkRow>): Promise<AtiLinkRow | null> {
  const res = await sbAdminFetch(env, `/rest/v1/ati_links?id=eq.${enc(id)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`ati link update ${res.status}`);
  return (await json<AtiLinkRow>(res))[0] ?? null;
}

async function createLink(env: AtiWorkerEnv, teacherId: string, unit: AtiUnit): Promise<AtiLinkRow | null> {
  const id = crypto.randomUUID();
  const sealed = await sealAtiSecret(newStudentToken(), env.KEY_ENCRYPTION_SECRET, 'student-token', id);
  const res = await sbAdminFetch(env, '/rest/v1/ati_links', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      id,
      teacher_id: teacherId,
      case_id: 'caseId' in unit ? unit.caseId : null,
      receipt_id: 'receiptId' in unit ? unit.receiptId : null,
      status: 'pending',
      student_token_sealed: sealed,
    }),
  });
  if (res.status === 409) return findOpenLink(env, unit); // another request made it first
  if (!res.ok) throw new Error(`ati link create ${res.status}`);
  return (await json<AtiLinkRow>(res))[0] ?? null;
}

/* ------------------------------------------------------------------ ensure */

export type AtiEnsureFailure = 'off' | 'no_receipts' | 'no_account' | 'consent' | 'not_ready' | 'unavailable';

export type AtiEnsureResult =
  | { ok: true; link: AtiLinkRow; token: string; receipts: AtiReceiptRow[]; omitted: string[] }
  | { ok: false; reason: AtiEnsureFailure; message: string };

const FAILURE_TEXT: Record<AtiEnsureFailure, string> = {
  off: 'ATIMATH 연동이 꺼져 있습니다.',
  no_receipts: '이 영수증은 더 이상 ATIMATH로 열 수 없습니다.',
  no_account: 'ATIMATH 계정을 찾지 못했습니다. 설정에서 ATIMATH 연동을 다시 확인해 주세요.',
  consent: 'ATIMATH 연동의 보호자 동의 확인이 필요합니다. 설정에서 다시 확인해 주세요.',
  not_ready: 'ATIMATH에서 수업을 열 수 있는 상태가 아닙니다.',
  unavailable: 'ATIMATH에 연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.',
};

const fail = (reason: AtiEnsureFailure, message?: string): AtiEnsureResult => ({ ok: false, reason, message: message || FAILURE_TEXT[reason] });

function failureOf(err: unknown): AtiEnsureResult {
  if (!(err instanceof AtiError)) return fail('unavailable');
  if (err.code === 'BAEUM_NO_TEACHER') return fail('no_account');
  if (err.code === 'BAEUM_CONSENT_REQUIRED' || err.code === 'BAEUM_CONSENT_STALE') return fail('consent');
  if (err.code === 'BAEUM_TEACHER_NOT_READY') return fail('not_ready', err.message);
  return fail('unavailable');
}

/** Title and alias leave through `atiText` too (see config.ts). */
const clip = atiText;

/**
 * Makes sure ATIMATH has a run for this unit with a slide for every note its receipts show. Calls ATIMATH only
 * when something is missing; an up-to-date link costs two small reads.
 */
export async function ensureAtiLink(env: AtiWorkerEnv, teacherId: string, unit: AtiUnit, retried = false): Promise<AtiEnsureResult> {
  const settings = await loadAtiSettings(env, teacherId);
  if (!settings?.enabled) return fail('off');
  const receipts = await loadUnitReceipts(env, unit);
  if (!receipts.length) return fail('no_receipts');

  let link = await findOpenLink(env, unit);
  const sources: AtiSourceReceipt[] = receipts.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    snapshot: r.snapshot || {},
    answerKey: r.answer_key,
    notes: buildRoomMeta(r).notes ?? {},
  }));
  const plan = buildAtiSlides(sources, Object.keys(link?.slides ?? {}));
  if (!plan.slides.length) return fail('no_receipts');

  if (!link) link = await createLink(env, teacherId, unit);
  if (!link) return fail('unavailable');
  const token = await openAtiSecret(link.student_token_sealed, env.KEY_ENCRYPTION_SECRET, 'student-token', link.id);
  if (!token) return fail('unavailable');
  if (link.status === 'active' && link.entry_url && plan.slides.every((s) => link?.slides?.[s.noteKey])) {
    return { ok: true, link, token, receipts, omitted: plan.omitted };
  }

  const ident = await teacherIdent(env, settings, teacherId);
  if (!ident) return fail('no_account');
  const consent =
    settings.consent_version && settings.consent_at
      ? ({ confirmed: true, version: settings.consent_version, at: new Date(settings.consent_at).toISOString() } as const)
      : null;
  if (!consent && ident.mode === 'google') return fail('consent');

  const first = receipts[0];
  const snap = (first.snapshot || {}) as { unitLabel?: unknown; title?: unknown; studentLabel?: unknown };
  const expiresAt = receipts.map((r) => r.expires_at).sort().at(-1) as string;
  const input = {
    id: link.id,
    title: clip(first.unit_label, ATI_LIMITS.title) || clip(snap.unitLabel, ATI_LIMITS.title) || clip(snap.title, ATI_LIMITS.title) || '질문 영수증',
    student: { alias: clip(first.student_label, ATI_LIMITS.alias) || clip(snap.studentLabel, ATI_LIMITS.alias) || '학생', number: '' },
    studentToken: token,
    expiresAt,
    slides: plan.slides,
  };
  try {
    let made;
    try {
      made = await atiLinkUpsert(env, ident, consent, input);
    } catch (err) {
      // A link key carries its own, current confirmation in ATIMATH. An older confirmation stored here (from
      // the time before the key) must not stand in its way: ask again without ours.
      if (!(err instanceof AtiError && err.code === 'BAEUM_CONSENT_STALE' && ident.mode === 'key' && consent)) throw err;
      made = await atiLinkUpsert(env, ident, null, input);
    }
    const slides: Record<string, AtiLinkSlide> = { ...(link.slides ?? {}) };
    for (const [noteKey, s] of Object.entries(made.slides)) slides[noteKey] = { screenId: s.screenId, dashboardUrl: s.dashboardUrl };
    const saved = await patchLink(env, link.id, {
      status: 'active',
      am_run_id: made.runId,
      am_participant_id: made.participantId,
      entry_url: made.entryUrl,
      dashboard_url: made.dashboardUrl,
      slides,
      last_error: null,
    });
    return saved ? { ok: true, link: saved, token, receipts, omitted: plan.omitted } : fail('unavailable');
  } catch (err) {
    const code = err instanceof AtiError ? err.code : 'ERROR';
    if (code === 'BAEUM_LINK_CLOSED' && !retried) {
      // ATIMATH closed this run (or we asked it to): start a fresh link for the unit.
      await patchLink(env, link.id, { status: 'closed', last_error: code });
      return ensureAtiLink(env, teacherId, unit, true);
    }
    await patchLink(env, link.id, { last_error: code }).catch(() => null);
    return failureOf(err);
  }
}

/** The address the student is sent to (contract §5), or null when the link has no slide for that note yet. */
export function atiEntryUrl(link: AtiLinkRow, token: string, noteKey: string, receiptCode: string): string | null {
  const slide = link.slides?.[noteKey];
  if (!link.entry_url || !slide?.screenId) return null;
  const frag = new URLSearchParams({ t: token, s: slide.screenId });
  if (ATI_RECEIPT_CODE_RE.test(receiptCode)) frag.set('c', receiptCode.toUpperCase());
  return `${link.entry_url}#${frag.toString()}`;
}

/**
 * Closes the unit's link once none of its receipts is active any more (sharing turned off, expired, deleted).
 * ATIMATH is told best-effort; a failed notice is kept as `close_pending` for the nightly sweep.
 */
export async function closeAtiLinkIfUnused(env: AtiWorkerEnv, unit: AtiUnit, reason: 'expired' | 'revoked'): Promise<boolean> {
  if ((await loadUnitReceipts(env, unit)).length) return false;
  const link = await findOpenLink(env, unit);
  if (!link) return false;
  let pending: string | null = null;
  if (link.status === 'active') {
    try {
      await atiLinkClose(env, link.id, reason);
    } catch {
      pending = 'close_pending';
    }
  }
  await patchLink(env, link.id, { status: 'closed', last_error: pending });
  return true;
}

/** Nightly: tell ATIMATH about links we closed while it was unreachable. */
export async function retryPendingAtiCloses(env: AtiWorkerEnv): Promise<number> {
  const res = await sbAdminFetch(env, '/rest/v1/ati_links?status=eq.closed&last_error=eq.close_pending&select=id&limit=50');
  if (!res.ok) return 0;
  let done = 0;
  for (const row of await json<{ id: string }>(res)) {
    try {
      await atiLinkClose(env, row.id, 'expired');
      await patchLink(env, row.id, { last_error: null });
      done += 1;
    } catch {
      // still unreachable: next night
    }
  }
  return done;
}

/**
 * Nightly housekeeping (no-op while the feature is off): retry close notices ATIMATH missed, then close every
 * open link whose receipts have all stopped sharing, expired, or were deleted together with their case.
 */
export async function sweepAtiLinks(env: AtiWorkerEnv): Promise<number> {
  if (!atiEnabled(env)) return 0;
  let closed = await retryPendingAtiCloses(env);
  const res = await sbAdminFetch(env, '/rest/v1/ati_links?status=neq.closed&select=id,status,case_id,receipt_id&order=updated_at.asc&limit=200');
  if (!res.ok) return closed;
  for (const row of await json<Pick<AtiLinkRow, 'id' | 'status' | 'case_id' | 'receipt_id'>>(res)) {
    try {
      const unit: AtiUnit | null = row.case_id ? { caseId: row.case_id } : row.receipt_id ? { receiptId: row.receipt_id } : null;
      if (unit) {
        if (await closeAtiLinkIfUnused(env, unit, 'expired')) closed += 1;
        continue;
      }
      // The case or receipt row itself is gone: nothing can reach this link any more.
      let pending: string | null = null;
      if (row.status === 'active') {
        try {
          await atiLinkClose(env, row.id, 'revoked');
        } catch {
          pending = 'close_pending';
        }
      }
      await patchLink(env, row.id, { status: 'closed', last_error: pending });
      closed += 1;
    } catch {
      // one bad row must not stop the sweep
    }
  }
  return closed;
}
