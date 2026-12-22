import { intEnv, type WorkerEnv } from '../env.ts';
import { hasSupabaseConfig, sbAdminFetch } from '../auth.ts';

const MIN_SECRET_LENGTH = 32;
const ONLINE_HEARTBEAT_WINDOW_MS = 60_000;
const CLAIM_POLL_INTERVAL_MS = 1_000;
const EXEC_POLL_INTERVAL_MS = 2_000;
const EXEC_TIMEOUT_MS = 240_000;

export type LocalWorkerJobKind = 'reconstruct' | 'revise-item' | 'redraw-figure';

export type LocalWorkerPipelineResult<T = Record<string, unknown>> =
  | { usedLocal: true; result: T; jobId: string; workerId?: string }
  | { usedLocal: false; reason: string; jobId?: string };

export function isLocalWorkerSecretConfigured(env: WorkerEnv): boolean {
  const secret = env.BAEUM_LOCAL_WORKER_SECRET?.trim() || '';
  return secret.length >= MIN_SECRET_LENGTH;
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const va = new Uint8Array(da);
  const vb = new Uint8Array(db);
  let diff = a.length ^ b.length;
  for (let i = 0; i < va.length; i += 1) {
    diff |= va[i] ^ vb[i];
  }
  return diff === 0;
}

/**
 * Verifies the `X-Baeum-Local-Worker-Key` header against `env.BAEUM_LOCAL_WORKER_SECRET`
 * using constant-time comparison (requires configured secret >= 32 characters).
 */
export async function verifyLocalWorkerSecret(request: Request, env: WorkerEnv): Promise<boolean> {
  if (!isLocalWorkerSecretConfigured(env)) return false;
  const expected = env.BAEUM_LOCAL_WORKER_SECRET!.trim();
  const provided = request.headers.get('X-Baeum-Local-Worker-Key') || '';
  if (!provided) return false;
  return constantTimeEqual(provided, expected);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface LocalJobRow {
  id: string;
  status: 'queued' | 'claimed' | 'completed' | 'failed' | 'cancelled';
  result?: unknown;
  error_code?: string | null;
  error_message?: string | null;
  worker_id?: string | null;
}

/** A job's payload without the student's photo: once the job has ended nothing needs it. */
export function withoutPhoto(payload: Record<string, unknown> | null): Record<string, unknown> {
  return payload?.image ? { ...payload, image: null } : payload ?? {};
}

async function clearJobPhoto(env: WorkerEnv, jobId: string, payload: Record<string, unknown>): Promise<void> {
  if (!payload.image) return;
  await sbAdminFetch(env, `/rest/v1/baeum_local_jobs?id=eq.${encodeURIComponent(jobId)}&status=in.(completed,failed,cancelled)`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ payload: withoutPhoto(payload) }),
  }).catch(() => {}); // the nightly cleanup empties what is left
}

async function readLocalJob(env: WorkerEnv, jobId: string): Promise<LocalJobRow | null> {
  const res = await sbAdminFetch(
    env,
    `/rest/v1/baeum_local_jobs?id=eq.${encodeURIComponent(jobId)}&select=id,status,result,error_code,error_message,worker_id`,
  );
  if (!res.ok) return null;
  const rows = (await res.json().catch(() => [])) as LocalJobRow[];
  return rows[0] ?? null;
}

/**
 * Attempts to run a reconstruct / revise-item / redraw-figure pipeline on an online local Mac mini worker.
 * - Immediately falls back if secret is unset, Supabase is unconfigured, teacher has `personalKeyFirst`,
 *   or no active unpaused worker sent a heartbeat in the last 60 seconds.
 * - Enqueues a job in `baeum_local_jobs` and waits up to `LOCAL_WORKER_CLAIM_TIMEOUT_MS` (default 15s)
 *   for a local worker to claim it; if unclaimed, atomically cancels and re-reads once before falling back.
 * - Once claimed, waits up to 240s for completion; any failure or timeout returns `{ usedLocal: false }`
 *   so the caller falls back cleanly to the cloud pipeline.
 * - However it ends, the student's photo is taken out of the job.
 */
