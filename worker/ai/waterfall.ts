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
  BadAiRequestError,
  callAnthropicMessages,
  IncompleteAiResponseError,
  ProviderExhaustedError,
  type AiImageInput,
} from './anthropic.ts';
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
      `/rest/v1/teacher_profiles?id=eq.${encodeURIComponent(teacherId)}&select=photo_retention_days,preferred_provider,preferred_claude_model,preferred_gemini_model,allow_fallback,teaching_link_url,teaching_link_label`,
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
      },
    };
  } catch {
    return { ok: false, photoRetentionDays: defaultRetention, preferences: defaults };
  }
}

/**
 * Resolves effective daily call caps.
 * `0` means unlimited within upstream Claude API / Vertex AI SA credit limits
 * (default for all master-approved teachers and masters).
 * Positive values still enforce atomic caps via `reserve_ai_slot` if configured.
 */
function resolveDailyLimits(
  env: WorkerEnv,
  userRole: 'master' | 'teacher',
): { claudeLimit: number; vertexLimit: number; teacherLimit: number } {
  const claudeLimit = intEnv(env.OPERATOR_DAILY_CLAUDE_LIMIT, 0);
  const vertexLimit = intEnv(env.OPERATOR_DAILY_VERTEX_LIMIT, 0);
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
  const tier3Avail = Boolean((anthKey || gemKey) && env.KEY_ENCRYPTION_SECRET && env.KEY_ENCRYPTION_SECRET.length >= 16);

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

  return {
    mode: hasSupabaseConfig(env) && (claudeConfigured || Boolean(vertexConfig) || tier3Avail) ? 'live' : 'local-offline',
    userRole,
    userEmail,
    preferences,
    tier1Claude: {
      configured: claudeConfigured,
      available: tier1Avail,
      model: effectiveClaudeModel,
    },
    tier2Vertex: {
      configured: Boolean(vertexConfig),
      available: tier2Avail,
      model: effectiveGeminiModel,
      thinkingLevel: vertexConfig?.thinkingLevel || (env.VERTEX_THINKING_LEVEL || 'XHIGH'),
      fallbackModel: vertexConfig?.fallbackModel || (env.VERTEX_FALLBACK_MODEL || 'gemini-4-hydrogen'),
    },
    tier3PersonalKey: {
      anthropicSaved: Boolean(anthKey),
      anthropicMask: anthKey?.key_mask || null,
      geminiSaved: Boolean(gemKey),
      geminiMask: gemKey?.key_mask || null,
    },
    teacherDailyUsed,
    teacherDailyLimit: teacherLimit,
    activeTier,
    photoRetentionDays,
  };
}

