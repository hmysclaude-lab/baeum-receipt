import { intEnv, type WorkerEnv } from '../env.ts';
import { hasSupabaseConfig, sbAdminFetch } from '../auth.ts';

/**
 * Voice calls are recorded in `ai_usage_ledger` like every other operator AI call (fail-closed audit):
 * reserve a row before calling Vertex, then settle it. Needs migration 20261210_0009 (feature values).
 */
export type VoiceFeature = 'voice_live' | 'voice_transcribe';

/** Fixed, caller-safe error codes stored in the ledger (never upstream error text). */
export type VoiceErrorCode = 'timeout' | 'upstream' | 'empty' | 'bad_audio' | 'client_gone' | 'exhausted';

/** Same daily ceilings as the AI waterfall (0 = no artificial cap; 20261210_0005). */
function dailyLimits(env: WorkerEnv, role: 'master' | 'teacher'): { vertexLimit: number; teacherLimit: number } {
  const claudeLimit = intEnv(env.OPERATOR_DAILY_CLAUDE_LIMIT, 1000);
  const vertexLimit = intEnv(env.OPERATOR_DAILY_VERTEX_LIMIT, 1000);
  const base = intEnv(env.TEACHER_DAILY_FREE_LIMIT, 0);
  const teacherLimit = base <= 0 ? 0 : role === 'master' ? (claudeLimit <= 0 ? 0 : Math.max(base, claudeLimit)) : base;
  return { vertexLimit, teacherLimit };
}

/** Ledger row id, or null when the ledger is unavailable, the feature is not allowed yet, or a daily cap is hit. */
export async function reserveVoiceSlot(
  env: WorkerEnv,
  params: { teacherId: string; role: 'master' | 'teacher'; feature: VoiceFeature; model: string },
): Promise<string | null> {
  if (!hasSupabaseConfig(env)) return null;
  const { vertexLimit, teacherLimit } = dailyLimits(env, params.role);
  try {
    const res = await sbAdminFetch(env, '/rest/v1/rpc/reserve_ai_slot', {
      method: 'POST',
      body: JSON.stringify({
        p_teacher: params.teacherId,
        p_feature: params.feature,
        p_tier: 2,
        p_provider: 'vertex',
        p_model: params.model,
        p_tier_limit: vertexLimit,
        p_teacher_limit: teacherLimit,
      }),
    });
    if (!res.ok) {
      console.error('voice_reserve_failed', res.status);
      return null;
    }
    const id = (await res.json().catch(() => null)) as string | null;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch (err) {
    console.error('voice_reserve_exception', err instanceof Error ? err.message : 'unknown');
    return null;
  }
}

export async function settleVoiceSlot(
  env: WorkerEnv,
  slotId: string,
  patch: { status: 'ok' | 'error' | 'exhausted'; model?: string; inputTokens?: number; outputTokens?: number; errorCode?: VoiceErrorCode | null },
): Promise<void> {
  if (!hasSupabaseConfig(env)) return;
  try {
    const res = await sbAdminFetch(env, `/rest/v1/ai_usage_ledger?id=eq.${encodeURIComponent(slotId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        status: patch.status,
        ...(patch.model ? { model_name: patch.model } : {}),
        ...(Number.isFinite(patch.inputTokens) ? { input_tokens: patch.inputTokens } : {}),
        ...(Number.isFinite(patch.outputTokens) ? { output_tokens: patch.outputTokens } : {}),
        error_code: patch.errorCode ?? null,
      }),
    });
    if (!res.ok) console.error('voice_settle_failed', res.status);
  } catch (err) {
    console.error('voice_settle_exception', err instanceof Error ? err.message : 'unknown');
  }
}
