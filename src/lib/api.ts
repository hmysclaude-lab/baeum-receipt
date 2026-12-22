import { mergeCaseEdits } from './caseMerge.ts';
import { ApiHttpError, executeAiJob, reconstructedItemRows, type AiJobInputs } from './aiJobExecute.ts';
export { ApiHttpError, FIGURE_RETRIES, GENERATION_REQUEST_MAX, parseExamBox, parseSourceProblem } from './aiJobExecute.ts';
import type {
  AccountAccessState,
  AiProviderStatus,
  MemberSummary,
  ReceiptSnapshot,
  StoredReceipt,
  StudentCase,
  TeacherPreferences,
} from '../types/domain.ts';
import { getAccessToken, getSupabase, isSupabaseConfigured } from './supabase.ts';
import { computeReviewReasons } from './reviewQueue.ts';
import { timeoutSignal } from './timeoutSignal.ts';
import type { LiveItemKey, ReceiptAnswerKey, ReceiptSibling } from './live/protocol.ts';
import type { PublicAtiInfo } from './atiApi.ts';

const LOCAL_CASES_KEY = 'baeum_receipt_cases_v1';
/** Which of the cases kept on this device the server has had, and in which version (`noteSaved`). */
const LOCAL_SAVED_KEY = 'baeum_receipt_saved_versions_v1';
const LOCAL_CACHE_OWNER_KEY = 'baeum_receipt_cache_owner_v1';
const LOCAL_RECEIPTS_KEY = 'baeum_receipt_receipts_v1';
const LOCAL_SERIAL_KEY = 'baeum_receipt_serial_v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const SHORT_CODE_RE = /^(?=.*[2-9])[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/i;
const LEGACY_RECEIPT_TOKEN_RE = /^[a-f0-9]{32}$/i;

function normalizeClientReceiptToken(raw: string): string {
  const cleaned = String(raw || '').trim();
  if (SHORT_CODE_RE.test(cleaned)) return cleaned.toUpperCase();
  if (LEGACY_RECEIPT_TOKEN_RE.test(cleaned)) return cleaned.toLowerCase();
  return cleaned;
}

function generateClientShortCode(): string {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    let code = '';
    for (let i = 0; i < 6; i += 1) code += SHORT_CODE_ALPHABET[bytes[i] & 31];
    if (SHORT_CODE_RE.test(code)) return code;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  let tail = '';
  for (let i = 0; i < 5; i += 1) tail += SHORT_CODE_ALPHABET[bytes[i] & 31];
  return `7${tail}`;
}

export class PersonalKeyRequiredClientError extends Error {
  override readonly name = 'PersonalKeyRequiredClientError';
  constructor(
    message: string,
    readonly tiersAttempted: string[],
  ) {
    super(message);
  }
}

export function clearLocalStudentCache(): void {
  try {
    localStorage.removeItem(LOCAL_CASES_KEY);
    localStorage.removeItem(LOCAL_SAVED_KEY);
    localStorage.removeItem(LOCAL_CACHE_OWNER_KEY);
    localStorage.removeItem(LOCAL_RECEIPTS_KEY);
    localStorage.removeItem(LOCAL_SERIAL_KEY);
  } catch {
    // ignore storage errors
  }
}

/**
 * "개인 키로 연결" accounts: when the server answered from the shared pool because the personal key failed,
 * tell the app shell (App listens for `baeum:ai-notice` and shows a toast).
 */
export function notifyAiFallback(data: Record<string, unknown>): void {
  const meta = data?.meta as { personalKeyFailed?: unknown } | undefined;
  if (meta?.personalKeyFailed !== true || typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('baeum:ai-notice', {
      detail: {
        kind: 'personal-key-fallback',
        message: '개인 API 키 오류로 공용 AI를 사용했어요. 설정에서 키를 확인해 주세요.',
      },
    }),
  );
}

