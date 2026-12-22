import type { WorkerEnv } from '../env.ts';
import { intEnv } from '../env.ts';
import {
  AuthServiceUnavailableError,
  hasSupabaseConfig,
  sbAdminFetch,
  verifyTeacherAuth,
} from '../auth.ts';
import { jsonResponse, readBodyCapped } from '../securityHeaders.ts';

const PHOTO_BUCKET = 'student-work-photos';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJ_RE = /^[0-9a-f-]{36}\/(?:[0-9a-f-]{36}|scratch)\/[0-9a-f-]{36}\.(?:jpg|png|webp)$/i;
const MAX_PHOTO_BYTES = 8_388_608; // 8 MiB
const MAX_PHOTO_B64_CHARS = 11_184_812; // ceil(8 MiB / 3) * 4

/**
 * Validates that a Storage path strictly matches `{teacher_uuid}/{case_uuid|scratch}/{photo_uuid}.{jpg|png|webp}`
 * and (when ownerId is provided) belongs to that teacher. Blocks `../`, `?`, and cross-tenant paths.
 */
export function safeStoragePath(path: string, ownerId?: string): string | null {
  if (typeof path !== 'string' || !OBJ_RE.test(path)) return null;
  if (ownerId && !path.toLowerCase().startsWith(`${ownerId.toLowerCase()}/`)) return null;
  return path;
}

/**
 * Sniffs actual binary magic bytes for JPEG, PNG, or WebP.
 * Returns null for unrecognized/spoofed payloads.
 */
export function detectImageMime(bytes: Uint8Array): { mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; ext: 'jpg' | 'png' | 'webp' } | null {
  if (bytes.length < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  // WebP: RIFF .... WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  return null;
}

async function resolveTeacherRetentionDays(env: WorkerEnv, teacherId: string): Promise<number> {
  const fallback = intEnv(env.DEFAULT_PHOTO_RETENTION_DAYS, 14, 7, 30);
  const res = await sbAdminFetch(
    env,
    `/rest/v1/teacher_profiles?id=eq.${encodeURIComponent(teacherId)}&select=photo_retention_days`,
  );
  if (!res.ok) return fallback;
  const rows = (await res.json().catch(() => [])) as Array<{ photo_retention_days?: number }>;
  const val = Number(rows[0]?.photo_retention_days);
  if (!Number.isFinite(val)) return fallback;
  return Math.max(7, Math.min(30, Math.round(val)));
}

export async function readOwnedPhoto(env: WorkerEnv, teacherId: string, id: string): Promise<Response> {
  if (!UUID_RE.test(id)) return jsonResponse({ error: '잘못된 사진 ID입니다.' }, 400);
  const nowIso = encodeURIComponent(new Date().toISOString());
  const lookup = await sbAdminFetch(
    env,
    `/rest/v1/case_photos?id=eq.${encodeURIComponent(id)}&teacher_id=eq.${encodeURIComponent(teacherId)}&deleted_at=is.null&expires_at=gt.${nowIso}&select=id,storage_path,mime_type,expires_at`,
  );
  if (!lookup.ok) return jsonResponse({ error: '사진 조회에 실패했습니다.' }, 500);
  const rows = (await lookup.json().catch(() => [])) as Array<{ id: string; storage_path: string; mime_type: string; expires_at: string }>;
  const row = rows[0];
  if (!row) return jsonResponse({ error: '사진을 찾을 수 없습니다.' }, 404, { 'Cache-Control': 'no-store' });
  const validatedPath = safeStoragePath(row.storage_path, teacherId);
  if (!validatedPath) return jsonResponse({ error: '사진을 찾을 수 없습니다.' }, 404, { 'Cache-Control': 'no-store' });
  const object = await sbAdminFetch(env, `/storage/v1/object/${PHOTO_BUCKET}/${validatedPath}`);
  if (object.status === 404 || object.status === 400) return jsonResponse({ error: '사진을 찾을 수 없습니다.' }, 404, { 'Cache-Control': 'no-store' });
  if (!object.ok || !object.body) return jsonResponse({ error: '사진을 불러오지 못했습니다.' }, 502, { 'Cache-Control': 'no-store' });
  const bytes = new Uint8Array(await object.arrayBuffer());
  // The bytes must be the image the row says (they were sniffed on upload); anything else is not served.
  const detected = detectImageMime(bytes);
  if (!detected || detected.mimeType !== row.mime_type) return jsonResponse({ error: '사진을 불러오지 못했습니다.' }, 502, { 'Cache-Control': 'no-store' });
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': detected.mimeType,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
      'Referrer-Policy': 'no-referrer',
      'X-Photo-Expires-At': row.expires_at,
    },
  });
}

