import type { WorkerEnv } from '../env.ts';
import { hasSupabaseConfig, sbAdminFetch } from '../auth.ts';
import { jsonResponse, readBodyCapped } from '../securityHeaders.ts';
import { isLocalWorkerSecretConfigured, verifyLocalWorkerSecret, withoutPhoto } from '../ai/localQueue.ts';
import { MAX_ILLUSTRATION_BYTES, storeIllustrationBytes } from './illustrations.ts';
import { ILLUSTRATION_UUID_RE } from '../../src/lib/illustration/types.ts';
import { base64ToBytes } from '../../src/lib/voice/pcm.ts';

const MAX_CONTROL_BODY_BYTES = 64_000;
const MAX_FINISH_BODY_BYTES = 2_000_000;
const MAX_UPLOAD_BODY_BYTES = 3_100_000; // 2 MiB binary -> ~2.8 MB base64 + JSON metadata
const MAX_ILLUSTRATION_B64_CHARS = Math.ceil(MAX_ILLUSTRATION_BYTES / 3) * 4 + 16;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function readStr(body: Record<string, unknown>, keys: readonly string[], max: number): string {
  for (const k of keys) {
    if (typeof body[k] === 'string') {
      return (body[k] as string).trim().slice(0, max);
    }
  }
  return '';
}

async function parseJsonBody(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const capped = await readBodyCapped(request, maxBytes);
  if (!capped.ok) {
    return { ok: false, response: jsonResponse({ error: '요청 본문이 너무 큽니다.' }, 413) };
  }
  try {
    const parsed = JSON.parse(capped.text);
    if (isRecord(parsed)) return { ok: true, body: parsed };
  } catch {
    // fall through
  }
  return { ok: false, response: jsonResponse({ error: '잘못된 JSON 요청입니다.' }, 400) };
}

interface ActiveClaimedJob {
  id: string;
  teacher_id: string;
  kind: string;
  payload: Record<string, unknown> | null;
  lease_expires_at?: string | null;
}

async function loadActiveClaimedJob(
  env: WorkerEnv,
  params: { jobId: string; workerId: string; leaseToken: string },
): Promise<ActiveClaimedJob | null> {
  if (
    !ILLUSTRATION_UUID_RE.test(params.jobId) ||
    !ILLUSTRATION_UUID_RE.test(params.leaseToken) ||
    !params.workerId ||
    params.workerId.length > 80
  ) {
    return null;
  }
  const res = await sbAdminFetch(
    env,
    `/rest/v1/baeum_local_jobs?id=eq.${encodeURIComponent(params.jobId)}&worker_id=eq.${encodeURIComponent(params.workerId)}&lease_token=eq.${encodeURIComponent(params.leaseToken)}&status=eq.claimed&select=id,teacher_id,kind,payload,lease_expires_at`,
  );
  if (!res.ok) return null;
  const rows = (await res.json().catch(() => [])) as ActiveClaimedJob[];
  const row = rows[0];
  if (!row) return null;
  if (row.lease_expires_at) {
    const expiresMs = Date.parse(row.lease_expires_at);
    if (!Number.isNaN(expiresMs) && expiresMs < Date.now()) {
      return null;
    }
  }
  return row;
}

/**
 * Local Mac mini full-pipeline worker bridge under `/api/local-worker/*`:
 * - Returns 404 when `BAEUM_LOCAL_WORKER_SECRET` is not configured (>= 32 chars).
 * - Requires `X-Baeum-Local-Worker-Key` header matching the secret (constant-time).
 */
