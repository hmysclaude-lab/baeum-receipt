import type { WorkerEnv } from '../env.ts';
import {
  AuthServiceUnavailableError,
  checkRateLimit,
  hasSupabaseConfig,
  sbAdminFetch,
  verifyTeacherAuth,
} from '../auth.ts';
import { jsonResponse } from '../securityHeaders.ts';
import {
  ILLUSTRATION_UUID_RE,
  MAX_ILLUSTRATION_ALT_CHARS,
  MAX_ILLUSTRATION_PROMPT_CHARS,
  sniffImageDimensions,
  type IllustrationSource,
  type ItemIllustration,
} from '../../src/lib/illustration/types.ts';
import { bytesToBase64 } from '../../src/lib/voice/pcm.ts';

const ILLUSTRATION_BUCKET = 'item-illustrations';
export const MAX_ILLUSTRATION_BYTES = 2_097_152; // 2 MiB
const STORAGE_PATH_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|webp|jpg)$/i;

const PUBLIC_ERR_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Referrer-Policy': 'no-referrer',
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function cleanMetaText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Validates that an illustration storage path strictly matches `{teacher_uuid}/{illustration_uuid}.{png|webp|jpg}`
 * and optionally belongs to `ownerId`. Blocks path traversal and cross-tenant paths.
 */
export function safeIllustrationStoragePath(path: string, ownerId?: string): string | null {
  if (typeof path !== 'string' || !STORAGE_PATH_RE.test(path)) return null;
  if (ownerId && !path.toLowerCase().startsWith(`${ownerId.toLowerCase()}/`)) return null;
  return path;
}

export interface StoreIllustrationInput {
  teacherId: string;
  caseId?: string | null;
  bytes: Uint8Array;
  alt: string;
  prompt?: string;
  source: IllustrationSource;
}

/**
 * Validates image binary headers & size, stores the illustration in the private `item-illustrations`
 * Supabase Storage bucket with an `item_illustrations` metadata row (metadata-first with rollback),
 * or returns an inline data-URL reference when Supabase is unconfigured (offline/local tests).
 */