export async function handlePhotosRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
): Promise<Response> {
  let user;
  try {
    user = await verifyTeacherAuth(request, env);
  } catch (err) {
    if (err instanceof AuthServiceUnavailableError) {
      return jsonResponse({ error: err.message }, 503);
    }
    return jsonResponse({ error: '인증 처리 중 오류가 발생했습니다.' }, 500);
  }
  if (!user) return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
  if (!hasSupabaseConfig(env)) return jsonResponse({ error: 'Supabase Storage가 연결되지 않았습니다.' }, 503);

  // POST /api/photos — Upload student work photo with server-enforced 7~30 day TTL
  if (subpath === '' && request.method === 'POST') {
    const bodyRes = await readBodyCapped(request, MAX_PHOTO_B64_CHARS + 10_000);
    if (!bodyRes.ok) {
      return jsonResponse({ error: '사진 크기는 최대 8MB까지 지원합니다.' }, 413);
    }
    const rawBody = bodyRes.text;
    let body: { caseId?: unknown; slot?: unknown; base64?: unknown } | null = null;
    try {
      body = JSON.parse(rawBody) as { caseId?: unknown; slot?: unknown; base64?: unknown };
    } catch {
      body = null;
    }
    if (!body || typeof body.base64 !== 'string' || (body.slot !== 'scan' && body.slot !== 'express')) {
      return jsonResponse({ error: '사진 업로드 요청이 올바르지 않습니다.' }, 400);
    }

    const cleanedB64 = body.base64.replace(/\s+/g, '');
    if (!cleanedB64 || cleanedB64.length > MAX_PHOTO_B64_CHARS) {
      return jsonResponse({ error: '사진 크기는 최대 8MB까지 지원합니다.' }, 413);
    }

    let bytes: Uint8Array;
    try {
      const bin = atob(cleanedB64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } catch {
      return jsonResponse({ error: '올바른 Base64 이미지 데이터가 아닙니다.' }, 400);
    }

    if (bytes.byteLength === 0 || bytes.byteLength > MAX_PHOTO_BYTES) {
      return jsonResponse({ error: '사진 크기는 최대 8MB까지 지원합니다.' }, 413);
    }

    const detected = detectImageMime(bytes);
    if (!detected) {
      return jsonResponse({ error: '지원되는 이미지 형식(JPEG, PNG, WebP)만 업로드할 수 있습니다.' }, 400);
    }

    // Enforce teacher-profile retention server-side (ignore client-supplied TTL)
    const retentionDays = await resolveTeacherRetentionDays(env, user.id);

    // Verify caseId ownership if provided; fall back to scratch if case is not yet persisted remotely
    let verifiedCaseId: string | null = null;
    if (typeof body.caseId === 'string' && UUID_RE.test(body.caseId)) {
      const caseCheck = await sbAdminFetch(
        env,
        `/rest/v1/cases?id=eq.${encodeURIComponent(body.caseId)}&teacher_id=eq.${encodeURIComponent(user.id)}&select=id`,
      );
      if (caseCheck.ok) {
        const hit = (await caseCheck.json().catch(() => [])) as Array<{ id: string }>;
        if (hit[0]?.id) verifiedCaseId = hit[0].id;
      }
    }

    const photoId = crypto.randomUUID();
    const folder = verifiedCaseId ?? 'scratch';
    const storagePath = safeStoragePath(`${user.id}/${folder}/${photoId}.${detected.ext}`, user.id);
    if (!storagePath) {
      return jsonResponse({ error: '저장 경로 생성에 실패했습니다.' }, 500);
    }

    const expiresAt = new Date(Date.now() + retentionDays * 86400_000).toISOString();

    // Insert metadata row FIRST so no orphan Storage object can exist without TTL tracking
    const metaRes = await sbAdminFetch(env, '/rest/v1/case_photos', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        id: photoId,
        case_id: verifiedCaseId,
        teacher_id: user.id,
        slot: body.slot,
        storage_path: storagePath,
        mime_type: detected.mimeType,
        byte_size: bytes.byteLength,
        retention_days: retentionDays,
        expires_at: expiresAt,
      }),
    });
    if (!metaRes.ok) {
      return jsonResponse({ error: '사진 만료 메타데이터 기록에 실패했습니다.' }, 500);
    }

    // Upload binary object to private bucket (no upsert overwrite)
    const uploadRes = await sbAdminFetch(env, `/storage/v1/object/${PHOTO_BUCKET}/${storagePath}`, {
      method: 'POST',
      headers: { 'Content-Type': detected.mimeType },
      body: bytes,
    });
    if (!uploadRes.ok) {
      // Roll back metadata row on Storage upload failure
      await sbAdminFetch(env, `/rest/v1/case_photos?id=eq.${encodeURIComponent(photoId)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      }).catch(() => {});
      return jsonResponse({ error: 'Supabase Storage 사진 업로드에 실패했습니다.' }, 502);
    }

    return jsonResponse({ id: photoId, storagePath, retentionDays, expiresAt });
  }

  // GET /api/photos/:id — The teacher's own photo back, while it is kept (a case opened again: the browser only
  // held it in memory). Gone, expired or someone else's: 404, with no hint which. Never cached anywhere.
  if (subpath.startsWith('/') && request.method === 'GET') {
    const id = subpath.slice(1);
    if (!UUID_RE.test(id)) return jsonResponse({ error: '잘못된 사진 ID입니다.' }, 400);
    return await readOwnedPhoto(env, user.id, id);
  }

  // DELETE /api/photos/:id — Teacher immediate manual deletion
  if (subpath.startsWith('/') && request.method === 'DELETE') {
    const id = subpath.slice(1);
    if (!UUID_RE.test(id)) return jsonResponse({ error: '잘못된 사진 ID입니다.' }, 400);
    const lookup = await sbAdminFetch(
      env,
      `/rest/v1/case_photos?id=eq.${encodeURIComponent(id)}&teacher_id=eq.${encodeURIComponent(user.id)}&deleted_at=is.null&select=id,storage_path`,
    );
    if (!lookup.ok) return jsonResponse({ error: '사진 조회에 실패했습니다.' }, 500);
    const rows = (await lookup.json().catch(() => [])) as Array<{ id: string; storage_path: string }>;
    const row = rows[0];
    if (!row) return jsonResponse({ error: '사진을 찾을 수 없습니다.' }, 404);

    const validatedPath = safeStoragePath(row.storage_path, user.id);
    if (!validatedPath) {
      return jsonResponse({ error: '유효하지 않은 사진 경로입니다.' }, 400);
    }

    const del = await sbAdminFetch(env, `/storage/v1/object/${PHOTO_BUCKET}/${validatedPath}`, {
      method: 'DELETE',
    });
    if (!(await fileIsGone(del))) {
      return jsonResponse({ error: '사진 파일 삭제에 실패했습니다. 잠시 후 다시 시도해 주세요.' }, 502);
    }

    const patchRes = await sbAdminFetch(
      env,
      `/rest/v1/case_photos?id=eq.${encodeURIComponent(id)}&teacher_id=eq.${encodeURIComponent(user.id)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ deleted_at: new Date().toISOString() }),
      },
    );
    if (!patchRes.ok) {
      return jsonResponse({ error: '사진 삭제 상태 반영에 실패했습니다.' }, 500);
    }
    return jsonResponse({ ok: true, deletedId: id });
  }

  return jsonResponse({ error: '알 수 없는 사진 경로입니다.' }, 404);
}