export async function handleLocalWorkerRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
): Promise<Response> {
  if (!isLocalWorkerSecretConfigured(env)) {
    return jsonResponse({ error: 'Not Found' }, 404);
  }
  const authorized = await verifyLocalWorkerSecret(request, env);
  if (!authorized) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  if (!hasSupabaseConfig(env)) {
    return jsonResponse({ error: 'Supabase 미연결 상태입니다.' }, 503);
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405);
  }

  // POST /api/local-worker/heartbeat
  if (subpath === '/heartbeat') {
    const parsed = await parseJsonBody(request, MAX_CONTROL_BODY_BYTES);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;

    const workerId = readStr(body, ['workerId', 'worker_id'], 80);
    if (!workerId) {
      return jsonResponse({ error: 'workerId가 필요합니다.' }, 400);
    }
    const version = readStr(body, ['version'], 80);
    const capabilities = isRecord(body.capabilities) ? body.capabilities : {};
    const rawStatus = readStr(body, ['status'], 20);
    const status = rawStatus === 'paused' || rawStatus === 'offline' ? rawStatus : 'online';
    const rawPausedUntil = readStr(body, ['pausedUntil', 'paused_until'], 60);
    const pausedUntil =
      rawPausedUntil && !Number.isNaN(Date.parse(rawPausedUntil))
        ? new Date(Date.parse(rawPausedUntil)).toISOString()
        : null;
    const nowIso = new Date().toISOString();

    const res = await sbAdminFetch(env, '/rest/v1/baeum_local_workers?on_conflict=worker_id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        worker_id: workerId,
        version,
        capabilities,
        status,
        paused_until: pausedUntil,
        last_seen_at: nowIso,
        updated_at: nowIso,
      }),
    });
    if (!res.ok) {
      return jsonResponse({ error: '하트비트 기록에 실패했습니다.' }, 500);
    }
    return jsonResponse({ ok: true, workerId, status, serverTime: nowIso });
  }

  // POST /api/local-worker/claim
  if (subpath === '/claim') {
    const parsed = await parseJsonBody(request, MAX_CONTROL_BODY_BYTES);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;

    const workerId = readStr(body, ['workerId', 'worker_id'], 80);
    if (!workerId) {
      return jsonResponse({ error: 'workerId가 필요합니다.' }, 400);
    }
    const version = readStr(body, ['version'], 80);
    const capabilities = isRecord(body.capabilities) ? body.capabilities : {};
    const rawLease = Number(body.leaseSeconds ?? body.lease_seconds ?? 300);
    const leaseSeconds = Number.isFinite(rawLease) ? Math.max(30, Math.min(600, Math.round(rawLease))) : 300;

    const res = await sbAdminFetch(env, '/rest/v1/rpc/claim_baeum_local_job', {
      method: 'POST',
      body: JSON.stringify({
        p_worker_id: workerId,
        p_version: version,
        p_capabilities: capabilities,
        p_lease_seconds: leaseSeconds,
      }),
    });
    if (!res.ok) {
      return jsonResponse({ error: '작업 할당 요청에 실패했습니다.' }, 500);
    }
    const data = await res.json().catch(() => ({ enabled: true, job: null }));
    return jsonResponse(data);
  }

  // POST /api/local-worker/upload-illustration
  if (subpath === '/upload-illustration') {
    const parsed = await parseJsonBody(request, MAX_UPLOAD_BODY_BYTES);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;

    const jobId = readStr(body, ['jobId', 'job_id', 'id'], 64);
    const workerId = readStr(body, ['workerId', 'worker_id'], 80);
    const leaseToken = readStr(body, ['leaseToken', 'lease_token'], 64);

    const job = await loadActiveClaimedJob(env, { jobId, workerId, leaseToken });
    if (!job) {
      return jsonResponse({ error: '유효한 진행 중 작업이 아니거나 리스가 만료되었습니다.' }, 409);
    }

    const rawBase64 = typeof body.base64 === 'string' ? body.base64.replace(/\s+/g, '') : '';
    if (!rawBase64 || rawBase64.length > MAX_ILLUSTRATION_B64_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawBase64)) {
      return jsonResponse({ error: '올바른 Base64 이미지 데이터가 아닙니다.' }, 400);
    }

    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(rawBase64);
    } catch {
      return jsonResponse({ error: 'Base64 디코딩에 실패했습니다.' }, 400);
    }
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ILLUSTRATION_BYTES) {
      return jsonResponse({ error: '삽화 이미지 크기는 최대 2MB까지 지원합니다.' }, 413);
    }

    const bodyCaseId = readStr(body, ['caseId', 'case_id'], 64);
    const payloadCaseId =
      job.payload && typeof job.payload.caseId === 'string' ? job.payload.caseId.trim() : '';
    const caseId = ILLUSTRATION_UUID_RE.test(bodyCaseId)
      ? bodyCaseId
      : ILLUSTRATION_UUID_RE.test(payloadCaseId)
        ? payloadCaseId
        : null;

    const alt = readStr(body, ['alt'], 300);
    const prompt = readStr(body, ['prompt'], 1_500);

    try {
      const illustration = await storeIllustrationBytes(env, {
        teacherId: job.teacher_id,
        caseId,
        bytes,
        alt,
        prompt,
        source: 'local-gpt-image-2',
      });
      return jsonResponse({ ok: true, illustration });
    } catch (err) {
      console.error('local_worker_upload_illustration_failed', err);
      const msg = err instanceof Error ? err.message : '삽화 저장에 실패했습니다.';
      return jsonResponse({ error: msg }, 400);
    }
  }

  // POST /api/local-worker/finish
  if (subpath === '/finish') {
    const parsed = await parseJsonBody(request, MAX_FINISH_BODY_BYTES);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;

    const jobId = readStr(body, ['jobId', 'job_id', 'id'], 64);
    const workerId = readStr(body, ['workerId', 'worker_id'], 80);
    const leaseToken = readStr(body, ['leaseToken', 'lease_token'], 64);
    if (!isRecord(body.result)) {
      return jsonResponse({ error: 'result 객체가 필요합니다.' }, 400);
    }

    const job = await loadActiveClaimedJob(env, { jobId, workerId, leaseToken });
    if (!job) {
      return jsonResponse({ error: '유효한 진행 중 작업이 아니거나 리스가 만료되었습니다.' }, 409);
    }

    const patchRes = await sbAdminFetch(
      env,
      `/rest/v1/baeum_local_jobs?id=eq.${encodeURIComponent(jobId)}&worker_id=eq.${encodeURIComponent(workerId)}&lease_token=eq.${encodeURIComponent(leaseToken)}&status=eq.claimed&select=id`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          status: 'completed',
          result: body.result,
          payload: withoutPhoto(job.payload),
          completed_at: new Date().toISOString(),
        }),
      },
    );
    if (!patchRes.ok) {
      return jsonResponse({ error: '작업 완료 저장에 실패했습니다.' }, 500);
    }
    const updated = (await patchRes.json().catch(() => [])) as unknown[];
    if (!updated.length) {
      return jsonResponse({ error: '유효한 진행 중 작업이 아닙니다.' }, 409);
    }
    return jsonResponse({ ok: true });
  }

  // POST /api/local-worker/fail
  if (subpath === '/fail') {
    const parsed = await parseJsonBody(request, MAX_CONTROL_BODY_BYTES);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;

    const jobId = readStr(body, ['jobId', 'job_id', 'id'], 64);
    const workerId = readStr(body, ['workerId', 'worker_id'], 80);
    const leaseToken = readStr(body, ['leaseToken', 'lease_token'], 64);

    const job = await loadActiveClaimedJob(env, { jobId, workerId, leaseToken });
    if (!job) {
      return jsonResponse({ error: '유효한 진행 중 작업이 아니거나 리스가 만료되었습니다.' }, 409);
    }

    const errorCode = readStr(body, ['errorCode', 'error_code'], 120) || 'local_error';
    const errorMessage = readStr(body, ['errorMessage', 'error_message'], 600);

    const patchRes = await sbAdminFetch(
      env,
      `/rest/v1/baeum_local_jobs?id=eq.${encodeURIComponent(jobId)}&worker_id=eq.${encodeURIComponent(workerId)}&lease_token=eq.${encodeURIComponent(leaseToken)}&status=eq.claimed&select=id`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          status: 'failed',
          error_code: errorCode,
          error_message: errorMessage,
          payload: withoutPhoto(job.payload),
          completed_at: new Date().toISOString(),
        }),
      },
    );
    if (!patchRes.ok) {
      return jsonResponse({ error: '작업 실패 기록에 실패했습니다.' }, 500);
    }
    const updated = (await patchRes.json().catch(() => [])) as unknown[];
    if (!updated.length) {
      return jsonResponse({ error: '유효한 진행 중 작업이 아닙니다.' }, 409);
    }
    return jsonResponse({ ok: true });
  }

  return jsonResponse({ error: '알 수 없는 로컬 작업기 경로입니다.' }, 404);
}
