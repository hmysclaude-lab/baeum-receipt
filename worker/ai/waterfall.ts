import type { AiFeature, AiProviderStatus, AiResponseMeta } from '../../src/types/domain.ts';
import { intEnv, type WorkerEnv } from '../env.ts';
import { decryptPersonalKey, hasSupabaseConfig, sbAdminFetch } from '../auth.ts';
import { callAnthropicMessages, ProviderExhaustedError, type AiImageInput } from './anthropic.ts';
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

interface UsageCounts {
  claudeDaily: number;
  vertexDaily: number;
  teacherDaily: number;
}

interface StoredPersonalKey {
  provider: 'anthropic' | 'gemini';
  encrypted_key: string;
  key_iv: string;
  key_mask: string;
  model_override?: string | null;
}

function kstBudgetDay(): string {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  return kst.toISOString().slice(0, 10);
}

async function getUsageCounts(env: WorkerEnv, teacherId: string | null): Promise<UsageCounts> {
  if (!hasSupabaseConfig(env)) {
    return { claudeDaily: 0, vertexDaily: 0, teacherDaily: 0 };
  }
  const day = kstBudgetDay();
  const res = await sbAdminFetch(
    env,
    `/rest/v1/ai_usage_ledger?budget_day=eq.${day}&status=eq.ok&select=provider_tier,teacher_id`,
  );
  if (!res.ok) return { claudeDaily: 0, vertexDaily: 0, teacherDaily: 0 };
  const rows = (await res.json().catch(() => [])) as Array<{ provider_tier: number; teacher_id: string | null }>;
  let claudeDaily = 0;
  let vertexDaily = 0;
  let teacherDaily = 0;
  for (const r of rows) {
    if (r.provider_tier === 1) claudeDaily += 1;
    if (r.provider_tier === 2) vertexDaily += 1;
    if (teacherId && r.teacher_id === teacherId && (r.provider_tier === 1 || r.provider_tier === 2)) {
      teacherDaily += 1;
    }
  }
  return { claudeDaily, vertexDaily, teacherDaily };
}

async function recordUsage(
  env: WorkerEnv,
  entry: {
    teacherId: string | null;
    feature: AiFeature;
    tier: 1 | 2 | 3;
    provider: 'anthropic' | 'vertex' | 'byok_anthropic' | 'byok_gemini';
    model: string;
    status: 'ok' | 'exhausted' | 'error';
    inputTokens?: number;
    outputTokens?: number;
    errorCode?: string;
  },
): Promise<void> {
  if (!hasSupabaseConfig(env)) return;
  try {
    await sbAdminFetch(env, '/rest/v1/ai_usage_ledger', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        budget_day: kstBudgetDay(),
        teacher_id: entry.teacherId,
        feature: entry.feature,
        provider_tier: entry.tier,
        provider_name: entry.provider,
        model_name: entry.model,
        status: entry.status,
        input_tokens: entry.inputTokens ?? null,
        output_tokens: entry.outputTokens ?? null,
        error_code: entry.errorCode ?? null,
      }),
    });
  } catch {
    // Non-blocking audit log failure
  }
}

async function loadTeacherPersonalKeys(env: WorkerEnv, teacherId: string | null): Promise<StoredPersonalKey[]> {
  if (!teacherId || !hasSupabaseConfig(env)) return [];
  const res = await sbAdminFetch(
    env,
    `/rest/v1/teacher_api_keys?teacher_id=eq.${encodeURIComponent(teacherId)}&select=provider,encrypted_key,key_iv,key_mask,model_override`,
  );
  if (!res.ok) return [];
  return ((await res.json().catch(() => [])) as StoredPersonalKey[]) || [];
}