interface PurgeRow {
  id: string;
  storage_path: string;
  purge_attempts?: number;
}

/** One request deletes a whole batch, so a busy night stays far inside the subrequest limit of one Worker run. */
const PURGE_BATCH = 100;
const PURGE_MAX_BATCHES = 40;
const PURGE_BUDGET_MS = 60_000;
/** `list_expired_case_photos` leaves out photos that failed this often; they get one more try every night. */
const PURGE_LISTED_ATTEMPTS = 5;

const idList = (rows: readonly PurgeRow[]) => `id=in.(${rows.map((r) => encodeURIComponent(r.id)).join(',')})`;

/** Storage reports a missing file as 404, or as 400 with the 404 in the body. */
async function fileIsGone(res: Response): Promise<boolean> {
  if (res.ok || res.status === 404) return true;
  if (res.status !== 400) return false;
  const body = (await res.clone().json().catch(() => null)) as { statusCode?: unknown } | null;
  return String(body?.statusCode ?? '') === '404';
}

/** Files in a row that must fail with 5xx (or no answer) before the storage itself is taken to be down. */
const DOWN_AFTER = 5;
/** The same once a file of the batch could be deleted: then it is more likely a run of bad files. */
const DOWN_AFTER_SUCCESS = 20;

/** `trouble`: the storage broke on this request or did not answer; `refused`: it answered, and did not delete. */
async function deleteOneFile(env: WorkerEnv, row: PurgeRow): Promise<'gone' | 'refused' | 'trouble'> {
  try {
    const res = await sbAdminFetch(env, `/storage/v1/object/${PHOTO_BUCKET}/${row.storage_path}`, { method: 'DELETE' });
    if (res.status >= 500 || res.status === 429) return 'trouble';
    return (await fileIsGone(res)) ? 'gone' : 'refused';
  } catch {
    return 'trouble';
  }
}

