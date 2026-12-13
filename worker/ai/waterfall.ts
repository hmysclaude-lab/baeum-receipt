import type {
  AiFeature,
  AiProviderStatus,
  AiResponseMeta,
  PreferredAiProvider,
  TeacherPreferences,
} from '../../src/types/domain.ts';
import {
  CLAUDE_PRESET_IDS,
  DEFAULT_TEACHING_LINK_LABEL,
  DEFAULT_TEACHING_LINK_URL,
  GEMINI_PRESET_IDS,
  isSafeModelName,
  sanitizeTeachingLinkLabel,
  sanitizeTeachingLinkUrl,
} from '../../src/lib/modelCatalog.ts';
import { intEnv, type WorkerEnv } from '../env.ts';
import { decryptPersonalKey, hasSupabaseConfig, sbAdminFetch } from '../auth.ts';
import {
  AiTimeoutError,
  BadAiRequestError,
  callAnthropicMessages,
  IncompleteAiResponseError,
  ProviderExhaustedError,
  type AiImageInput,
} from './anthropic.ts';
import { getAiFeatureProfile, resolveVertexThinkingLevel } from '../../src/lib/aiFeatureProfiles.ts';
import { PERSONAL_GEMINI_DEFAULT_MODEL } from '../../src/lib/personalKeyModels.ts';
import { callPersonalGeminiApi, callVertexGemini, parseVertexEnvConfig } from './vertex.ts';
import { extractAndParseJson } from './jsonRepair.ts';

export class PersonalKeyRequiredError extends Error {
  override readonly name = 'PersonalKeyRequiredError';
  constructor(
    readonly message: string,
    readonly tiersAttempted: string[],
  ) {
    super(message);
  }
}

export class PersonalKeyFailedError extends Error {
  override readonly name = 'PersonalKeyFailedError';
  constructor(
    readonly message: string,
    readonly tiersAttempted: string[],
  ) {
    super(message);
  }
}

export class ServiceDependencyError extends Error {
  override readonly name = 'ServiceDependencyError';
  constructor(readonly message = '계정 설정 또는 키 저장소와 일시적으로 통신할 수 없습니다. 잠시 후 다시 시도해 주세요.') {
    super(message);
  }
}

export class AiUpstreamUnavailableError extends Error {
  override readonly name = 'AiUpstreamUnavailableError';
  constructor(
    readonly message = '공용 Claude · Vertex AI 서버 응답이 지연되거나 일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요. (별도 개인 API 키 등록은 필요하지 않습니다)',
    readonly tiersAttempted: string[] = [],
  ) {
    super(message);
  }
}

const TRANSIENT_OPERATOR_CODES = new Set([
  'tier1:error',
  'tier2:error',
  'tier1:timeout',
  'tier2:timeout',
  'tier1:deadline',
  'tier2:deadline',
]);

/**
 * Maps detailed internal pool codes (expired/quota_reached/cooldown/config_error)
 * to coarse client-safe codes so global pool ceilings and credit cutoffs are never disclosed.
 */
export function toClientSafeFallbackCodes(internalCodes: string[]): string[] {
  return internalCodes.map((code) => {
    if (code.startsWith('tier1:')) return 'tier1:unavailable';
    if (code.startsWith('tier2:')) return 'tier2:unavailable';
    if (code.startsWith('tier3_anthropic:')) return 'tier3_anthropic:error';
    if (code.startsWith('tier3_gemini:')) return 'tier3_gemini:error';
    return 'unavailable';
  });
}

interface StoredPersonalKey {
  provider: 'anthropic' | 'gemini';
  encrypted_key: string;
  key_iv: string;
  key_mask: string;
  key_version?: number | null;
  model_override?: string | null;
}

// Per-isolate circuit breaker for exhausted/down operator tiers (5-minute cooldown)
const TIER_COOLDOWN_MS = 5 * 60_000;
const tierCooldownUntil = new Map<1 | 2, number>();

function isTierInCooldown(tier: 1 | 2): boolean {
  const until = tierCooldownUntil.get(tier);
  if (!until) return false;
  if (Date.now() >= until) {
    tierCooldownUntil.delete(tier);
    return false;
  }
  return true;
}

function tripTierCooldown(tier: 1 | 2): void {
  tierCooldownUntil.set(tier, Date.now() + TIER_COOLDOWN_MS);
}

export function resetTierCooldownsForTest(): void {
  tierCooldownUntil.clear();
}

function kstBudgetDay(): string {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  return kst.toISOString().slice(0, 10);
}

/**
 * Atomically reserves an operator-pool AI slot in Postgres (`reserve_ai_slot` RPC).
 * Fails closed: returns null whenever Supabase is unconfigured, the RPC errors, or any daily limit is reached.
 */