export async function getAiProviderStatus(
  env: WorkerEnv,
  teacherId: string | null,
): Promise<AiProviderStatus> {
  const claudeLimit = intEnv(env.OPERATOR_DAILY_CLAUDE_LIMIT, 200);
  const vertexLimit = intEnv(env.OPERATOR_DAILY_VERTEX_LIMIT, 400);
  const teacherLimit = intEnv(env.TEACHER_DAILY_FREE_LIMIT, 40);
  const defaultRetention = intEnv(env.DEFAULT_PHOTO_RETENTION_DAYS, 14, 7, 30);

  const counts = await getUsageCounts(env, teacherId);
  const keys = await loadTeacherPersonalKeys(env, teacherId);

  const claudeConfigured = Boolean(env.ANTHROPIC_API_KEY?.trim());
  const claudeModel = (env.ANTHROPIC_DEFAULT_MODEL || 'claude-sonnet-4-6').trim();

  let vertexConfig = null;
  try {
    vertexConfig = parseVertexEnvConfig(env);
  } catch {
    vertexConfig = null;
  }

  const vertexNotExpired = vertexConfig ? Date.now() < vertexConfig.creditCutoffMs : false;
  const teacherFreeLeft = counts.teacherDaily < teacherLimit;
  const tier1Avail = claudeConfigured && counts.claudeDaily < claudeLimit && teacherFreeLeft;
  const tier2Avail = Boolean(vertexConfig && vertexNotExpired && counts.vertexDaily < vertexLimit && teacherFreeLeft);

  const anthKey = keys.find((k) => k.provider === 'anthropic');
  const gemKey = keys.find((k) => k.provider === 'gemini');
  const tier3Avail = Boolean(anthKey || gemKey);

  const activeTier: 1 | 2 | 3 | 0 = tier1Avail ? 1 : tier2Avail ? 2 : tier3Avail ? 3 : 0;

  let photoRetentionDays = defaultRetention;
  if (teacherId && hasSupabaseConfig(env)) {
    const profRes = await sbAdminFetch(
      env,
      `/rest/v1/teacher_profiles?id=eq.${encodeURIComponent(teacherId)}&select=photo_retention_days`,
    );
    if (profRes.ok) {
      const rows = (await profRes.json().catch(() => [])) as Array<{ photo_retention_days?: number }>;
      if (rows[0]?.photo_retention_days) photoRetentionDays = rows[0].photo_retention_days;
    }
  }

  return {
    mode: hasSupabaseConfig(env) || claudeConfigured || Boolean(vertexConfig) ? 'live' : 'local-offline',
    tier1Claude: {
      configured: claudeConfigured,
      available: tier1Avail,
      model: claudeModel,
      dailyUsed: counts.claudeDaily,
      dailyLimit: claudeLimit,
    },
    tier2Vertex: {
      configured: Boolean(vertexConfig),
      available: tier2Avail,
      model: vertexConfig?.primaryModel || (env.VERTEX_PRIMARY_MODEL || 'gemini-4-neon'),
      thinkingLevel: vertexConfig?.thinkingLevel || (env.VERTEX_THINKING_LEVEL || 'XHIGH'),
      fallbackModel: vertexConfig?.fallbackModel || (env.VERTEX_FALLBACK_MODEL || 'gemini-4-hydrogen'),
      dailyUsed: counts.vertexDaily,
      dailyLimit: vertexLimit,
      creditCutoff: env.VERTEX_CREDITS_VALID_UNTIL || null,
    },
    tier3PersonalKey: {
      anthropicSaved: Boolean(anthKey),
      anthropicMask: anthKey?.key_mask || null,
      geminiSaved: Boolean(gemKey),
      geminiMask: gemKey?.key_mask || null,
    },
    teacherDailyUsed: counts.teacherDaily,
    teacherDailyLimit: teacherLimit,
    activeTier,
    photoRetentionDays,
  };
}

/**
 * 3-Tier AI Waterfall Executor:
 *   Tier 1: Operator Anthropic Claude API key (promotional/free credits)
 *   Tier 2: Operator hmysclaude Vertex AI SA -> Gemini 4 Neon (XHIGH) [-> Gemini 4 Hydrogen]
 *   Tier 3: Teacher personal API key (BYOK, encrypted in Supabase, server-side proxied)
 */