async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  options?: { timeoutMs?: number; accessToken?: string },
): Promise<T> {
  const token = options?.accessToken ?? (await getAccessToken());
  const headers = new Headers(init.headers || {});
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const timeoutMs = options?.timeoutMs;
  const controller = timeoutMs && timeoutMs > 0 ? new AbortController() : null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (controller && timeoutMs) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers,
      signal: controller ? controller.signal : init.signal,
    });
  } catch (err) {
    if (timedOut || (err instanceof DOMException && err.name === 'AbortError')) {
      throw new ApiHttpError(
        'AI 응답이 예상보다 오래 걸려 요청을 멈췄습니다. 다시 시도하거나 [AI 없이 기본 질문 보기]를 이용해 주세요.',
        504,
      );
    }
    throw new Error('서버와 연결이 끊어졌습니다. 네트워크 상태를 확인하고 다시 시도해 주세요.');
  } finally {
    if (timer) clearTimeout(timer);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 402 && data.code === 'PERSONAL_KEY_REQUIRED') {
      throw new PersonalKeyRequiredClientError(
        String(data.error || '개인 API 키가 필요합니다.'),
        Array.isArray(data.tiersAttempted) ? data.tiersAttempted.map(String) : [],
      );
    }
    const serverError = data.error != null ? String(data.error).trim() : '';
    if (!serverError && (res.status === 502 || res.status === 504)) {
      throw new ApiHttpError(
        'AI 서버 응답 시간이 초과되었거나 일시적인 연결 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.',
        res.status,
      );
    }
    throw new ApiHttpError(serverError || `요청 실패 (${res.status})`, res.status);
  }
  notifyAiFallback(data);
  return data as T;
}

export async function fetchAiStatus(): Promise<AiProviderStatus> {
  const fallback: AiProviderStatus = {
    mode: 'local-offline',
    authState: 'signed_out',
    tier1Claude: { configured: false, available: false, model: 'claude-opus-5-5' },
    tier2Vertex: {
      configured: false,
      available: false,
      model: 'gemini-4-neon',
      thinkingLevel: 'XHIGH',
      fallbackModel: 'gemini-4-hydrogen',
    },
    tier3PersonalKey: { anthropicSaved: false, anthropicMask: null, geminiSaved: false, geminiMask: null },
    teacherDailyUsed: 0,
    teacherDailyLimit: 0,
    activeTier: 0,
    photoRetentionDays: 14,
  };
  const token = await getAccessToken();
  if (!token) return fallback;
  try {
    const status = await apiFetch<AiProviderStatus>('/api/ai/status');
    return { ...status, authState: 'authorized' };
  } catch (err) {
    if (err instanceof ApiHttpError && (err.status === 401 || err.status === 403)) {
      const accessState = await fetchAccessState().catch(() => undefined);
      return { ...fallback, authState: 'unauthorized', accessState };
    }
    return { ...fallback, authState: 'network_error' };
  }
}

/** The signed-in account's own approval state; undefined when it cannot be determined. */
export async function fetchAccessState(): Promise<AccountAccessState | undefined> {
  const res = await apiFetch<{ state?: string }>('/api/access/status');
  const s = res.state;
  return s === 'approved' || s === 'pending' || s === 'rejected' || s === 'unconfirmed' ? s : undefined;
}

/** Master only: every confirmed sign-up with its approval state, pending first. */
export async function fetchMembers(): Promise<{ members: MemberSummary[]; pendingCount: number; unconfirmedCount: number }> {
  const res = await apiFetch<{ members?: MemberSummary[]; pendingCount?: number; unconfirmedCount?: number }>(
    '/api/admin/members',
  );
  const members = Array.isArray(res.members) ? res.members : [];
  return {
    members,
    pendingCount: typeof res.pendingCount === 'number' ? res.pendingCount : members.filter((m) => m.state === 'pending').length,
    unconfirmedCount: typeof res.unconfirmedCount === 'number' ? res.unconfirmedCount : 0,
  };
}

/** Master only: approve a sign-up, or reject / revoke it. Returns the member's new summary. */
export async function decideMember(id: string, action: 'approve' | 'reject'): Promise<MemberSummary | null> {
  if (!UUID_RE.test(id)) throw new Error('잘못된 회원 ID입니다.');
  const res = await apiFetch<{ member?: MemberSummary | null }>(
    `/api/admin/members/${encodeURIComponent(id)}/${action}`,
    { method: 'POST' },
  );
  return res.member ?? null;
}

export function callScanAi(payload: AiJobInputs['scan']) {
  return executeAiJob('scan', payload, apiFetch);
}

export function callExpressAi(payload: AiJobInputs['express']) {
  return executeAiJob('express', payload, apiFetch);
}

export function callFeedbackAi(payload: AiJobInputs['feedback']) {
  return executeAiJob('feedback', payload, apiFetch);
}