export async function storeIllustrationBytes(
  env: WorkerEnv,
  input: StoreIllustrationInput,
): Promise<ItemIllustration> {
  const { teacherId, caseId, bytes, alt, prompt, source } = input;
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_ILLUSTRATION_BYTES) {
    throw new Error('삽화 이미지 크기가 올바르지 않습니다(최대 2MB).');
  }
  const info = sniffImageDimensions(bytes);
  if (!info) {
    throw new Error('지원되는 이미지 형식(PNG, WebP, JPEG) 또는 크기가 아닙니다.');
  }

  const cleanAlt = cleanMetaText(alt, MAX_ILLUSTRATION_ALT_CHARS) || '문제 상황을 나타낸 흑백 선화 삽화';
  const cleanPrompt = cleanMetaText(prompt, MAX_ILLUSTRATION_PROMPT_CHARS);

  // Offline / local test fallback when Supabase Storage is unconfigured
  if (!hasSupabaseConfig(env)) {
    const id = `inline-${crypto.randomUUID().slice(0, 12)}`;
    const dataUrl = `data:${info.mimeType};base64,${bytesToBase64(bytes)}`;
    return {
      id,
      alt: cleanAlt,
      width: info.width,
      height: info.height,
      mimeType: info.mimeType,
      ...(cleanPrompt ? { prompt: cleanPrompt } : {}),
      source,
      dataUrl,
    };
  }

  if (!ILLUSTRATION_UUID_RE.test(teacherId)) {
    throw new Error('유효하지 않은 교사 ID입니다.');
  }

  // Verify caseId ownership if supplied; fall back to null so FK constraint never rejects unsaved cases
  let verifiedCaseId: string | null = null;
  if (typeof caseId === 'string' && ILLUSTRATION_UUID_RE.test(caseId.trim())) {
    const cleanCaseId = caseId.trim();
    const caseRes = await sbAdminFetch(
      env,
      `/rest/v1/cases?id=eq.${encodeURIComponent(cleanCaseId)}&teacher_id=eq.${encodeURIComponent(teacherId)}&select=id`,
    ).catch(() => null);
    if (caseRes?.ok) {
      const rows = (await caseRes.json().catch(() => [])) as Array<{ id?: string }>;
      if (rows[0]?.id) verifiedCaseId = rows[0].id;
    }
  }

  const id = crypto.randomUUID();
  const storagePath = safeIllustrationStoragePath(`${teacherId}/${id}.${info.ext}`, teacherId);
  if (!storagePath) {
    throw new Error('삽화 저장 경로 생성에 실패했습니다.');
  }

  // Insert metadata row FIRST so no orphan storage object exists without ownership metadata
  const metaRes = await sbAdminFetch(env, '/rest/v1/item_illustrations', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      id,
      teacher_id: teacherId,
      case_id: verifiedCaseId,
      storage_path: storagePath,
      mime_type: info.mimeType,
      byte_size: bytes.byteLength,
      width: info.width,
      height: info.height,
      alt: cleanAlt,
      prompt: cleanPrompt,
      source,
    }),
  });
  if (!metaRes.ok) {
    throw new Error(`삽화 메타데이터 저장에 실패했습니다 (${metaRes.status}).`);
  }

  const uploadRes = await sbAdminFetch(env, `/storage/v1/object/${ILLUSTRATION_BUCKET}/${storagePath}`, {
    method: 'POST',
    headers: { 'Content-Type': info.mimeType },
    body: bytes,
  });
  if (!uploadRes.ok) {
    await sbAdminFetch(env, `/rest/v1/item_illustrations?id=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    }).catch(() => {});
    throw new Error(`삽화 파일 업로드에 실패했습니다 (${uploadRes.status}).`);
  }

  return {
    id,
    alt: cleanAlt,
    width: info.width,
    height: info.height,
    mimeType: info.mimeType,
    ...(cleanPrompt ? { prompt: cleanPrompt } : {}),
    source,
  };
}

/**
 * Authenticated teacher routes:
 * - GET /api/illustrations/:id    (owner-only image read with magic-byte check)
 * - DELETE /api/illustrations/:id (owner-only Storage + metadata delete)
 */
export async function handleIllustrationsRoute(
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

  if (!checkRateLimit(`ill:t:${user.id}`, 120, 60_000)) {
    return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
  }

  if (!subpath.startsWith('/')) {
    return jsonResponse({ error: '알 수 없는 삽화 경로입니다.' }, 404);
  }
  const id = subpath.slice(1);
  if (!ILLUSTRATION_UUID_RE.test(id)) {
    return jsonResponse({ error: '잘못된 삽화 ID입니다.' }, 400);
  }

  if (request.method === 'GET') {
    const lookup = await sbAdminFetch(
      env,
      `/rest/v1/item_illustrations?id=eq.${encodeURIComponent(id)}&teacher_id=eq.${encodeURIComponent(user.id)}&select=id,storage_path,mime_type`,
    );
    if (!lookup.ok) return jsonResponse({ error: '삽화 조회에 실패했습니다.' }, 500);
    const rows = (await lookup.json().catch(() => [])) as Array<{
      id: string;
      storage_path: string;
      mime_type: string;
    }>;
    const row = rows[0];
    if (!row) return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404, { 'Cache-Control': 'no-store' });

    const validatedPath = safeIllustrationStoragePath(row.storage_path, user.id);
    if (!validatedPath) {
      return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404, { 'Cache-Control': 'no-store' });
    }

    const obj = await sbAdminFetch(env, `/storage/v1/object/${ILLUSTRATION_BUCKET}/${validatedPath}`);
    if (obj.status === 404 || obj.status === 400) {
      return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404, { 'Cache-Control': 'no-store' });
    }
    if (!obj.ok || !obj.body) {
      return jsonResponse({ error: '삽화를 불러오지 못했습니다.' }, 502, { 'Cache-Control': 'no-store' });
    }

    const bytes = new Uint8Array(await obj.arrayBuffer());
    const detected = sniffImageDimensions(bytes);
    if (!detected || detected.mimeType !== row.mime_type) {
      return jsonResponse({ error: '삽화를 불러오지 못했습니다.' }, 502, { 'Cache-Control': 'no-store' });
    }

    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': detected.mimeType,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }

  if (request.method === 'DELETE') {
    const lookup = await sbAdminFetch(
      env,
      `/rest/v1/item_illustrations?id=eq.${encodeURIComponent(id)}&teacher_id=eq.${encodeURIComponent(user.id)}&select=id,storage_path`,
    );
    if (!lookup.ok) return jsonResponse({ error: '삽화 조회에 실패했습니다.' }, 500);
    const rows = (await lookup.json().catch(() => [])) as Array<{ id: string; storage_path: string }>;
    const row = rows[0];
    if (!row) return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404);

    const validatedPath = safeIllustrationStoragePath(row.storage_path, user.id);
    if (!validatedPath) {
      return jsonResponse({ error: '유효하지 않은 삽화 경로입니다.' }, 400);
    }

    const del = await sbAdminFetch(env, `/storage/v1/object/${ILLUSTRATION_BUCKET}/${validatedPath}`, {
      method: 'DELETE',
    });
    if (!del.ok && del.status !== 404) {
      return jsonResponse({ error: '삽화 파일 삭제에 실패했습니다. 잠시 후 다시 시도해 주세요.' }, 502);
    }

    const delMeta = await sbAdminFetch(
      env,
      `/rest/v1/item_illustrations?id=eq.${encodeURIComponent(id)}&teacher_id=eq.${encodeURIComponent(user.id)}`,
      {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      },
    );
    if (!delMeta.ok) {
      return jsonResponse({ error: '삽화 메타데이터 삭제에 실패했습니다.' }, 500);
    }

    return jsonResponse({ ok: true, deletedId: id });
  }

  return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405);
}

/**
 * Serves a public receipt's illustration ONLY when `illustrationId` is referenced by the receipt's own
 * `snapshot.problemIllustration.id` or `snapshot.reconstructedItem.illustration.id`, and belongs to its teacher: the
 * snapshot is what the teacher's browser sent, so the number alone proves nothing.
 */
export async function servePublicReceiptIllustration(
  env: WorkerEnv,
  snapshot: unknown,
  illustrationId: string,
  teacherId: string,
): Promise<Response> {
  if (!ILLUSTRATION_UUID_RE.test(illustrationId)) {
    return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404, PUBLIC_ERR_HEADERS);
  }
  if (!isRecord(snapshot)) {
    return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404, PUBLIC_ERR_HEADERS);
  }

  const target = illustrationId.toLowerCase();
  const probIll = isRecord(snapshot.problemIllustration) && typeof snapshot.problemIllustration.id === 'string'
    ? snapshot.problemIllustration.id.trim().toLowerCase()
    : '';
  const recItem = isRecord(snapshot.reconstructedItem) ? snapshot.reconstructedItem : null;
  const recIll = recItem && isRecord(recItem.illustration) && typeof recItem.illustration.id === 'string'
    ? recItem.illustration.id.trim().toLowerCase()
    : '';

  if (target !== probIll && target !== recIll) {
    return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404, PUBLIC_ERR_HEADERS);
  }

  const lookup = await sbAdminFetch(
    env,
    `/rest/v1/item_illustrations?id=eq.${encodeURIComponent(illustrationId)}&teacher_id=eq.${encodeURIComponent(teacherId)}&select=id,storage_path,mime_type`,
  );
  if (!lookup.ok) {
    return jsonResponse({ error: '삽화를 불러오지 못했습니다.' }, 500, PUBLIC_ERR_HEADERS);
  }
  const rows = (await lookup.json().catch(() => [])) as Array<{
    id: string;
    storage_path: string;
    mime_type: string;
  }>;
  const row = rows[0];
  if (!row) {
    return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404, PUBLIC_ERR_HEADERS);
  }

  const validatedPath = safeIllustrationStoragePath(row.storage_path);
  if (!validatedPath) {
    return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404, PUBLIC_ERR_HEADERS);
  }

  const obj = await sbAdminFetch(env, `/storage/v1/object/${ILLUSTRATION_BUCKET}/${validatedPath}`);
  if (obj.status === 404 || obj.status === 400) {
    return jsonResponse({ error: '삽화를 찾을 수 없습니다.' }, 404, PUBLIC_ERR_HEADERS);
  }
  if (!obj.ok || !obj.body) {
    return jsonResponse({ error: '삽화를 불러오지 못했습니다.' }, 502, PUBLIC_ERR_HEADERS);
  }

  const bytes = new Uint8Array(await obj.arrayBuffer());
  const detected = sniffImageDimensions(bytes);
  if (!detected || detected.mimeType !== row.mime_type) {
    return jsonResponse({ error: '삽화를 불러오지 못했습니다.' }, 502, PUBLIC_ERR_HEADERS);
  }

  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': detected.mimeType,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
    },
  });
}