export async function runWaterfallJson<T = Record<string, unknown>>(params: {
  env: WorkerEnv;
  teacherId: string | null;
  feature: AiFeature;
  system: string;
  userPrompt: string;
  image?: AiImageInput | null;
  maxTokens?: number;
}): Promise<{ data: T; meta: AiResponseMeta }> {
  const { env, teacherId, feature, system, userPrompt, image, maxTokens } = params;
  const claudeLimit = intEnv(env.OPERATOR_DAILY_CLAUDE_LIMIT, 200);
  const vertexLimit = intEnv(env.OPERATOR_DAILY_VERTEX_LIMIT, 400);
  const teacherLimit = intEnv(env.TEACHER_DAILY_FREE_LIMIT, 40);
  const counts = await getUsageCounts(env, teacherId);
  const fallbackFrom: string[] = [];

  const teacherHasFreeQuota = counts.teacherDaily < teacherLimit;

  // ---------------- TIER 1: Operator Anthropic Claude ----------------
  const claudeKey = env.ANTHROPIC_API_KEY?.trim();
  const claudeModel = (env.ANTHROPIC_DEFAULT_MODEL || 'claude-sonnet-4-6').trim();
  if (claudeKey && teacherHasFreeQuota && counts.claudeDaily < claudeLimit) {
    try {
      const res = await callAnthropicMessages({
        apiKey: claudeKey,
        model: claudeModel,
        system,
        userPrompt,
        image,
        maxTokens: maxTokens ?? 4096,
      });
      const parsed = extractAndParseJson<T>(res.text);
      await recordUsage(env, {
        teacherId,
        feature,
        tier: 1,
        provider: 'anthropic',
        model: res.model,
        status: 'ok',
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
      });
      return {
        data: parsed,
        meta: { tier: 1, provider: 'anthropic', model: res.model },
      };
    } catch (err) {
      const isExhausted = err instanceof ProviderExhaustedError;
      fallbackFrom.push(`Tier1(Claude): ${err instanceof Error ? err.message : '실패'}`);
      await recordUsage(env, {
        teacherId,
        feature,
        tier: 1,
        provider: 'anthropic',
        model: claudeModel,
        status: isExhausted ? 'exhausted' : 'error',
        errorCode: err instanceof Error ? err.message.slice(0, 120) : 'tier1_failed',
      });
    }
  } else {
    fallbackFrom.push(
      !claudeKey
        ? 'Tier1(Claude): 서버 키 미설정'
        : !teacherHasFreeQuota
          ? 'Tier1(Claude): 교사 일일 공용 한도 도달'
          : 'Tier1(Claude): 일일 운영 한도 도달',
    );
  }

  // ---------------- TIER 2: hmysclaude Vertex AI (Gemini Neon XHigh) ----------------
  let vertexCfg = null;
  try {
    vertexCfg = parseVertexEnvConfig(env);
  } catch (err) {
    fallbackFrom.push(`Tier2(Vertex): ${err instanceof Error ? err.message : '설정 오류'}`);
  }

  if (vertexCfg && teacherHasFreeQuota && counts.vertexDaily < vertexLimit) {
    try {
      const res = await callVertexGemini({
        config: vertexCfg,
        system,
        userPrompt,
        image,
        maxOutputTokens: maxTokens ?? 8192,
      });
      const parsed = extractAndParseJson<T>(res.text);
      await recordUsage(env, {
        teacherId,
        feature,
        tier: 2,
        provider: 'vertex',
        model: res.model,
        status: 'ok',
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
      });
      return {
        data: parsed,
        meta: { tier: 2, provider: 'vertex', model: res.model, fallbackFrom },
      };
    } catch (err) {
      const isExhausted = err instanceof ProviderExhaustedError;
      fallbackFrom.push(`Tier2(Vertex Gemini Neon): ${err instanceof Error ? err.message : '실패'}`);
      await recordUsage(env, {
        teacherId,
        feature,
        tier: 2,
        provider: 'vertex',
        model: vertexCfg.primaryModel,
        status: isExhausted ? 'exhausted' : 'error',
        errorCode: err instanceof Error ? err.message.slice(0, 120) : 'tier2_failed',
      });
    }
  } else if (!vertexCfg) {
    fallbackFrom.push('Tier2(Vertex Gemini Neon): SA 미설정');
  } else {
    fallbackFrom.push('Tier2(Vertex Gemini Neon): 공용 한도 도달');
  }

  // ---------------- TIER 3: Teacher Personal API Key (BYOK) ----------------
  const personalKeys = await loadTeacherPersonalKeys(env, teacherId);
  const encSecret = env.KEY_ENCRYPTION_SECRET || '';

  const personalAnth = personalKeys.find((k) => k.provider === 'anthropic');
  if (personalAnth && encSecret) {
    try {
      const plainKey = await decryptPersonalKey(personalAnth.encrypted_key, personalAnth.key_iv, encSecret);
      const model = personalAnth.model_override || claudeModel;
      const res = await callAnthropicMessages({
        apiKey: plainKey,
        model,
        system,
        userPrompt,
        image,
        maxTokens: maxTokens ?? 4096,
      });
      const parsed = extractAndParseJson<T>(res.text);
      await recordUsage(env, {
        teacherId,
        feature,
        tier: 3,
        provider: 'byok_anthropic',
        model: res.model,
        status: 'ok',
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
      });
      return {
        data: parsed,
        meta: { tier: 3, provider: 'byok_anthropic', model: res.model, fallbackFrom },
      };
    } catch (err) {
      fallbackFrom.push(`Tier3(개인 Claude): ${err instanceof Error ? err.message : '실패'}`);
    }
  }

  const personalGem = personalKeys.find((k) => k.provider === 'gemini');
  if (personalGem && encSecret) {
    try {
      const plainKey = await decryptPersonalKey(personalGem.encrypted_key, personalGem.key_iv, encSecret);
      const res = await callPersonalGeminiApi({
        apiKey: plainKey,
        model: personalGem.model_override || 'gemini-2.5-pro',
        system,
        userPrompt,
        image,
      });
      const parsed = extractAndParseJson<T>(res.text);
      await recordUsage(env, {
        teacherId,
        feature,
        tier: 3,
        provider: 'byok_gemini',
        model: res.model,
        status: 'ok',
      });
      return {
        data: parsed,
        meta: { tier: 3, provider: 'byok_gemini', model: res.model, fallbackFrom },
      };
    } catch (err) {
      fallbackFrom.push(`Tier3(개인 Gemini): ${err instanceof Error ? err.message : '실패'}`);
    }
  }

  throw new PersonalKeyRequiredError(
    '공용 Claude 및 Vertex AI(Gemini Neon) 크레딧이 모두 소진되었거나 연결되지 않았습니다. [설정 → 개인 API 키 등록]에서 개인 Claude 또는 Gemini 키를 연결하거나 [AI 없이 기본 모드]를 이용해 주세요.',
    fallbackFrom,
  );
}