export function callSimplerQuestionAi(payload: AiJobInputs['simpler-question']) {
  return executeAiJob('simpler-question', payload, apiFetch);
}

export async function callReconstructAi(payload: AiJobInputs['reconstruct']) {
  const result = await executeAiJob('reconstruct', payload, apiFetch);
  const { items } = result;
  // Persist reconstructed items to Supabase Postgres when authenticated
  const sb = getSupabase();
  if (sb && items.length > 0) {
    const { data: sess } = await sb.auth.getSession();
    const uid = sess.session?.user?.id;
    if (uid) {
      const validCaseId = payload.caseId && UUID_RE.test(payload.caseId) ? payload.caseId : null;
      const rowsToInsert = reconstructedItemRows(items, uid, { ...payload, caseId: validCaseId });
      const { error: recErr } = await sb.from('reconstructed_items').insert(rowsToInsert);
      if (recErr && validCaseId) {
        // Retry with case_id: null if case row has not synced yet (avoids composite FK failure dropping batch)
        const { error: retryErr } = await sb
          .from('reconstructed_items')
          .insert(rowsToInsert.map((row) => ({ ...row, case_id: null })));
        if (retryErr) console.error('persist_reconstructed_items_failed', retryErr.message);
      } else if (recErr) {
        console.error('persist_reconstructed_items_failed', recErr.message);
      }
    }
  }

  return result;
}

export function callRedrawFigureAi(payload: AiJobInputs['redraw-figure']) {
  return executeAiJob('redraw-figure', payload, apiFetch);
}

export function callReviseItemAi(payload: AiJobInputs['revise-item']) {
  return executeAiJob('revise-item', payload, apiFetch);
}

/**
 * A photo kept on the server (POST /api/photos), for a case opened again: the browser only held it in memory.
 * Null when it is gone (deleted, or past its retention days). Throws when it cannot tell (offline, signed out).
 */