async function reserveOperatorSlot(
  env: WorkerEnv,
  params: {
    teacherId: string;
    feature: AiFeature;
    tier: 1 | 2;
    provider: 'anthropic' | 'vertex';
    model: string;
    tierLimit: number;
    teacherLimit: number;
  },
): Promise<string | null> {
  if (!hasSupabaseConfig(env)) return null;
  try {
    const res = await sbAdminFetch(env, '/rest/v1/rpc/reserve_ai_slot', {
      method: 'POST',
      body: JSON.stringify({
        p_teacher: params.teacherId,
        p_feature: params.feature,
        p_tier: params.tier,
        p_provider: params.provider,
        p_model: params.model,
        p_tier_limit: params.tierLimit,
        p_teacher_limit: params.teacherLimit,
      }),
    });
    if (!res.ok) {
      console.error('reserve_ai_slot_failed', res.status);
      return null;
    }
    const id = (await res.json().catch(() => null)) as string | null;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch (err) {
    console.error('reserve_ai_slot_exception', err);
    return null;
  }
}

async function settleOperatorSlot(
  env: WorkerEnv,
  slotId: string,
  patch: {
    status: 'ok' | 'exhausted' | 'error';
    modelName?: string;
    inputTokens?: number;
    outputTokens?: number;
    errorCode?: string | null;
  },
): Promise<void> {
  if (!hasSupabaseConfig(env)) return;
  try {
    const res = await sbAdminFetch(env, `/rest/v1/ai_usage_ledger?id=eq.${encodeURIComponent(slotId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        status: patch.status,
        ...(patch.modelName ? { model_name: patch.modelName } : {}),
        ...(patch.inputTokens !== undefined ? { input_tokens: patch.inputTokens } : {}),
        ...(patch.outputTokens !== undefined ? { output_tokens: patch.outputTokens } : {}),
        error_code: patch.errorCode ?? null,
      }),
    });
    if (!res.ok) {
      console.error('settle_ai_slot_failed', res.status);
    }
  } catch (err) {
    console.error('settle_ai_slot_exception', err);
  }
}

/**
 * Marks stale `reserved` ledger rows older than 15 minutes as abandoned errors.
 * Called from Cloudflare scheduled cron so long calls (up to 600s deadline) are never swept prematurely.
 */
export async function sweepAbandonedReservations(env: WorkerEnv): Promise<boolean> {
  if (!hasSupabaseConfig(env)) return false;
  const cutoffIso = new Date(Date.now() - 15 * 60_000).toISOString();
  try {
    const res = await sbAdminFetch(
      env,
      `/rest/v1/ai_usage_ledger?status=eq.reserved&created_at=lt.${encodeURIComponent(cutoffIso)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          status: 'error',
          error_code: 'abandoned',
        }),
      },
    );
    if (!res.ok) {
      console.error('sweep_abandoned_reservations_failed', res.status);
      return false;
    }
    return true;
  } catch (err) {
    console.error('sweep_abandoned_reservations_exception', err);
    return false;
  }
}

async function recordTier3Usage(
  env: WorkerEnv,
  entry: {
    teacherId: string;
    feature: AiFeature;
    provider: 'byok_anthropic' | 'byok_gemini';
    model: string;
    status: 'ok' | 'error';
    inputTokens?: number;
    outputTokens?: number;
    errorCode?: string;
  },
): Promise<void> {
  if (!hasSupabaseConfig(env)) return;
  try {
    const res = await sbAdminFetch(env, '/rest/v1/ai_usage_ledger', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        budget_day: kstBudgetDay(),
        teacher_id: entry.teacherId,
        feature: entry.feature,
        provider_tier: 3,
        provider_name: entry.provider,
        model_name: entry.model,
        status: entry.status,
        input_tokens: entry.inputTokens ?? null,
        output_tokens: entry.outputTokens ?? null,
        error_code: entry.errorCode ?? null,
      }),
    });
    if (!res.ok) console.error('record_tier3_usage_failed', res.status);
  } catch (err) {
    console.error('record_tier3_usage_exception', err);
  }
}