export async function tryLocalWorkerPipeline<T = Record<string, unknown>>(
  env: WorkerEnv,
  params: {
    teacherId: string;
    kind: LocalWorkerJobKind;
    payload: Record<string, unknown>;
    personalKeyFirst: boolean;
  },
): Promise<LocalWorkerPipelineResult<T>> {
  if (!isLocalWorkerSecretConfigured(env) || !hasSupabaseConfig(env) || params.personalKeyFirst) {
    return { usedLocal: false, reason: 'disabled' };
  }

  let enqueuedId = '';
  try {
    const nowMs = Date.now();
    const iso60sAgo = new Date(nowMs - ONLINE_HEARTBEAT_WINDOW_MS).toISOString();
    const workersRes = await sbAdminFetch(
      env,
      `/rest/v1/baeum_local_workers?status=eq.online&last_seen_at=gt.${encodeURIComponent(iso60sAgo)}&select=worker_id,paused_until&limit=5`,
    );
    if (!workersRes.ok) {
      return { usedLocal: false, reason: 'worker_check_failed' };
    }
    const workers = (await workersRes.json().catch(() => [])) as Array<{
      worker_id?: string;
      paused_until?: string | null;
    }>;
    const activeOnline = workers.some((w) => {
      if (!w?.worker_id) return false;
      if (!w.paused_until) return true;
      const pausedMs = Date.parse(w.paused_until);
      return Number.isNaN(pausedMs) || pausedMs <= nowMs;
    });
    if (!activeOnline) {
      return { usedLocal: false, reason: 'worker_offline' };
    }

    const insertRes = await sbAdminFetch(env, '/rest/v1/baeum_local_jobs', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        teacher_id: params.teacherId,
        kind: params.kind,
        status: 'queued',
        payload: params.payload,
      }),
    });
    if (!insertRes.ok) {
      return { usedLocal: false, reason: 'enqueue_failed' };
    }
    const insertedRows = (await insertRes.json().catch(() => [])) as Array<{ id?: string }>;
    const jobId = insertedRows[0]?.id;
    if (!jobId) {
      return { usedLocal: false, reason: 'enqueue_failed' };
    }

    enqueuedId = jobId;
    const claimTimeoutMs = intEnv(env.LOCAL_WORKER_CLAIM_TIMEOUT_MS, 15_000, 1_000, 60_000);
    const claimDeadline = Date.now() + claimTimeoutMs;
    let currentRow: LocalJobRow | null = null;

    // Phase 1: Wait for claim up to claimTimeoutMs (polling every 1s)
    while (Date.now() < claimDeadline) {
      const waitMs = Math.min(CLAIM_POLL_INTERVAL_MS, Math.max(50, claimDeadline - Date.now()));
      await sleep(waitMs);
      const row = await readLocalJob(env, jobId);
      if (!row) {
        return { usedLocal: false, reason: 'job_missing', jobId };
      }
      currentRow = row;
      if (row.status === 'completed') {
        return {
          usedLocal: true,
          result: (row.result && typeof row.result === 'object' ? row.result : {}) as T,
          jobId,
          workerId: row.worker_id ?? undefined,
        };
      }
      if (row.status === 'failed' || row.status === 'cancelled') {
        return { usedLocal: false, reason: row.error_code || 'local_failed', jobId };
      }
      if (row.status === 'claimed') {
        break;
      }
    }

    // If still queued after claimTimeoutMs, atomically cancel only if still queued, then re-read once
    if (!currentRow || currentRow.status === 'queued') {
      await sbAdminFetch(
        env,
        `/rest/v1/baeum_local_jobs?id=eq.${encodeURIComponent(jobId)}&status=eq.queued`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            status: 'cancelled',
            error_code: 'claim_timeout',
            completed_at: new Date().toISOString(),
          }),
        },
      ).catch(() => {});

      const reRead = await readLocalJob(env, jobId);
      if (!reRead || reRead.status === 'cancelled' || reRead.status === 'queued') {
        return { usedLocal: false, reason: 'claim_timeout', jobId };
      }
      if (reRead.status === 'completed') {
        return {
          usedLocal: true,
          result: (reRead.result && typeof reRead.result === 'object' ? reRead.result : {}) as T,
          jobId,
          workerId: reRead.worker_id ?? undefined,
        };
      }
      if (reRead.status === 'failed') {
        return { usedLocal: false, reason: reRead.error_code || 'local_failed', jobId };
      }
      currentRow = reRead;
    }

    // Phase 2: Job is claimed — poll every 2s up to 240s for completion
    const execDeadline = Date.now() + EXEC_TIMEOUT_MS;
    while (Date.now() < execDeadline) {
      const waitMs = Math.min(EXEC_POLL_INTERVAL_MS, Math.max(100, execDeadline - Date.now()));
      await sleep(waitMs);
      const row = await readLocalJob(env, jobId);
      if (!row) {
        return { usedLocal: false, reason: 'job_missing', jobId };
      }
      if (row.status === 'completed') {
        return {
          usedLocal: true,
          result: (row.result && typeof row.result === 'object' ? row.result : {}) as T,
          jobId,
          workerId: row.worker_id ?? undefined,
        };
      }
      if (row.status === 'failed' || row.status === 'cancelled') {
        return { usedLocal: false, reason: row.error_code || 'local_failed', jobId };
      }
    }

    // Best-effort mark timed-out claim as failed
    await sbAdminFetch(
      env,
      `/rest/v1/baeum_local_jobs?id=eq.${encodeURIComponent(jobId)}&status=eq.claimed`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          status: 'failed',
          error_code: 'exec_timeout',
          error_message: '로컬 작업기 응답 시간 초과로 클라우드로 전환했습니다.',
          completed_at: new Date().toISOString(),
        }),
      },
    ).catch(() => {});

    return { usedLocal: false, reason: 'exec_timeout', jobId };
  } catch (err) {
    console.warn('local_worker_pipeline_error', err);
    return { usedLocal: false, reason: 'queue_error' };
  } finally {
    if (enqueuedId) await clearJobPhoto(env, enqueuedId, params.payload);
  }
}