export async function fetchShortTermPhoto(photoId: string): Promise<{ base64: string; mimeType: string; dataUrl: string; expiresAt: string | null } | null> {
  if (!UUID_RE.test(photoId)) return null;
  const token = await getAccessToken();
  if (!token) throw new Error('signed out');
  const res = await fetch(`/api/photos/${encodeURIComponent(photoId)}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`photo ${res.status}`);
  const mimeType = (res.headers.get('Content-Type') || 'image/jpeg').split(';')[0].trim();
  if (!/^image\/(jpeg|png|webp)$/.test(mimeType)) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const base64 = btoa(binary);
  return { base64, mimeType, dataUrl: `data:${mimeType};base64,${base64}`, expiresAt: res.headers.get('X-Photo-Expires-At') };
}

// ============================================================================
// Persistence: Supabase Postgres (when signed in) + Local fallback (instant UX)
// ============================================================================
export function nextReceiptSerial(prefix: string): string {
  const cur = Number(localStorage.getItem(LOCAL_SERIAL_KEY) || '0') + 1;
  localStorage.setItem(LOCAL_SERIAL_KEY, String(cur));
  const d = new Date();
  return `${prefix}-${String(d.getFullYear() % 100).padStart(2, '0')}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(cur).padStart(3, '0')}`;
}

function readLocalCases(expectedOwnerUid?: string | null): StudentCase[] {
  try {
    if (expectedOwnerUid) {
      const owner = localStorage.getItem(LOCAL_CACHE_OWNER_KEY);
      if (owner && owner !== expectedOwnerUid) {
        clearLocalStudentCache();
        return [];
      }
    }
    const raw = localStorage.getItem(LOCAL_CASES_KEY);
    return raw ? (JSON.parse(raw) as StudentCase[]) : [];
  } catch {
    return [];
  }
}

function writeLocalCases(list: StudentCase[], ownerUid?: string | null): void {
  try {
    if (ownerUid) localStorage.setItem(LOCAL_CACHE_OWNER_KEY, ownerUid);
    // Cap local cache size on shared classroom devices
    localStorage.setItem(LOCAL_CASES_KEY, JSON.stringify(list.slice(0, 40)));
  } catch {
    // ignore quota error
  }
}

/** Case id → `updatedAt` its copy had when the server last took it whole; '' when only the id is known to be there. */
function readSavedVersions(): Map<string, string> {
  try {
    const saved = JSON.parse(localStorage.getItem(LOCAL_SAVED_KEY) || '{}') as unknown;
    return new Map(saved && typeof saved === 'object' ? Object.entries(saved).map(([id, version]) => [id, String(version)]) : []);
  } catch {
    return new Map();
  }
}

/** Notes that the server has these cases. Only cases kept on this device are remembered. */
function noteSaved(cases: Iterable<[id: string, version: string]>): void {
  try {
    const saved = readSavedVersions();
    for (const [id, version] of cases) if (version || !saved.has(id)) saved.set(id, version);
    const here = new Set(readLocalCases().map((c) => c.id));
    localStorage.setItem(LOCAL_SAVED_KEY, JSON.stringify(Object.fromEntries([...saved].filter(([id]) => here.has(id)))));
  } catch {
    // ignore quota error
  }
}

/** A time the database wrote (`+00:00`); this app writes `Z`. Tells about copies from before `noteSaved` existed. */
const DB_TIME_RE = /[+-]\d\d:\d\d$/;
/** So many cases missing at once look like a server that lost them, not like a teacher who deleted them. */
const MISSING_SUSPICIOUS = 3;

/**
 * Which of the copies kept here were deleted on another device: the server had them once and has them no more. A case
 * it never had is not one of them, and neither is one that only fell out of the newest 100. None when it cannot tell.
 * A copy with edits the server never got may be the only one left, so it stays, and `notice` tells the teacher; so do
 * all of them when many are missing at once.
 */
async function deletedElsewhere(
  sb: NonNullable<ReturnType<typeof getSupabase>>,
  missing: StudentCase[],
  serverHasCases: boolean,
): Promise<{ remove: Set<string>; notice?: string }> {
  const saved = readSavedVersions();
  const once = missing.filter((c) => UUID_RE.test(c.id) && (saved.has(c.id) || DB_TIME_RE.test(c.createdAt)));
  if (!once.length) return { remove: new Set() };
  // The list waits for this, so it does not wait long.
  const { data, error } = await sb
    .from('cases')
    .select('id')
    .in('id', once.map((c) => c.id))
    .eq('archived', false)
    .abortSignal(timeoutSignal(3_000));
  if (error || !data) return { remove: new Set() };
  const there = new Set(data.map((r) => String(r.id)));
  const gone = once.filter((c) => !there.has(c.id));
  if (gone.length >= MISSING_SUSPICIOUS || (gone.length > 1 && !serverHasCases)) {
    return {
      remove: new Set(),
      notice: `서버에서 사례를 찾지 못해 이 기기에 있던 사례 ${gone.length}건을 그대로 두었습니다. 다른 기기에서 지운 것이면 목록에서 삭제해 주세요.`,
    };
  }
  const unsaved = gone.filter((c) => (saved.get(c.id) ? c.updatedAt !== saved.get(c.id) : !DB_TIME_RE.test(c.updatedAt)));
  return {
    remove: new Set(gone.filter((c) => !unsaved.includes(c)).map((c) => c.id)),
    ...(unsaved.length
      ? { notice: `다른 기기에서 지운 사례 ${unsaved.length}건에 아직 올리지 못한 수정이 있어 이 기기에 남겨 두었습니다. 필요 없으면 목록에서 삭제해 주세요.` }
      : {}),
  };
}

export function decodeCaseRow(r: Record<string, unknown>): StudentCase {
  return {
    id: String(r.id),
    title: String(r.title || '학습 사례'),
    studentLabel: String(r.student_label || ''),
    schoolLevel: (r.school_level as StudentCase['schoolLevel']) || 'middle',
    unitId: r.unit_id ? String(r.unit_id) : null,
    standardIds: (r.standard_ids as string[]) || [],
    typeRefs: (r.type_refs as string[]) || [],
    currentStage: (r.current_stage as StudentCase['currentStage']) || 'scan',
    evidenceVersion: Number(r.evidence_version || 1),
    sourceConfirmed: Boolean(r.source_confirmed),
    staleStages: (r.stale_stages as StudentCase['staleStages']) || [],
    scan: r.scan_state as StudentCase['scan'],
    express: r.express_state as StudentCase['express'],
    feedback: r.feedback_state as StudentCase['feedback'],
    reflect: r.reflect_state as StudentCase['reflect'],
    followups: Array.isArray(r.case_followups)
      ? (r.case_followups as Array<Record<string, unknown>>).map((f) => ({
          id: String(f.id),
          caseId: String(f.case_id),
          checkpoint: f.checkpoint as 'immediate' | 'delayed_7d' | 'custom',
          dueAt: String(f.due_at),
          completedAt: f.completed_at ? String(f.completed_at) : null,
          promptText: String(f.prompt_text || ''),
          studentResponse: String(f.student_response || ''),
          supportLevel: (f.support_level as StudentCase['followups'][0]['supportLevel']) || 'unselected',
          observationStatus: (f.observation_status as StudentCase['followups'][0]['observationStatus']) || 'pending',
          teacherNote: String(f.teacher_note || ''),
          createdAt: String(f.created_at),
        }))
      : [],
    archived: Boolean(r.archived),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

/** `onNotice`: something about the list the teacher should know, in Korean for display. */
export async function loadCases(onRemote?: (rows: StudentCase[]) => void, onNotice?: (text: string) => void): Promise<StudentCase[]> {
  const sb = getSupabase();
  if (sb) {
    const { data: sess } = await sb.auth.getSession();
    if (sess.session?.user) {
      const uid = sess.session.user.id;
      const local = readLocalCases(uid);
      localStorage.setItem(LOCAL_CACHE_OWNER_KEY, uid);
      const { data: rows, error } = await sb
        .from('cases')
        .select('*, case_followups(*)')
        .eq('archived', false)
        .order('updated_at', { ascending: false })
        .limit(100);
      if (error) {
        console.error('load_cases_remote_failed', error.message);
        return local;
      }
      if (rows) {
        const remoteCases: StudentCase[] = rows.map(decodeCaseRow);
        onRemote?.(remoteCases);

        // Merge same-owner local-only or newer unsynced cases rather than discarding them
        const mergedMap = new Map<string, StudentCase>();
        for (const rc of remoteCases) mergedMap.set(rc.id, rc);
        const { remove, notice } = await deletedElsewhere(sb, local.filter((lc) => !mergedMap.has(lc.id)), remoteCases.length > 0);
        if (remove.size) writeLocalCases(readLocalCases(uid).filter((lc) => !remove.has(lc.id)), uid);
        if (notice) onNotice?.(notice);
        noteSaved(remoteCases.map((rc) => [rc.id, '']));
        for (const lc of local) {
          if (remove.has(lc.id)) continue;
          const existing = mergedMap.get(lc.id);
          if (!existing || new Date(lc.updatedAt).getTime() > new Date(existing.updatedAt).getTime()) {
            mergedMap.set(lc.id, lc);
          }
        }
        return Array.from(mergedMap.values()).sort(
          (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
        );
      }
    }
  }
  return readLocalCases();
}

function caseWritePayload(updated: StudentCase, ownerUid: string) {
  const hasUnconfirmedSupport = computeReviewReasons(updated).some(r => r.code === 'support_unconfirmed');
  return {
    id: updated.id,
    teacher_id: ownerUid,
    title: updated.title,
    student_label: updated.studentLabel,
    school_level: updated.schoolLevel,
    unit_id: updated.unitId,
    standard_ids: updated.standardIds,
    type_refs: updated.typeRefs,
    current_stage: updated.currentStage,
    evidence_version: updated.evidenceVersion,
    source_confirmed: updated.sourceConfirmed,
    has_unconfirmed_support: hasUnconfirmedSupport,
    stale_stages: updated.staleStages,
    archived: Boolean(updated.archived),
    scan_state: updated.scan,
    express_state: updated.express,
    feedback_state: updated.feedback,
    reflect_state: updated.reflect,
  };
}

export async function saveCaseRecord(c: StudentCase, isCurrent = () => true, baseline?: StudentCase): Promise<StudentCase> {
  const normalizedId = UUID_RE.test(c.id) ? c.id : crypto.randomUUID();
  const normalizedFollowups = (c.followups || []).map((f) => ({
    ...f,
    id: UUID_RE.test(f.id) ? f.id : crypto.randomUUID(),
    caseId: normalizedId,
  }));
  let updated: StudentCase = {
    ...c,
    id: normalizedId,
    followups: normalizedFollowups,
    updatedAt: new Date().toISOString(),
  };

  let ownerUid: string | null = null;
  /** The version the server took: '' when it took nothing, 'partly' when the follow-up notes did not get there. */
  let savedVersion = '';
  try {
    // Sync to Supabase Postgres FIRST so final IDs and followups are consistent before caching locally
    const sb = getSupabase();
    if (sb) {
      const { data: sess } = await sb.auth.getSession();
      if (!isCurrent()) return updated;
      if (sess.session?.user) {
        ownerUid = sess.session.user.id;
        let expected = baseline;
        for (let attempt = 0; attempt < 4; attempt++) {
          if (!isCurrent()) return updated;
          const payload = caseWritePayload(updated,ownerUid);
          const write = expected
            ? await sb.from('cases').update(payload).eq('teacher_id',ownerUid).eq('id',normalizedId)
                .eq('updated_at',expected.updatedAt).select('id,created_at,updated_at').maybeSingle()
            : await sb.from('cases').upsert(payload).select('id,created_at,updated_at').single();
          if (write.error) throw new Error(`사례 DB 저장 실패: ${write.error.message}`);
          if (write.data) {
            savedVersion = 'partly';
            updated = {...updated, id:write.data.id, createdAt:write.data.created_at ?? updated.createdAt, updatedAt:write.data.updated_at ?? updated.updatedAt};
            break;
          }
          if (!baseline || attempt === 3) throw new Error('다른 기기에서 사례를 편집하고 있습니다. 잠시 후 다시 저장해 주세요.');
          // Another tab committed a change since this tab last loaded/saved this case. Rebase only this
          // tab's actual edits on that version, and make the next write conditional on it as well.
          const next = await sb.from('cases').select('*, case_followups(*)').eq('id',normalizedId).eq('teacher_id',ownerUid).maybeSingle();
          if (next.error) throw new Error('다른 기기의 최신 사례를 불러오지 못했습니다.');
          if (!next.data) throw new Error('이 사례가 삭제되어 저장하지 못했습니다.');
          expected = decodeCaseRow(next.data);
          updated = mergeCaseEdits(baseline,{...c,id:normalizedId,followups:normalizedFollowups},expected);
        }

        if (isCurrent() && updated.followups.length > 0) {
          const { error: fErr } = await sb.from('case_followups').upsert(
            updated.followups.map((f) => ({
              id: f.id,
              case_id: updated.id,
              teacher_id: ownerUid,
              checkpoint: f.checkpoint,
              due_at: f.dueAt,
              completed_at: f.completedAt,
              prompt_text: f.promptText,
              student_response: f.studentResponse,
              support_level: f.supportLevel,
              observation_status: f.observationStatus,
              teacher_note: f.teacherNote,
            })),
          );
          if (fErr) {
            console.error('save_followups_remote_failed', fErr.message);
            throw new Error(`재확인 기록 DB 저장 실패: ${fErr.message}`);
          }
        }
        savedVersion = updated.updatedAt;
      }
    }
  } finally {
    // Preserve edits on transient failure while this case still belongs to the current session.
    if (isCurrent()) {
      const existing = readLocalCases(ownerUid).filter((x) => x.id !== c.id && x.id !== updated.id);
      existing.unshift(updated);
      writeLocalCases(existing, ownerUid);
      if (savedVersion) noteSaved([[updated.id, savedVersion]]);
    }
  }
  return updated;
}

/**
 * Deletes a case. The server empties the students' pads first (the database cannot reach them) and says so when it
 * could not; then the case is still there and this throws.
 */
export async function deleteCaseRecord(id: string): Promise<void> {
  const sb = getSupabase();
  if (sb && UUID_RE.test(id)) {
    const { data: sess } = await sb.auth.getSession();
    if (sess.session?.user) {
      try {
        await apiFetch(`/api/cases/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } catch (err) {
        // A server without this route, or an account that is not approved (the route is for teachers): delete the row
        // itself, which stops its receipts. The rooms find that out by themselves.
        if (!(err instanceof ApiHttpError) || ![401, 403, 404, 405].includes(err.status)) throw err;
        const { error } = await sb.from('cases').delete().eq('id', id);
        if (error) {
          console.error('delete_case_remote_failed', error.message);
          throw new Error(`서버 사례 삭제 실패: ${error.message}`);
        }
      }
    }
  }
  writeLocalCases(readLocalCases().filter((x) => x.id !== id));
}