/**
 * 3-Tier AI Waterfall Executor (Fail-Closed, Atomically Metered, Single 90s Deadline):
 *   Tier 1: Operator Anthropic Claude API key (promotional/free credits)
 *   Tier 2: Operator hmysclaude Vertex AI SA -> Gemini 4 Neon (XHIGH) [-> Gemini 4 Hydrogen]
 *   Tier 3: Teacher personal API key (BYOK, HKDF+AES-256-GCM+AAD encrypted in Supabase)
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
}): Promise<{ data: T; meta: AiResponseMeta }> {
  const { env, teacherId, userRole, feature, system, userPrompt, image, maxTokens } = params;
  const effectiveRole: 'master' | 'teacher' = userRole === 'master' ? 'master' : 'teacher';
  const { claudeLimit, vertexLimit, teacherLimit } = resolveDailyLimits(env, effectiveRole);
  const fallbackFrom: string[] = [];
  const deadlineMs = Date.now() + 90_000;
  const supabaseReady = hasSupabaseConfig(env);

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
    try {
      res = await callAnthropicMessages({
        apiKey: claudeKey,
        model: claudeModel,
        system,
        userPrompt,
        image,
        maxTokens: maxTokens ?? 4096,
        deadlineMs,
      });
    } catch (err) {
      console.error('tier1_anthropic_failed', err);
      if (err instanceof BadAiRequestError) {
        await settleOperatorSlot(env, slotId, { status: 'error', errorCode: 'tier1:bad_request' });
        throw err;
      }
      if (err instanceof IncompleteAiResponseError) {
        await settleOperatorSlot(env, slotId, { status: 'error', errorCode: 'tier1:incomplete' });
        throw err;
      }
      const isExhausted = err instanceof ProviderExhaustedError;
      if (isExhausted) tripTierCooldown(1);
      const code = isExhausted ? 'tier1:exhausted' : 'tier1:error';
      fallbackFrom.push(code);
      await settleOperatorSlot(env, slotId, {
        status: isExhausted ? 'exhausted' : 'error',
        errorCode: code,
      });
      return null;
    }

    let parsed: T;
    try {
      parsed = extractAndParseJson<T>(res.text);
    } catch {
      await settleOperatorSlot(env, slotId, {
        status: 'error',
        modelName: res.model,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        errorCode: 'tier1:unparseable',
      });
      throw new IncompleteAiResponseError('anthropic', 'unparseable');
    }
    await settleOperatorSlot(env, slotId, {
      status: 'ok',
      modelName: res.model,
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
    });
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
    let res;
    try {
      res = await callVertexGemini({
        config: effectiveVertexCfg,
        system,
        userPrompt,
        image,
        maxOutputTokens: maxTokens ?? 8192,
        deadlineMs,
      });
    } catch (err) {
      console.error('tier2_vertex_failed', err);
      if (err instanceof BadAiRequestError) {
        await settleOperatorSlot(env, slotId, { status: 'error', errorCode: 'tier2:bad_request' });
        throw err;
      }
      if (err instanceof IncompleteAiResponseError) {
        await settleOperatorSlot(env, slotId, { status: 'error', errorCode: 'tier2:incomplete' });
        throw err;
      }
      const isExhausted = err instanceof ProviderExhaustedError;
      if (isExhausted) tripTierCooldown(2);
      const code = isExhausted ? 'tier2:exhausted' : 'tier2:error';
      fallbackFrom.push(code);
      await settleOperatorSlot(env, slotId, {
        status: isExhausted ? 'exhausted' : 'error',
        errorCode: code,
      });
      return null;
    }

    let parsed: T;
    try {
      parsed = extractAndParseJson<T>(res.text);
    } catch {
      await settleOperatorSlot(env, slotId, {
        status: 'error',
        modelName: res.model,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        errorCode: 'tier2:unparseable',
      });
      throw new IncompleteAiResponseError('vertex', 'unparseable');
    }
    await settleOperatorSlot(env, slotId, {
      status: 'ok',
      modelName: res.model,
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
    });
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

  for (const step of operatorPlan) {
    const out = step === 'anthropic' ? await tryTier1Claude() : await tryTier2Vertex();
    if (out) return out;
  }

  // ---------------- TIER 3: Teacher Personal API Key (BYOK) ----------------
  // Strict read so DB failure surfaces as 503 rather than misleading 402 PERSONAL_KEY_REQUIRED
  const personalKeys = await loadTeacherPersonalKeys(env, teacherId, { strict: true });
  const encSecret = env.KEY_ENCRYPTION_SECRET || '';
  let triedPersonalKey = false;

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

  for (const byokProvider of byokOrder) {
    if (encSecret.length < 16) break;
    if (byokProvider === 'anthropic') {
      const personalAnth = personalKeys.find((k) => k.provider === 'anthropic');
      if (!personalAnth) continue;
      triedPersonalKey = true;
      const model =
        personalAnth.model_override && isSafeModelName(personalAnth.model_override)
          ? personalAnth.model_override
          : claudeModel;
      try {
        const plainKey = await decryptPersonalKey(personalAnth.encrypted_key, personalAnth.key_iv, encSecret, {
          teacherId,
          provider: 'anthropic',
          keyVersion: personalAnth.key_version ?? 1,
        });
        const res = await callAnthropicMessages({
          apiKey: plainKey,
          model,
          system,
          userPrompt,
          image,
          maxTokens: maxTokens ?? 4096,
          deadlineMs,
        });
        let parsed: T;
        try {
          parsed = extractAndParseJson<T>(res.text);
        } catch {
          await recordTier3Usage(env, {
            teacherId,
            feature,
            provider: 'byok_anthropic',
            model: res.model,
            status: 'error',
            inputTokens: res.inputTokens,
            outputTokens: res.outputTokens,
            errorCode: 'tier3_anthropic:unparseable',
          });
          throw new IncompleteAiResponseError('byok_anthropic', 'unparseable');
        }
        await recordTier3Usage(env, {
          teacherId,
          feature,
          provider: 'byok_anthropic',
          model: res.model,
          status: 'ok',
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
        });
        return {
          data: parsed,
          meta: {
            tier: 3,
            provider: 'byok_anthropic',
            model: res.model,
            fallbackFrom: toClientSafeFallbackCodes(fallbackFrom),
          },
        };
      } catch (err) {
        if (err instanceof IncompleteAiResponseError) throw err;
        console.error('tier3_byok_anthropic_failed', err);
        await recordTier3Usage(env, {
          teacherId,
          feature,
          provider: 'byok_anthropic',
          model,
          status: 'error',
          errorCode: err instanceof BadAiRequestError ? 'tier3_anthropic:bad_request' : 'tier3_anthropic:error',
        });
        if (err instanceof BadAiRequestError) throw err;
        fallbackFrom.push('tier3_anthropic:error');
      }
    } else {
      const personalGem = personalKeys.find((k) => k.provider === 'gemini');
      if (!personalGem) continue;
      triedPersonalKey = true;
      const model =
        personalGem.model_override && isSafeModelName(personalGem.model_override)
          ? personalGem.model_override
          : 'gemini-2.5-pro';
      try {
        const plainKey = await decryptPersonalKey(personalGem.encrypted_key, personalGem.key_iv, encSecret, {
          teacherId,
          provider: 'gemini',
          keyVersion: personalGem.key_version ?? 1,
        });
        const res = await callPersonalGeminiApi({
          apiKey: plainKey,
          model,
          system,
          userPrompt,
          image,
          deadlineMs,
        });
        let parsed: T;
        try {
          parsed = extractAndParseJson<T>(res.text);
        } catch {
          await recordTier3Usage(env, {
            teacherId,
            feature,
            provider: 'byok_gemini',
            model: res.model,
            status: 'error',
            errorCode: 'tier3_gemini:unparseable',
          });
          throw new IncompleteAiResponseError('byok_gemini', 'unparseable');
        }
        await recordTier3Usage(env, {
          teacherId,
          feature,
          provider: 'byok_gemini',
          model: res.model,
          status: 'ok',
        });
        return {
          data: parsed,
          meta: {
            tier: 3,
            provider: 'byok_gemini',
            model: res.model,
            fallbackFrom: toClientSafeFallbackCodes(fallbackFrom),
          },
        };
      } catch (err) {
        if (err instanceof IncompleteAiResponseError) throw err;
        console.error('tier3_byok_gemini_failed', err);
        await recordTier3Usage(env, {
          teacherId,
          feature,
          provider: 'byok_gemini',
          model,
          status: 'error',
          errorCode: err instanceof BadAiRequestError ? 'tier3_gemini:bad_request' : 'tier3_gemini:error',
        });
        if (err instanceof BadAiRequestError) throw err;
        fallbackFrom.push('tier3_gemini:error');
      }
    }
  }

  const clientSafeFallbacks = toClientSafeFallbackCodes(fallbackFrom);
  console.warn('waterfall_exhausted', { teacherId, feature, internal: fallbackFrom });

  if (triedPersonalKey) {
    throw new PersonalKeyFailedError(
      '저장된 개인 API 키 호출에 실패했습니다. [설정 → 개인 API 키 등록]에서 키 상태와 한도를 확인해 주세요.',
      clientSafeFallbacks,
    );
  }

  throw new PersonalKeyRequiredError(
    '공용 Claude 및 Vertex AI(Gemini Neon) 크레딧이 모두 소진되었거나 연결되지 않았습니다. [설정 → 개인 API 키 등록]에서 개인 Claude 또는 Gemini 키를 연결하거나 [AI 없이 기본 모드]를 이용해 주세요.',
    clientSafeFallbacks,
  );
}