/**
 * Deletes the files of these rows. When the storage does not delete the batch, the files are tried one by one, first
 * a few spread over the batch: a storage that breaks on one file deletes the others, one that is down deletes none
 * (`down`). Every file that was tried and failed counts as failed, so the next night takes it last.
 */
async function deleteStoredPhotos(env: WorkerEnv, rows: PurgeRow[], deadline: number): Promise<{ gone: PurgeRow[]; failed: PurgeRow[]; down: boolean }> {
  const failed = rows.filter((r) => !safeStoragePath(r.storage_path));
  for (const r of failed) console.error('cron_invalid_storage_path_blocked', r.id);
  const valid = rows.filter((r) => !failed.includes(r));
  if (!valid.length) return { gone: [], failed, down: false };
  const bulk = await sbAdminFetch(env, `/storage/v1/object/${PHOTO_BUCKET}`, {
    method: 'DELETE',
    body: JSON.stringify({ prefixes: valid.map((r) => r.storage_path) }),
  }).catch(() => null);
  // Files that did not exist are left out of the answer: they are gone too.
  if (bulk?.ok) return { gone: valid, failed, down: false };
  console.error('cron_photo_batch_failed', bulk?.status ?? 'no answer');

  const gone: PurgeRow[] = [];
  const step = Math.max(1, Math.floor(valid.length / DOWN_AFTER));
  const first = valid.filter((_, i) => i % step === 0).slice(0, DOWN_AFTER);
  let troubles = 0;
  for (const row of [...first, ...valid.filter((r) => !first.includes(r))]) {
    if (Date.now() > deadline) break;
    const outcome = await deleteOneFile(env, row);
    if (outcome === 'gone') gone.push(row);
    else failed.push(row);
    troubles = outcome === 'trouble' ? troubles + 1 : 0;
    if (troubles >= (gone.length ? DOWN_AFTER_SUCCESS : DOWN_AFTER)) return { gone, failed, down: true };
  }
  return { gone, failed, down: false };
}