/** Live solution pad options chosen at issuance (memo pad + co-writing, answer reveal, server-only answer key). */
export interface IssueReceiptLiveOptions {
  memoEnabled: boolean;
  revealAnswers: boolean;
  answerKey: ReceiptAnswerKey | null;
  /**
   * 「ATIMATH 탐구로 풀기」: also make this receipt's problems a slide in the student's ATIMATH run. The server
   * turns the memo pad on with it (ATIMATH ink and submissions land in the pad) and ignores it when the teacher
   * has not linked ATIMATH (`fetchAtiSettings().enabled`) or the receipt has nothing to solve.
   */
  atiEnabled?: boolean;
}

/** How making the ATIMATH slide went at issuance. `failed` is retried when the student presses the ati button. */
export interface IssuedAtiStatus {
  status: 'ready' | 'failed';
  /** `consent` · `no_account` · `not_ready` → the teacher should open 설정 › ATIMATH 연동; `unavailable` → try later. */
  reason?: string;
  message?: string;
}

/** What a student's receipt page needs to open its live pads. Absent when the pad is off for the receipt. */
export interface PublicReceiptLiveInfo {
  items: LiveItemKey[];
  /** Direct Worker WebSocket URL (re.atimath.app goes through Vercel, which does not pass WebSockets). */
  wsUrl: string;
  revealAnswers: boolean;
  /** Notes shared with the same student's other receipts (case notes). */
  shared?: boolean;
}