async function loadTeacherPersonalKeys(
  env: WorkerEnv,
  teacherId: string,
  opts?: { strict?: boolean },
): Promise<StoredPersonalKey[]> {
  if (!hasSupabaseConfig(env)) return [];
  const res = await sbAdminFetch(
    env,
    `/rest/v1/teacher_api_keys?teacher_id=eq.${encodeURIComponent(teacherId)}&select=provider,encrypted_key,key_iv,key_mask,key_version,model_override`,
  );
  if (!res.ok) {
    if (opts?.strict) {
      throw new ServiceDependencyError('개인 API 키 정보를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }
    return [];
  }
  return ((await res.json().catch(() => [])) as StoredPersonalKey[]) || [];
}

function resolveEffectiveModel(
  requested: string | null | undefined,
  defaultModel: string,
  presetIds: Set<string>,
  userRole: 'master' | 'teacher',
): string {
  const trimmed = (requested || '').trim();
  if (!trimmed || !isSafeModelName(trimmed)) return defaultModel;
  if (userRole === 'master') return trimmed;
  return presetIds.has(trimmed) ? trimmed : defaultModel;
}

/**
 * Model a personal key is called with at run time (same rule as `runWaterfallJson`): the key's own model, else
 * for Claude the account's Claude model choice, else for Gemini the AI Studio default. Used by the save-time test.
 */
export async function resolvePersonalKeyModel(
  env: WorkerEnv,
  teacherId: string,
  userRole: 'master' | 'teacher' | undefined,
  provider: 'anthropic' | 'gemini',
  modelOverride: string | null,
): Promise<string> {
  if (modelOverride && isSafeModelName(modelOverride)) return modelOverride;
  if (provider === 'gemini') return PERSONAL_GEMINI_DEFAULT_MODEL;
  const profile = await loadTeacherProfileConfig(env, teacherId, 14);
  const defaultClaudeModel = (env.ANTHROPIC_DEFAULT_MODEL || 'claude-opus-5-5').trim();
  return resolveEffectiveModel(
    profile.preferences.preferredClaudeModel,
    defaultClaudeModel,
    CLAUDE_PRESET_IDS,
    userRole === 'master' ? 'master' : 'teacher',
  );
}

type TeacherProfileLoadResult =
  | { ok: true; photoRetentionDays: number; preferences: TeacherPreferences }
  | { ok: false; photoRetentionDays: number; preferences: TeacherPreferences };

async function loadTeacherProfileConfig(
  env: WorkerEnv,
  teacherId: string,
  defaultRetention: number,
): Promise<TeacherProfileLoadResult> {
  const defaults: TeacherPreferences = {
    preferredProvider: 'auto',
    preferredClaudeModel: null,
    preferredGeminiModel: null,
    allowFallback: true,
    teachingLinkUrl: DEFAULT_TEACHING_LINK_URL,
    teachingLinkLabel: DEFAULT_TEACHING_LINK_LABEL,
  };
  if (!hasSupabaseConfig(env)) {
    return { ok: true, photoRetentionDays: defaultRetention, preferences: defaults };
  }
  try {
    const profRes = await sbAdminFetch(
      env,
      `/rest/v1/teacher_profiles?id=eq.${encodeURIComponent(teacherId)}&select=photo_retention_days,preferred_provider,preferred_claude_model,preferred_gemini_model,allow_fallback,teaching_link_url,teaching_link_label,personal_key_first,reveal_answers_default`,
    );
    if (!profRes.ok) return { ok: false, photoRetentionDays: defaultRetention, preferences: defaults };
    const rows = (await profRes.json().catch(() => [])) as Array<{
      photo_retention_days?: number;
      preferred_provider?: string | null;
      preferred_claude_model?: string | null;
      preferred_gemini_model?: string | null;
      allow_fallback?: boolean | null;
      teaching_link_url?: string | null;
      teaching_link_label?: string | null;
      personal_key_first?: boolean | null;
      reveal_answers_default?: boolean | null;
    }>;
    const row = rows[0];
    // Genuine no-row case (new teacher before first preference save) safely uses defaults
    if (!row) return { ok: true, photoRetentionDays: defaultRetention, preferences: defaults };
    const preferredProvider: PreferredAiProvider =
      row.preferred_provider === 'anthropic' || row.preferred_provider === 'gemini' ? row.preferred_provider : 'auto';
    return {
      ok: true,
      photoRetentionDays: row.photo_retention_days || defaultRetention,
      preferences: {
        preferredProvider,
        preferredClaudeModel: row.preferred_claude_model || null,
        preferredGeminiModel: row.preferred_gemini_model || null,
        allowFallback: row.allow_fallback !== false,
        teachingLinkUrl: sanitizeTeachingLinkUrl(row.teaching_link_url) || DEFAULT_TEACHING_LINK_URL,
        teachingLinkLabel: sanitizeTeachingLinkLabel(row.teaching_link_label || DEFAULT_TEACHING_LINK_LABEL),
        personalKeyFirst: row.personal_key_first === true,
        revealAnswersDefault: row.reveal_answers_default === true,
      },
    };
  } catch {
    return { ok: false, photoRetentionDays: defaultRetention, preferences: defaults };
  }
}

export interface TeacherIllustrationAuth {
  personalKeyFirst: boolean;
  allowFallback: boolean;
  preferredProvider: PreferredAiProvider;
  personalGeminiKey: string | null;
}

/**
 * Loads the teacher's personal-key-first preference and decrypted BYOK Gemini key (if saved)
 * for cloud illustration generation and local-worker queue eligibility.
 */
export async function loadTeacherIllustrationAuth(
  env: WorkerEnv,
  teacherId: string,
): Promise<TeacherIllustrationAuth> {
  const defaultRetention = intEnv(env.DEFAULT_PHOTO_RETENTION_DAYS, 14, 7, 30);
  const [profile, keys] = await Promise.all([
    loadTeacherProfileConfig(env, teacherId, defaultRetention),
    loadTeacherPersonalKeys(env, teacherId).catch(() => []),
  ]);
  let personalGeminiKey: string | null = null;
  const encSecret = env.KEY_ENCRYPTION_SECRET || '';
  const gemKey = keys.find((k) => k.provider === 'gemini');
  if (gemKey && encSecret.length >= 16) {
    try {
      personalGeminiKey = await decryptPersonalKey(gemKey.encrypted_key, gemKey.key_iv, encSecret, {
        teacherId,
        provider: 'gemini',
        keyVersion: gemKey.key_version ?? 1,
      });
    } catch (err) {
      console.error('load_teacher_illustration_gemini_key_failed', err);
    }
  }
  return {
    personalKeyFirst: profile.preferences.personalKeyFirst === true,
    allowFallback: profile.preferences.allowFallback !== false,
    preferredProvider: profile.preferences.preferredProvider,
    personalGeminiKey,
  };
}

/**
 * Resolves effective daily call caps.
 * Operator credit pools default to 1,000 calls/day per provider (Claude & Vertex AI).
 * `TEACHER_DAILY_FREE_LIMIT` defaults to `0` (unlimited per approved member within the shared pool).
 */
function resolveDailyLimits(
  env: WorkerEnv,
  userRole: 'master' | 'teacher',
): { claudeLimit: number; vertexLimit: number; teacherLimit: number } {
  const claudeLimit = intEnv(env.OPERATOR_DAILY_CLAUDE_LIMIT, 1000);
  const vertexLimit = intEnv(env.OPERATOR_DAILY_VERTEX_LIMIT, 1000);
  const baseTeacherLimit = intEnv(env.TEACHER_DAILY_FREE_LIMIT, 0);
  const teacherLimit =
    baseTeacherLimit <= 0
      ? 0
      : userRole === 'master'
        ? claudeLimit <= 0
          ? 0
          : Math.max(baseTeacherLimit, claudeLimit)
        : baseTeacherLimit;
  return { claudeLimit, vertexLimit, teacherLimit };
}

/**
 * Returns caller-safe AI provider status for an authenticated teacher.
 * Never discloses operator daily totals, global ceilings, or internal credit cutoff dates.
 */
export async function getAiProviderStatus(
  env: WorkerEnv,
  teacherId: string,
  userRole: 'master' | 'teacher' = 'teacher',
  userEmail?: string,
): Promise<AiProviderStatus> {
  const { claudeLimit, vertexLimit, teacherLimit } = resolveDailyLimits(env, userRole);
  const defaultRetention = intEnv(env.DEFAULT_PHOTO_RETENTION_DAYS, 14, 7, 30);

  let teacherDailyUsed = 0;
  let tier1HasHeadroom = false;
  let tier2HasHeadroom = false;

  if (hasSupabaseConfig(env)) {
    const sumRes = await sbAdminFetch(env, '/rest/v1/rpc/get_ai_quota_summary', {
      method: 'POST',
      body: JSON.stringify({
        p_teacher: teacherId,
        p_tier1_limit: claudeLimit,
        p_tier2_limit: vertexLimit,
      }),
    });
    if (sumRes.ok) {
      const rows = (await sumRes.json().catch(() => [])) as Array<{
        teacher_daily?: number;
        tier1_has_headroom?: boolean;
        tier2_has_headroom?: boolean;
      }>;
      const row = rows[0];
      if (row) {
        teacherDailyUsed = Number(row.teacher_daily || 0);
        tier1HasHeadroom = Boolean(row.tier1_has_headroom);
        tier2HasHeadroom = Boolean(row.tier2_has_headroom);
      }
    }
  }

  const [keys, profileCfg] = await Promise.all([
    loadTeacherPersonalKeys(env, teacherId),
    loadTeacherProfileConfig(env, teacherId, defaultRetention),
  ]);
  const { photoRetentionDays, preferences } = profileCfg;

  const claudeConfigured = Boolean(env.ANTHROPIC_API_KEY?.trim()) && hasSupabaseConfig(env);
  const defaultClaudeModel = (env.ANTHROPIC_DEFAULT_MODEL || 'claude-opus-5-5').trim();
  const effectiveClaudeModel = resolveEffectiveModel(
    preferences.preferredClaudeModel,
    defaultClaudeModel,
    CLAUDE_PRESET_IDS,
    userRole,
  );

  let vertexConfig = null;
  try {
    vertexConfig = hasSupabaseConfig(env) ? parseVertexEnvConfig(env) : null;
  } catch {
    vertexConfig = null;
  }
  const defaultGeminiModel = vertexConfig?.primaryModel || (env.VERTEX_PRIMARY_MODEL || 'gemini-4-neon').trim();
  const effectiveGeminiModel = resolveEffectiveModel(
    preferences.preferredGeminiModel,
    defaultGeminiModel,
    GEMINI_PRESET_IDS,
    userRole,
  );

  const vertexNotExpired = vertexConfig ? Date.now() < vertexConfig.creditCutoffMs : false;
  const teacherFreeLeft = teacherLimit <= 0 || teacherDailyUsed < teacherLimit;
  const tier1Avail = claudeConfigured && tier1HasHeadroom && teacherFreeLeft && !isTierInCooldown(1);
  const tier2Avail = Boolean(
    vertexConfig && vertexNotExpired && tier2HasHeadroom && teacherFreeLeft && !isTierInCooldown(2),
  );

  const anthKey = keys.find((k) => k.provider === 'anthropic');
  const gemKey = keys.find((k) => k.provider === 'gemini');
  const hasUsablePersonalKey =
    !preferences.allowFallback && preferences.preferredProvider === 'anthropic'
      ? Boolean(anthKey)
      : !preferences.allowFallback && preferences.preferredProvider === 'gemini'
        ? Boolean(gemKey)
        : Boolean(anthKey || gemKey);
  const tier3Avail = Boolean(
    hasUsablePersonalKey && env.KEY_ENCRYPTION_SECRET && env.KEY_ENCRYPTION_SECRET.length >= 16,
  );

  let activeTier: 1 | 2 | 3 | 0 = 0;
  if (preferences.preferredProvider === 'gemini') {
    activeTier = tier2Avail
      ? 2
      : preferences.allowFallback && tier1Avail
        ? 1
        : tier3Avail
          ? 3
          : 0;
  } else if (preferences.preferredProvider === 'anthropic') {
    activeTier = tier1Avail
      ? 1
      : preferences.allowFallback && tier2Avail
        ? 2
        : tier3Avail
          ? 3
          : 0;
  } else {
    activeTier = tier1Avail ? 1 : tier2Avail ? 2 : tier3Avail ? 3 : 0;
  }
  // "개인 키로 연결": the personal key answers first whenever one is usable.
  const personalFirstActive = preferences.personalKeyFirst === true && tier3Avail;
  if (personalFirstActive) activeTier = 3;

  return {
    mode: hasSupabaseConfig(env) && (claudeConfigured || Boolean(vertexConfig) || tier3Avail) ? 'live' : 'local-offline',
    userRole,
    userEmail,
    preferences,
    tier1Claude: {
      configured: claudeConfigured,
      available: tier1Avail,
      model: effectiveClaudeModel,
      dailyLimit: claudeLimit,
    },
    tier2Vertex: {
      configured: Boolean(vertexConfig),
      available: tier2Avail,
      model: effectiveGeminiModel,
      thinkingLevel: vertexConfig?.thinkingLevel || (env.VERTEX_THINKING_LEVEL || 'XHIGH'),
      fallbackModel: vertexConfig?.fallbackModel || (env.VERTEX_FALLBACK_MODEL || 'gemini-4-hydrogen'),
      dailyLimit: vertexLimit,
    },
    tier3PersonalKey: {
      anthropicSaved: Boolean(anthKey),
      anthropicMask: anthKey?.key_mask || null,
      geminiSaved: Boolean(gemKey),
      geminiMask: gemKey?.key_mask || null,
      anthropicModel: anthKey?.model_override || null,
      geminiModel: gemKey?.model_override || null,
      preferredFirst: personalFirstActive,
    },
    teacherDailyUsed,
    teacherDailyLimit: teacherLimit,
    activeTier,
    photoRetentionDays,
  };
}

/**
 * 3-Tier AI Waterfall Executor (Fail-Closed, Atomically Metered, per-feature time budget):
 *   Tier 1: Operator Anthropic Claude API key (promotional/free credits)
 *   Tier 2: Operator hmysclaude Vertex AI SA -> Gemini 4 Neon [-> Gemini 4 Hydrogen]
 *   Tier 3: Teacher personal API key (BYOK, HKDF+AES-256-GCM+AAD encrypted in Supabase)
 *
 * Timing comes from `AI_FEATURE_PROFILES` (src/lib/aiFeatureProfiles.ts): one total budget per feature, a cap per
 * attempt so a slow first provider cannot starve the fallback, Claude `effort`, and a Gemini thinking level.
 * An operator attempt that ends incomplete (max_tokens/refusal/unparseable) moves on to the other operator tier;
 * the incomplete error is re-thrown only when no operator tier produced a result (never spends a personal key).
 */
export async function runWaterfallJson<T = Record<string, unknown>>(params: {
  env: WorkerEnv;
  teacherId: string;
  userRole?: 'master' | 'teacher';
  feature: AiFeature;
  system: string;
  userPrompt: string;
  image?: AiImageInput | null;
  maxTokens?: number;
  waitUntil?: (p: Promise<unknown>) => void;
}): Promise<{ data: T; meta: AiResponseMeta }> {
  const { env, teacherId, userRole, feature, system, userPrompt, image, maxTokens, waitUntil } = params;
  const effectiveRole: 'master' | 'teacher' = userRole === 'master' ? 'master' : 'teacher';
  const { claudeLimit, vertexLimit, teacherLimit } = resolveDailyLimits(env, effectiveRole);
  const fallbackFrom: string[] = [];
  const profile = getAiFeatureProfile(feature);
  const startedAt = Date.now();
  const deadlineMs = startedAt + profile.totalBudgetMs;
  const remainingMs = () => deadlineMs - Date.now();
  const attemptTimeoutMs = () => Math.max(1_000, Math.min(profile.attemptTimeoutMs, remainingMs()));
  let lastIncomplete: IncompleteAiResponseError | null = null;
  const supabaseReady = hasSupabaseConfig(env);
  const runTracked = (p: Promise<void>): Promise<void> => {
    if (waitUntil) waitUntil(p.catch(() => {}));
    return p;
  };
  // One structured line per provider attempt (Workers observability): where the wait went.
  const logAttempt = (
    tier: string,
    model: string,
    outcome: string,
    t0: number,
    extra: Record<string, unknown> = {},
  ): void => {
    console.log('ai_attempt', {
      feature,
      tier,
      model,
      outcome,
      ms: Date.now() - t0,
      sinceStartMs: Date.now() - startedAt,
      ...extra,
    });
  };

  // Fail closed when teacher profile cannot be loaded so pinned provider/allow_fallback settings are never silently bypassed
  const profileResult = await loadTeacherProfileConfig(
    env,
    teacherId,
    intEnv(env.DEFAULT_PHOTO_RETENTION_DAYS, 14, 7, 30),
  );
  if (!profileResult.ok) {
    throw new ServiceDependencyError('계정 AI 환경설정을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.');
  }
  const { preferences } = profileResult;

  const defaultClaudeModel = (env.ANTHROPIC_DEFAULT_MODEL || 'claude-opus-5-5').trim();
  const claudeModel = resolveEffectiveModel(
    preferences.preferredClaudeModel,
    defaultClaudeModel,
    CLAUDE_PRESET_IDS,
    effectiveRole,
  );

  const tryTier1Claude = async (): Promise<{ data: T; meta: AiResponseMeta } | null> => {
    const claudeKey = env.ANTHROPIC_API_KEY?.trim();
    if (!supabaseReady) {
      fallbackFrom.push('tier1:ledger_unavailable');
      return null;
    }
    if (!claudeKey) {
      fallbackFrom.push('tier1:unconfigured');
      return null;
    }
    if (isTierInCooldown(1)) {
      fallbackFrom.push('tier1:cooldown');
      return null;
    }
    if (remainingMs() < profile.minAttemptMs) {
      fallbackFrom.push('tier1:deadline');
      return null;
    }
    const slotId = await reserveOperatorSlot(env, {
      teacherId,
      feature,
      tier: 1,
      provider: 'anthropic',
      model: claudeModel,
      tierLimit: claudeLimit,
      teacherLimit,
    });
    if (!slotId) {
      fallbackFrom.push('tier1:quota_reached');
      return null;
    }
    let res;
    const t0 = Date.now();
    try {
      res = await callAnthropicMessages({
        apiKey: claudeKey,
        model: claudeModel,
        system,
        userPrompt,
        image,
        maxTokens: maxTokens ?? 12288,
        effort: profile.claudeEffort,
        timeoutMs: attemptTimeoutMs(),
        deadlineMs,
      });
    } catch (err) {
      console.error('tier1_anthropic_failed', err);
      if (err instanceof BadAiRequestError) {
        logAttempt('tier1', claudeModel, 'bad_request', t0);
        await runTracked(settleOperatorSlot(env, slotId, { status: 'error', errorCode: 'tier1:bad_request' }));
        throw err;
      }
      if (err instanceof IncompleteAiResponseError) {
        logAttempt('tier1', claudeModel, `incomplete:${err.stopReason}`, t0);
        await runTracked(
          settleOperatorSlot(env, slotId, {
            status: 'error',
            errorCode: `tier1:incomplete:${err.stopReason}`.slice(0, 40),
          }),
        );
        lastIncomplete = err;
        fallbackFrom.push('tier1:incomplete');
        return null;
      }
      const isExhausted = err instanceof ProviderExhaustedError;
      if (isExhausted) tripTierCooldown(1);
      const code = isExhausted ? 'tier1:exhausted' : err instanceof AiTimeoutError ? 'tier1:timeout' : 'tier1:error';
      logAttempt('tier1', claudeModel, code.slice(6), t0);
      fallbackFrom.push(code);
      await runTracked(
        settleOperatorSlot(env, slotId, {
          status: isExhausted ? 'exhausted' : 'error',
          errorCode: code,
        }),
      );
      return null;
    }

    let parsed: T;
    try {
      parsed = extractAndParseJson<T>(res.text);
    } catch {
      logAttempt('tier1', res.model, 'unparseable', t0, { outputTokens: res.outputTokens });
      await runTracked(
        settleOperatorSlot(env, slotId, {
          status: 'error',
          modelName: res.model,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          errorCode: 'tier1:unparseable',
        }),
      );
      lastIncomplete = new IncompleteAiResponseError('anthropic', 'unparseable');
      fallbackFrom.push('tier1:incomplete');
      return null;
    }
    logAttempt('tier1', res.model, 'ok', t0, {
      effort: profile.claudeEffort,
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
    });
    await runTracked(
      settleOperatorSlot(env, slotId, {
        status: 'ok',
        modelName: res.model,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
      }),
    );
    const safeFallbacks = toClientSafeFallbackCodes(fallbackFrom);
    return {
      data: parsed,
      meta: {
        tier: 1,
        provider: 'anthropic',
        model: res.model,
        ...(safeFallbacks.length ? { fallbackFrom: safeFallbacks } : {}),
      },
    };
  };

  const tryTier2Vertex = async (): Promise<{ data: T; meta: AiResponseMeta } | null> => {
    let vertexCfg = null;
    if (supabaseReady) {
      try {
        vertexCfg = parseVertexEnvConfig(env);
      } catch (err) {
        console.error('tier2_vertex_config_invalid', err);
        fallbackFrom.push('tier2:config_error');
      }
    }
    if (!supabaseReady) {
      fallbackFrom.push('tier2:ledger_unavailable');
      return null;
    }
    if (!vertexCfg) {
      if (!fallbackFrom.includes('tier2:config_error')) fallbackFrom.push('tier2:unconfigured');
      return null;
    }
    if (Date.now() >= vertexCfg.creditCutoffMs) {
      fallbackFrom.push('tier2:expired');
      return null;
    }
    if (isTierInCooldown(2)) {
      fallbackFrom.push('tier2:cooldown');
      return null;
    }
    if (remainingMs() < profile.minAttemptMs) {
      fallbackFrom.push('tier2:deadline');
      return null;
    }
    const chosenGeminiModel = resolveEffectiveModel(
      preferences.preferredGeminiModel,
      vertexCfg.primaryModel,
      GEMINI_PRESET_IDS,
      effectiveRole,
    );
    const effectiveVertexCfg = { ...vertexCfg, primaryModel: chosenGeminiModel };

    const slotId = await reserveOperatorSlot(env, {
      teacherId,
      feature,
      tier: 2,
      provider: 'vertex',
      model: effectiveVertexCfg.primaryModel,
      tierLimit: vertexLimit,
      teacherLimit,
    });
    if (!slotId) {
      fallbackFrom.push('tier2:quota_reached');
      return null;
    }
    const thinkingLevel = resolveVertexThinkingLevel(profile.vertexThinkingLevel, vertexCfg.thinkingLevel);
    let res;
    const t0 = Date.now();
    try {
      res = await callVertexGemini({
        config: effectiveVertexCfg,
        system,
        userPrompt,
        image,
        maxOutputTokens: Math.max(maxTokens ?? 12288, 16384),
        thinkingLevel,
        timeoutMs: attemptTimeoutMs(),
        deadlineMs,
      });
    } catch (err) {
      console.error('tier2_vertex_failed', err);
      const modelTried = effectiveVertexCfg.primaryModel;
      if (err instanceof BadAiRequestError) {
        logAttempt('tier2', modelTried, 'bad_request', t0, { thinkingLevel });
        await runTracked(settleOperatorSlot(env, slotId, { status: 'error', errorCode: 'tier2:bad_request' }));
        throw err;
      }
      if (err instanceof IncompleteAiResponseError) {
        logAttempt('tier2', modelTried, `incomplete:${err.stopReason}`, t0, { thinkingLevel });
        await runTracked(
          settleOperatorSlot(env, slotId, {
            status: 'error',
            errorCode: `tier2:incomplete:${err.stopReason}`.slice(0, 40),
          }),
        );
        lastIncomplete = err;
        fallbackFrom.push('tier2:incomplete');
        return null;
      }
      const isExhausted = err instanceof ProviderExhaustedError;
      if (isExhausted) tripTierCooldown(2);
      const code = isExhausted ? 'tier2:exhausted' : err instanceof AiTimeoutError ? 'tier2:timeout' : 'tier2:error';
      logAttempt('tier2', modelTried, code.slice(6), t0, { thinkingLevel });
      fallbackFrom.push(code);
      await runTracked(
        settleOperatorSlot(env, slotId, {
          status: isExhausted ? 'exhausted' : 'error',
          errorCode: code,
        }),
      );
      return null;
    }

    let parsed: T;
    try {
      parsed = extractAndParseJson<T>(res.text);
    } catch {
      logAttempt('tier2', res.model, 'unparseable', t0, { thinkingLevel, outputTokens: res.outputTokens });
      await runTracked(
        settleOperatorSlot(env, slotId, {
          status: 'error',
          modelName: res.model,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          errorCode: 'tier2:unparseable',
        }),
      );
      lastIncomplete = new IncompleteAiResponseError('vertex', 'unparseable');
      fallbackFrom.push('tier2:incomplete');
      return null;
    }
    logAttempt('tier2', res.model, 'ok', t0, {
      thinkingLevel,
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
    });
    await runTracked(
      settleOperatorSlot(env, slotId, {
        status: 'ok',
        modelName: res.model,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
      }),
    );
    const safeFallbacks = toClientSafeFallbackCodes(fallbackFrom);
    return {
      data: parsed,
      meta: {
        tier: 2,
        provider: 'vertex',
        model: res.model,
        ...(safeFallbacks.length ? { fallbackFrom: safeFallbacks } : {}),
      },
    };
  };

  // Operator pool execution order honoring approved account's provider preference & fallback setting
  const operatorPlan: Array<'anthropic' | 'vertex'> =
    preferences.preferredProvider === 'gemini'
      ? preferences.allowFallback
        ? ['vertex', 'anthropic']
        : ['vertex']
      : preferences.preferredProvider === 'anthropic'
        ? preferences.allowFallback
          ? ['anthropic', 'vertex']
          : ['anthropic']
        : ['anthropic', 'vertex'];

  // ---------------- TIER 3: Teacher Personal API Key (BYOK) ----------------
  const encSecret = env.KEY_ENCRYPTION_SECRET || '';
  let triedPersonalKey = false;
  let personalKeys: StoredPersonalKey[] | null = null;
  // Honor teacher's preferredProvider & allowFallback in Tier 3 BYOK as well
  const byokOrder: Array<'anthropic' | 'gemini'> =
    preferences.preferredProvider === 'gemini'
      ? preferences.allowFallback
        ? ['gemini', 'anthropic']
        : ['gemini']
      : preferences.preferredProvider === 'anthropic'
        ? preferences.allowFallback
          ? ['anthropic', 'gemini']
          : ['anthropic']
        : ['anthropic', 'gemini'];

  /**
   * Calls the teacher's own keys in preference order.
   * failSoft (account set to "개인 키로 연결"): every failure — key error, credit, timeout, incomplete, bad request —
   * is recorded and returns null so the shared operator pool answers instead. Otherwise (last-resort tier) the
   * original semantics hold: incomplete and bad-request responses are re-thrown.
   */
  const tryPersonalKeys = async (failSoft: boolean): Promise<{ data: T; meta: AiResponseMeta } | null> => {
    if (encSecret.length < 16) return null;
    if (!personalKeys) {
      // Strict read on the last-resort path so a DB failure surfaces as 503, not a misleading 402.
      personalKeys = failSoft
        ? await loadTeacherPersonalKeys(env, teacherId).catch(() => [])
        : await loadTeacherPersonalKeys(env, teacherId, { strict: true });
    }
    for (const byokProvider of byokOrder) {
      const stored = personalKeys.find((k) => k.provider === byokProvider);
      if (!stored) continue;
      if (remainingMs() < profile.minAttemptMs) {
        fallbackFrom.push(`tier3_${byokProvider}:deadline`);
        break;
      }
      triedPersonalKey = true;
      const providerTag = byokProvider === 'anthropic' ? 'byok_anthropic' : 'byok_gemini';
      const codePrefix = `tier3_${byokProvider}`;
      const model =
        stored.model_override && isSafeModelName(stored.model_override)
          ? stored.model_override
          : byokProvider === 'anthropic'
            ? claudeModel
            : PERSONAL_GEMINI_DEFAULT_MODEL;
      const t0 = Date.now();
      let recorded = false;
      try {
        const plainKey = await decryptPersonalKey(stored.encrypted_key, stored.key_iv, encSecret, {
          teacherId,
          provider: byokProvider,
          keyVersion: stored.key_version ?? 1,
        });
        const res =
          byokProvider === 'anthropic'
            ? await callAnthropicMessages({
                apiKey: plainKey,
                model,
                system,
                userPrompt,
                image,
                maxTokens: maxTokens ?? 12288,
                effort: profile.claudeEffort,
                timeoutMs: attemptTimeoutMs(),
                deadlineMs,
              })
            : await callPersonalGeminiApi({
                apiKey: plainKey,
                model,
                system,
                userPrompt,
                image,
                thinkingLevel: profile.vertexThinkingLevel,
                maxOutputTokens: Math.max(maxTokens ?? 12288, 16384),
                timeoutMs: attemptTimeoutMs(),
                deadlineMs,
              });
        let parsed: T;
        try {
          parsed = extractAndParseJson<T>(res.text);
        } catch {
          recorded = true;
          await runTracked(
            recordTier3Usage(env, {
              teacherId,
              feature,
              provider: providerTag,
              model: res.model,
              status: 'error',
              inputTokens: res.inputTokens,
              outputTokens: res.outputTokens,
              errorCode: `${codePrefix}:unparseable`,
            }),
          );
          throw new IncompleteAiResponseError(providerTag, 'unparseable');
        }
        await runTracked(
          recordTier3Usage(env, {
            teacherId,
            feature,
            provider: providerTag,
            model: res.model,
            status: 'ok',
            inputTokens: res.inputTokens,
            outputTokens: res.outputTokens,
          }),
        );
        logAttempt('tier3', res.model, 'ok', t0, { provider: providerTag, personalFirst: failSoft });
        return {
          data: parsed,
          meta: {
            tier: 3,
            provider: providerTag,
            model: res.model,
            fallbackFrom: toClientSafeFallbackCodes(fallbackFrom),
          },
        };
      } catch (err) {
        const incomplete = err instanceof IncompleteAiResponseError;
        const bad = err instanceof BadAiRequestError;
        const kind = incomplete ? 'incomplete' : bad ? 'bad_request' : err instanceof AiTimeoutError ? 'timeout' : 'error';
        console.error(`tier3_${providerTag}_failed`, err);
        logAttempt('tier3', model, kind, t0, { provider: providerTag, personalFirst: failSoft });
        if (!recorded && !(incomplete && !failSoft)) {
          await runTracked(
            recordTier3Usage(env, {
              teacherId,
              feature,
              provider: providerTag,
              model,
              status: 'error',
              errorCode: `${codePrefix}:${kind === 'timeout' ? 'error' : kind}`,
            }),
          );
        }
        if (failSoft) {
          fallbackFrom.push(`${codePrefix}:${kind}`);
          continue;
        }
        if (incomplete || bad) throw err;
        fallbackFrom.push(`${codePrefix}:error`);
      }
    }
    return null;
  };

  // "개인 키로 연결": the teacher's own key goes first; any failure falls through to the shared pool.
  const personalFirst = preferences.personalKeyFirst === true;
  if (personalFirst) {
    const own = await tryPersonalKeys(true);
    if (own) return own;
  }
  const personalFailedFirst = personalFirst && triedPersonalKey;

  for (const step of operatorPlan) {
    const out = step === 'anthropic' ? await tryTier1Claude() : await tryTier2Vertex();
    if (out) return personalFailedFirst ? { ...out, meta: { ...out.meta, personalKeyFailed: true } } : out;
  }

  // An operator tier answered but incompletely and no other operator tier recovered: report that, and do not
  // silently move on to spend the teacher's personal key.
  if (lastIncomplete) {
    console.warn('waterfall_incomplete', { teacherId, feature, internal: fallbackFrom, ms: Date.now() - startedAt });
    throw lastIncomplete;
  }

  if (!personalFirst) {
    const own = await tryPersonalKeys(false);
    if (own) return own;
  }

  const clientSafeFallbacks = toClientSafeFallbackCodes(fallbackFrom);
  console.warn('waterfall_exhausted', { teacherId, feature, internal: fallbackFrom, ms: Date.now() - startedAt });

  const operatorTransient = fallbackFrom.some((code) => TRANSIENT_OPERATOR_CODES.has(code));
  if (triedPersonalKey && !(personalFirst && operatorTransient)) {
    throw new PersonalKeyFailedError(
      '저장된 개인 API 키 호출에 실패했습니다. [설정 → 개인 API 키 등록]에서 키 상태와 한도를 확인해 주세요.',
      clientSafeFallbacks,
    );
  }

  if (fallbackFrom.some((code) => TRANSIENT_OPERATOR_CODES.has(code))) {
    throw new AiUpstreamUnavailableError(undefined, clientSafeFallbacks);
  }

  throw new PersonalKeyRequiredError(
    '공용 Claude 및 Vertex AI(Gemini Neon) 크레딧이 모두 소진되었거나 연결되지 않았습니다. [설정 → 개인 API 키 등록]에서 개인 Claude 또는 Gemini 키를 연결하거나 [AI 없이 기본 모드]를 이용해 주세요.',
    clientSafeFallbacks,
  );
}