/** Counts one more failed night for these rows of `table`. */
async function countFailures(env: WorkerEnv, table: 'case_photos' | 'photo_purge_queue', rows: PurgeRow[]): Promise<void> {
  for (const attempts of new Set(rows.map((r) => r.purge_attempts ?? 0))) {
    const same = rows.filter((r) => (r.purge_attempts ?? 0) === attempts);
    await sbAdminFetch(env, `/rest/v1/${table}?${idList(same)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ purge_attempts: attempts + 1 }),
    }).catch(() => {});
  }
}

/**
 * Takes batches from `list` until it is empty or the time is up, and deletes their files. `settle` records the rows
 * whose file is gone. A row is tried once a night (`tried`). Returns how many were deleted, and whether the storage was down.
 */
async function drainPhotos(
  env: WorkerEnv,
  table: 'case_photos' | 'photo_purge_queue',
  deadline: number,
  tried: Set<string>,
  list: () => Promise<Response>,
  settle: (rows: PurgeRow[]) => Promise<Response>,
): Promise<{ purged: number; down: boolean }> {
  let purged = 0;
  for (let batch = 0; batch < PURGE_MAX_BATCHES && Date.now() < deadline; batch += 1) {
    const res = await list();
    if (!res.ok) break;
    const listed = (await res.json().catch(() => [])) as PurgeRow[];
    const rows = listed.filter((r) => !tried.has(r.id));
    // Only rows of this night again: what is left could not be deleted or recorded now.
    if (!rows.length) break;
    for (const r of rows) tried.add(r.id);
    const { gone, failed, down } = await deleteStoredPhotos(env, rows, deadline);
    if (gone.length && (await settle(gone)).ok) purged += gone.length;
    if (failed.length) await countFailures(env, table, failed);
    if (down) return { purged, down: true };
    if (listed.length < PURGE_BATCH) break;
  }
  return { purged, down: false };
}

/**
 * Scheduled Cloudflare Cron cleanup:
 * 1) Drains expired 7~30 day student work photos from Storage + marks deleted_at (validating every storage_path).
 * 2) Purges receipts expired for more than 7 days.
 * 3) Empties the photo of local-worker jobs that ended (or were left behind) and deletes jobs older than 7 days.
 */
export async function purgeExpiredPhotos(
  env: WorkerEnv,
): Promise<{ purged: number; receiptsDeleted: number; localJobsDeleted: number }> {
  if (!hasSupabaseConfig(env)) return { purged: 0, receiptsDeleted: 0, localJobsDeleted: 0 };

  let purged = 0;
  let storageDown = false;
  const tried = new Set<string>();
  const deadline = Date.now() + PURGE_BUDGET_MS;
  const markDeleted = (rows: PurgeRow[]) =>
    sbAdminFetch(env, `/rest/v1/case_photos?${idList(rows)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ deleted_at: new Date().toISOString() }),
    });

  // Stage 1: Expired student work photos, then the ones the list has given up on
  try {
    const fresh = await drainPhotos(
      env,
      'case_photos',
      deadline,
      tried,
      () => sbAdminFetch(env, '/rest/v1/rpc/list_expired_case_photos', { method: 'POST', body: JSON.stringify({ batch_limit: PURGE_BATCH }) }),
      markDeleted,
    );
    purged += fresh.purged;
    storageDown = fresh.down;
    if (!storageDown) {
      const nowIso = encodeURIComponent(new Date().toISOString());
      const old = await drainPhotos(
        env,
        'case_photos',
        deadline,
        tried,
        () =>
          sbAdminFetch(
            env,
            `/rest/v1/case_photos?deleted_at=is.null&expires_at=lte.${nowIso}&purge_attempts=gte.${PURGE_LISTED_ATTEMPTS}&select=id,storage_path,purge_attempts&order=purge_attempts.asc,expires_at.asc&limit=${PURGE_BATCH}`,
          ),
        markDeleted,
      );
      purged += old.purged;
      storageDown = old.down;
    }
  } catch (err) {
    console.error('cron_expired_photos_stage_failed', err);
  }

  // Stage 2: Drain orphan paths queued by account/case cascade deletions (`photo_purge_queue`)
  try {
    if (!storageDown) {
      const queued = await drainPhotos(
        env,
        'photo_purge_queue',
        deadline,
        tried,
        () => sbAdminFetch(env, `/rest/v1/photo_purge_queue?select=id,storage_path,purge_attempts&order=purge_attempts.asc,created_at.asc&limit=${PURGE_BATCH}`),
        (rows) => sbAdminFetch(env, `/rest/v1/photo_purge_queue?${idList(rows)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }),
      );
      purged += queued.purged;
    }
  } catch (err) {
    console.error('cron_purge_queue_failed', err);
  }

  let receiptsDeleted = 0;
  try {
    const rRes = await sbAdminFetch(env, '/rest/v1/rpc/purge_expired_receipts', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (rRes.ok) {
      const n = (await rRes.json().catch(() => 0)) as number;
      if (typeof n === 'number') receiptsDeleted = n;
    }
  } catch (err) {
    console.error('cron_purge_receipts_failed', err);
  }

  let localJobsDeleted = 0;
  try {
    // A job whose caller went away keeps its photo: ended ones, and ones nobody can still be working on.
    const hourAgo = encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString());
    await sbAdminFetch(
      env,
      `/rest/v1/baeum_local_jobs?payload->>image=not.is.null&or=(status.in.(completed,failed,cancelled),created_at.lt.${hourAgo})`,
      { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ payload: {} }) },
    );
    const ljRes = await sbAdminFetch(env, '/rest/v1/rpc/purge_old_baeum_local_jobs', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (ljRes.ok) {
      const n = (await ljRes.json().catch(() => 0)) as number;
      if (typeof n === 'number') localJobsDeleted = n;
    }
  } catch (err) {
    console.error('cron_purge_local_jobs_failed', err);
  }

  return { purged, receiptsDeleted, localJobsDeleted };
}