export async function issueShareableReceipt(params: {
  caseId: string | null;
  snapshot: ReceiptSnapshot;
  live?: IssueReceiptLiveOptions;
}): Promise<StoredReceipt> {
  const token = await getAccessToken();
  if (token && isSupabaseConfigured) {
    const res = await apiFetch<{
      id: string;
      shareToken: string;
      shareUrl: string;
      serialNo: string;
      stage: ReceiptSnapshot['stage'];
      snapshot?: ReceiptSnapshot;
      expiresAt: string;
      createdAt: string;
      ati?: IssuedAtiStatus;
    }>('/api/receipts', {
      method: 'POST',
      body: JSON.stringify({
        caseId: params.caseId && UUID_RE.test(params.caseId) ? params.caseId : null,
        stage: params.snapshot.stage,
        studentLabel: params.snapshot.studentLabel,
        unitLabel: params.snapshot.unitLabel,
        snapshot: params.snapshot,
        ...(params.live
          ? {
              memoEnabled: params.live.memoEnabled,
              revealAnswers: params.live.revealAnswers,
              answerKey: params.live.answerKey,
              ...(params.live.atiEnabled ? { atiEnabled: true } : {}),
            }
          : {}),
      }),
    });
    return {
      id: res.id,
      caseId: params.caseId,
      shareToken: res.shareToken,
      shareUrl: res.shareUrl,
      serialNo: res.serialNo,
      stage: res.stage,
      snapshot: res.snapshot || { ...params.snapshot, serialNo: res.serialNo },
      studentChecks: {},
      shareEnabled: true,
      expiresAt: res.expiresAt,
      createdAt: res.createdAt,
      ...(res.ati ? { ati: res.ati } : {}),
    };
  }

  // Local fallback short code (Atimath-style 6-char unambiguous code with at least one digit)
  const shareToken = generateClientShortCode();
  const stored: StoredReceipt = {
    id: crypto.randomUUID(),
    caseId: params.caseId,
    shareToken,
    shareUrl: `${window.location.origin}/${shareToken}`,
    serialNo: params.snapshot.serialNo,
    stage: params.snapshot.stage,
    snapshot: params.snapshot,
    studentChecks: {},
    shareEnabled: true,
    expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
    createdAt: new Date().toISOString(),
  };
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    list.unshift(stored);
    localStorage.setItem(LOCAL_RECEIPTS_KEY, JSON.stringify(list.slice(0, 30)));
  } catch {
    // ignore
  }
  return stored;
}

