import type { WorkerEnv } from '../env.ts';
import { intEnv } from '../env.ts';
import { hasSupabaseConfig, sbAdminFetch, verifyTeacherAuth } from '../auth.ts';
import { jsonResponse } from '../securityHeaders.ts';

const PHOTO_BUCKET = 'student-work-photos';

export async function handlePhotosRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
): Promise<Response> {
  const user = await verifyTeacherAuth(request, env);
  if (!user) return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
  if (!hasSupabaseConfig(env)) return jsonResponse({ error: 'Supabase Storage가 연결되지 않았습니다.' }, 503);

  // POST /api/photos — Upload student work photo with 7~30 day TTL
  if (subpath === '' && request.method === 'POST') {
    const body = (await request.json().catch(() => null)) as {
      caseId?: string | null;
      slot?: 'scan' | 'express';
      base64?: string;
      mimeType?: string;
      retentionDays?: number;
    } | null;
    if (!body?.base64 || (body.slot !== 'scan' && body.slot !== 'express')) {
      return jsonResponse({ error: '사진 업로드 요청이 올바르지 않습니다.' }, 400);
    }
    const mimeType =
      body.mimeType === 'image/png' || body.mimeType === 'image/webp' ? body.mimeType : 'image/jpeg';
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    const bin = atob(body.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    if (bytes.byteLength > 8_388_608) {
      return jsonResponse({ error: '사진 크기는 최대 8MB까지 지원합니다.' }, 413);
    }

    const retentionDays = Math.max(
      7,
      Math.min(30, Number(body.retentionDays) || intEnv(env.DEFAULT_PHOTO_RETENTION_DAYS, 14, 7, 30)),
    );
    const photoId = crypto.randomUUID();
    const folder = body.caseId && /^[a-f0-9-]{36}$/i.test(body.caseId) ? body.caseId : 'scratch';
    const storagePath = `${user.id}/${folder}/${photoId}.${ext}`;

    const uploadRes = await sbAdminFetch(env, `/storage/v1/object/${PHOTO_BUCKET}/${storagePath}`, {
      method: 'POST',
      headers: { 'Content-Type': mimeType, 'x-upsert': 'true' },
      body: bytes,
    });
    if (!uploadRes.ok) {
      return jsonResponse({ error: 'Supabase Storage 사진 업로드에 실패했습니다.' }, 500);
    }

    const expiresAt = new Date(Date.now() + retentionDays * 86400_000).toISOString();
    const metaRes = await sbAdminFetch(env, '/rest/v1/case_photos', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        id: photoId,
        case_id: folder === 'scratch' ? null : folder,
        teacher_id: user.id,
        slot: body.slot,
        storage_path: storagePath,
        mime_type: mimeType,
        byte_size: bytes.byteLength,
        retention_days: retentionDays,
        expires_at: expiresAt,
      }),
    });
    if (!metaRes.ok) {
      return jsonResponse({ error: '사진 만료 메타데이터 기록에 실패했습니다.' }, 500);
    }
    return jsonResponse({ id: photoId, storagePath, retentionDays, expiresAt });
  }

  // DELETE /api/photos/:id — Teacher immediate manual deletion
  if (subpath.startsWith('/') && request.method === 'DELETE') {
    const id = subpath.slice(1);
    if (!/^[a-f0-9-]{36}$/i.test(id)) return jsonResponse({ error: '잘못된 사진 ID입니다.' }, 400);
    const lookup = await sbAdminFetch(
      env,
      `/rest/v1/case_photos?id=eq.${id}&teacher_id=eq.${encodeURIComponent(user.id)}&select=id,storage_path`,
    );
    const rows = (await lookup.json().catch(() => [])) as Array<{ id: string; storage_path: string }>;
    const row = rows[0];
    if (!row) return jsonResponse({ error: '사진을 찾을 수 없습니다.' }, 404);

    await sbAdminFetch(env, `/storage/v1/object/${PHOTO_BUCKET}/${row.storage_path}`, {
      method: 'DELETE',
    });
    await sbAdminFetch(env, `/rest/v1/case_photos?id=eq.${id}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ deleted_at: new Date().toISOString() }),
    });
    return jsonResponse({ ok: true, deletedId: id });
  }

  return jsonResponse({ error: '알 수 없는 사진 경로입니다.' }, 404);
}

/**
 * Scheduled Cloudflare Cron cleanup: deletes expired 7~30 day student work photos from Storage + marks deleted_at.
 */
export async function purgeExpiredPhotos(env: WorkerEnv): Promise<{ purged: number }> {
  if (!hasSupabaseConfig(env)) return { purged: 0 };
  const rpcRes = await sbAdminFetch(env, '/rest/v1/rpc/list_expired_case_photos', {
    method: 'POST',
    body: JSON.stringify({ batch_limit: 100 }),
  });
  if (!rpcRes.ok) return { purged: 0 };
  const rows = (await rpcRes.json().catch(() => [])) as Array<{ id: string; storage_path: string }>;
  let purged = 0;
  for (const row of rows) {
    const del = await sbAdminFetch(env, `/storage/v1/object/${PHOTO_BUCKET}/${row.storage_path}`, {
      method: 'DELETE',
    });
    if (del.ok || del.status === 404) {
      await sbAdminFetch(env, `/rest/v1/case_photos?id=eq.${row.id}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ deleted_at: new Date().toISOString() }),
      });
      purged += 1;
    }
  }
  return { purged };
}