export async function revokeShareableReceipt(receiptId: string): Promise<void> {
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    localStorage.setItem(
      LOCAL_RECEIPTS_KEY,
      JSON.stringify(list.map((r) => (r.id === receiptId ? { ...r, shareEnabled: false } : r))),
    );
  } catch {
    // ignore
  }
  const token = await getAccessToken();
  if (token && isSupabaseConfigured && UUID_RE.test(receiptId)) {
    await apiFetch(`/api/receipts/${encodeURIComponent(receiptId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ shareEnabled: false }),
    });
  }
}

/**
 * A student's receipt. Null: there is no such receipt (expired, revoked, wrong code). Throws when it cannot tell: an
 * `ApiHttpError` when the server is busy (429) or failing, another error when the connection is gone.
 */
export async function fetchPublicReceipt(token: string): Promise<{
  serialNo: string;
  stage: ReceiptSnapshot['stage'];
  snapshot: ReceiptSnapshot;
  studentChecks: Record<string, boolean>;
  expiresAt: string;
  live?: PublicReceiptLiveInfo;
  /** Same student's shared receipts for the stage tabs (S→E→F→R), current one included. */
  siblings?: ReceiptSibling[];
  /** Present when this receipt has an ati button (ATIMATH 탐구 link): which problems, and whether the slide exists yet. */
  ati?: PublicAtiInfo;
} | null> {
  const normToken = normalizeClientReceiptToken(token);
  // Check local preview receipts first (honoring shareEnabled & expiresAt)
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    const local = list.find(
      (r) =>
        normalizeClientReceiptToken(r.shareToken) === normToken &&
        r.shareEnabled !== false &&
        new Date(r.expiresAt).getTime() > Date.now(),
    );
    if (local) {
      return {
        serialNo: local.serialNo,
        stage: local.stage,
        snapshot: local.snapshot,
        studentChecks: local.studentChecks || {},
        expiresAt: local.expiresAt,
      };
    }
  } catch {
    // ignore
  }
  try {
    return await apiFetch(`/api/public/receipts/${encodeURIComponent(normToken)}`);
  } catch (err) {
    if (err instanceof ApiHttpError && (err.status === 400 || err.status === 404 || err.status === 410)) return null;
    throw err;
  }
}

export async function updatePublicReceiptChecks(token: string, checks: Record<string, boolean>): Promise<void> {
  const normToken = normalizeClientReceiptToken(token);
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    const idx = list.findIndex((r) => normalizeClientReceiptToken(r.shareToken) === normToken);
    if (idx >= 0) {
      list[idx].studentChecks = checks;
      localStorage.setItem(LOCAL_RECEIPTS_KEY, JSON.stringify(list));
      return;
    }
  } catch {
    // ignore
  }
  await apiFetch(`/api/public/receipts/${encodeURIComponent(normToken)}`, {
    method: 'PATCH',
    body: JSON.stringify({ checks }),
  });
}

export async function uploadShortTermPhoto(params: {
  owner: string;
  caseId: string | null;
  slot: 'scan' | 'express';
  base64: string;
  mimeType: string;
}): Promise<{ id: string; expiresAt: string } | null> {
  const session = (await getSupabase()?.auth.getSession())?.data.session;
  if (!session || session.user.id !== params.owner) return null;
  return apiFetch<{ id: string; expiresAt: string }>('/api/photos', {
    method: 'POST',
    body: JSON.stringify({
      caseId: params.caseId && UUID_RE.test(params.caseId) ? params.caseId : null,
      slot: params.slot,
      base64: params.base64,
    }),
  }, { accessToken: session.access_token });
}

/** Deletes a photo from the server. Throws unless it is gone. */
export async function deleteShortTermPhoto(photoId: string): Promise<void> {
  if (!isSupabaseConfigured) return;
  if (!(await getAccessToken())) throw new ApiHttpError('로그인이 필요합니다.', 401);
  try {
    await apiFetch(`/api/photos/${encodeURIComponent(photoId)}`, { method: 'DELETE' });
  } catch (err) {
    if (!(err instanceof ApiHttpError && err.status === 404)) throw err; // 404: deleted already
  }
}

export async function savePersonalApiKey(params: {
  provider: 'anthropic' | 'gemini';
  apiKey: string;
  modelOverride?: string;
  testBeforeSave?: boolean;
}): Promise<{ ok: boolean; keyMask: string }> {
  return apiFetch('/api/settings/personal-key', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function deletePersonalApiKey(provider: 'anthropic' | 'gemini'): Promise<void> {
  await apiFetch(`/api/settings/personal-key/${provider}`, { method: 'DELETE' });
}

export async function savePhotoRetentionDays(photoRetentionDays: number): Promise<void> {
  await apiFetch('/api/settings/retention', {
    method: 'PUT',
    body: JSON.stringify({ photoRetentionDays }),
  });
}

export async function saveTeacherPreferences(
  patch: Partial<TeacherPreferences>,
): Promise<{ ok: boolean; preferences: TeacherPreferences }> {
  return apiFetch('/api/settings/preferences', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}
