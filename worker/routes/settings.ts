import type { WorkerEnv } from '../env.ts';
import {
  AuthServiceUnavailableError,
  checkRateLimit,
  encryptPersonalKey,
  hasSupabaseConfig,
  sbAdminFetch,
  verifyTeacherAuth,
} from '../auth.ts';
import { jsonResponse } from '../securityHeaders.ts';
import { callAnthropicMessages } from '../ai/anthropic.ts';
import { callPersonalGeminiApi } from '../ai/vertex.ts';
import { resolvePersonalKeyModel } from '../ai/waterfall.ts';
import {
  CLAUDE_PRESET_IDS,
  DEFAULT_TEACHING_LINK_LABEL,
  DEFAULT_TEACHING_LINK_URL,
  GEMINI_PRESET_IDS,
  isSafeModelName,
  sanitizeTeachingLinkLabel,
  sanitizeTeachingLinkUrl,
} from '../../src/lib/modelCatalog.ts';
import type { PreferredAiProvider, TeacherPreferences } from '../../src/types/domain.ts';
import { handleAtiSettingsRoute } from './ati.ts';

export async function handleSettingsRoute(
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
  if (!user) {
    return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
  }
  if (!hasSupabaseConfig(env)) {
    return jsonResponse({ error: 'Supabase 서버 설정이 연결되지 않았습니다.' }, 503);
  }

  // GET|PUT /api/settings/ati, POST /api/settings/ati/check — ATIMATH 탐구 link (worker/routes/ati.ts)
  if (subpath === '/ati' || subpath === '/ati/check') {
    if (request.method !== 'GET' && !checkRateLimit(`ati:set:${user.id}`, 20, 60_000)) {
      return jsonResponse({ error: 'ATIMATH 연동 설정 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
    }
    return handleAtiSettingsRoute(request, env, user, subpath.slice('/ati'.length));
  }

  // PUT /api/settings/retention — Updates retention policy AND shortens existing live photos' expires_at
  if (subpath === '/retention' && request.method === 'PUT') {
    if (!checkRateLimit(`ret:${user.id}`, 10, 60_000)) {
      return jsonResponse({ error: '보관 기간 변경 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
    }
    const body = (await request.json().catch(() => null)) as { photoRetentionDays?: unknown } | null;
    const rawDays = body?.photoRetentionDays;
    if (typeof rawDays !== 'number' || !Number.isInteger(rawDays) || rawDays < 7 || rawDays > 30) {
      return jsonResponse({ error: '사진 보관 기간은 7~30 사이의 정수(일)로 입력해 주세요.' }, 400);
    }
    const days = rawDays;

    const res = await sbAdminFetch(env, '/rest/v1/rpc/update_teacher_photo_retention', {
      method: 'POST',
      body: JSON.stringify({
        p_teacher: user.id,
        p_email: user.email,
        p_days: days,
      }),
    });
    if (!res.ok) return jsonResponse({ error: '보관 기간 저장에 실패했습니다.' }, 500);
    return jsonResponse({ ok: true, photoRetentionDays: days });
  }

  // GET /api/settings/preferences — Reads per-account AI provider/model & T-stage custom link
  if (subpath === '/preferences' && request.method === 'GET') {
    const res = await sbAdminFetch(
      env,
      `/rest/v1/teacher_profiles?id=eq.${encodeURIComponent(user.id)}&select=preferred_provider,preferred_claude_model,preferred_gemini_model,allow_fallback,teaching_link_url,teaching_link_label,reveal_answers_default,personal_key_first`,
    );
    if (!res.ok) {
      return jsonResponse({ error: '계정 환경설정을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
    }
    const rows = (await res.json().catch(() => [])) as Array<{
      preferred_provider?: string | null;
      preferred_claude_model?: string | null;
      preferred_gemini_model?: string | null;
      allow_fallback?: boolean | null;
      teaching_link_url?: string | null;
      teaching_link_label?: string | null;
      reveal_answers_default?: boolean | null;
      personal_key_first?: boolean | null;
    }>;
    const r = rows[0];
    const preferredProvider: PreferredAiProvider =
      r?.preferred_provider === 'anthropic' || r?.preferred_provider === 'gemini' ? r.preferred_provider : 'auto';
    const preferences: TeacherPreferences = {
      preferredProvider,
      preferredClaudeModel: r?.preferred_claude_model || null,
      preferredGeminiModel: r?.preferred_gemini_model || null,
      allowFallback: r?.allow_fallback !== false,
      teachingLinkUrl: sanitizeTeachingLinkUrl(r?.teaching_link_url) || DEFAULT_TEACHING_LINK_URL,
      teachingLinkLabel: sanitizeTeachingLinkLabel(r?.teaching_link_label || DEFAULT_TEACHING_LINK_LABEL),
      revealAnswersDefault: r?.reveal_answers_default === true,
      personalKeyFirst: r?.personal_key_first === true,
    };
    return jsonResponse({ ok: true, preferences, userRole: user.role });
  }

  // PUT /api/settings/preferences — Saves per-account AI provider/model & T-stage custom link
  if (subpath === '/preferences' && request.method === 'PUT') {
    if (!checkRateLimit(`pref:${user.id}`, 20, 60_000)) {
      return jsonResponse({ error: '설정 변경 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
    }
    const body = (await request.json().catch(() => null)) as Partial<TeacherPreferences> | null;
    if (!body || typeof body !== 'object') {
      return jsonResponse({ error: '잘못된 설정 요청입니다.' }, 400);
    }

    const patch: Record<string, unknown> = {
      id: user.id,
      email: user.email,
      updated_at: new Date().toISOString(),
    };

    if (body.preferredProvider !== undefined) {
      if (body.preferredProvider !== 'auto' && body.preferredProvider !== 'anthropic' && body.preferredProvider !== 'gemini') {
        return jsonResponse({ error: 'AI 제공자는 auto, anthropic, gemini 중 하나여야 합니다.' }, 400);
      }
      patch.preferred_provider = body.preferredProvider;
    }

    if (body.preferredClaudeModel !== undefined) {
      const raw = body.preferredClaudeModel === null ? '' : String(body.preferredClaudeModel).trim();
      if (!raw) {
        patch.preferred_claude_model = null;
      } else if (!isSafeModelName(raw)) {
        return jsonResponse({ error: 'Claude 모델명 형식이 올바르지 않습니다.' }, 400);
      } else if (user.role !== 'master' && !CLAUDE_PRESET_IDS.has(raw)) {
        return jsonResponse({ error: '직접 모델명 입력은 마스터 계정에서만 허용됩니다.' }, 403);
      } else {
        patch.preferred_claude_model = raw;
      }
    }

    if (body.preferredGeminiModel !== undefined) {
      const raw = body.preferredGeminiModel === null ? '' : String(body.preferredGeminiModel).trim();
      if (!raw) {
        patch.preferred_gemini_model = null;
      } else if (!isSafeModelName(raw)) {
        return jsonResponse({ error: 'Gemini 모델명 형식이 올바르지 않습니다.' }, 400);
      } else if (user.role !== 'master' && !GEMINI_PRESET_IDS.has(raw)) {
        return jsonResponse({ error: '직접 모델명 입력은 마스터 계정에서만 허용됩니다.' }, 403);
      } else {
        patch.preferred_gemini_model = raw;
      }
    }

    if (body.allowFallback !== undefined) {
      if (typeof body.allowFallback !== 'boolean') {
        return jsonResponse({ error: 'allowFallback 값은 true 또는 false여야 합니다.' }, 400);
      }
      patch.allow_fallback = body.allowFallback;
    }

    if (body.teachingLinkUrl !== undefined) {
      if (body.teachingLinkUrl === null || body.teachingLinkUrl === '') {
        patch.teaching_link_url = DEFAULT_TEACHING_LINK_URL;
      } else {
        const cleanUrl = sanitizeTeachingLinkUrl(body.teachingLinkUrl);
        if (!cleanUrl) {
          return jsonResponse(
            { error: 'T 단계 링크는 https://로 시작하는 올바른 주소여야 하며 계정 정보(@)를 포함할 수 없습니다.' },
            400,
          );
        }
        patch.teaching_link_url = cleanUrl;
      }
    }

    if (body.teachingLinkLabel !== undefined) {
      if (body.teachingLinkLabel !== null && typeof body.teachingLinkLabel !== 'string') {
        return jsonResponse({ error: 'T 단계 링크 이름은 문자열이어야 합니다.' }, 400);
      }
      patch.teaching_link_label = sanitizeTeachingLinkLabel(body.teachingLinkLabel ?? DEFAULT_TEACHING_LINK_LABEL);
    }

    if (body.revealAnswersDefault !== undefined) {
      if (typeof body.revealAnswersDefault !== 'boolean') {
        return jsonResponse({ error: 'revealAnswersDefault 값은 true 또는 false여야 합니다.' }, 400);
      }
      patch.reveal_answers_default = body.revealAnswersDefault;
    }

    if (body.personalKeyFirst !== undefined) {
      if (typeof body.personalKeyFirst !== 'boolean') {
        return jsonResponse({ error: 'personalKeyFirst 값은 true 또는 false여야 합니다.' }, 400);
      }
      if (body.personalKeyFirst) {
        const keysRes = await sbAdminFetch(
          env,
          `/rest/v1/teacher_api_keys?teacher_id=eq.${encodeURIComponent(user.id)}&select=provider&limit=1`,
        );
        if (!keysRes.ok) return jsonResponse({ error: '개인 API 키 정보를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
        const keys = (await keysRes.json().catch(() => [])) as unknown[];
        if (!keys.length) return jsonResponse({ error: '먼저 개인 API 키를 등록해 주세요.' }, 400);
      }
      patch.personal_key_first = body.personalKeyFirst;
    }

    const res = await sbAdminFetch(env, '/rest/v1/teacher_profiles?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      return jsonResponse({ error: '계정 환경설정 저장에 실패했습니다.' }, 500);
    }
    const savedRows = (await res.json().catch(() => [])) as Array<{
      preferred_provider?: string | null;
      preferred_claude_model?: string | null;
      preferred_gemini_model?: string | null;
      allow_fallback?: boolean | null;
      teaching_link_url?: string | null;
      teaching_link_label?: string | null;
      reveal_answers_default?: boolean | null;
      personal_key_first?: boolean | null;
    }>;
    const r = savedRows[0];
    const preferences: TeacherPreferences = {
      preferredProvider:
        r?.preferred_provider === 'anthropic' || r?.preferred_provider === 'gemini' ? r.preferred_provider : 'auto',
      preferredClaudeModel: r?.preferred_claude_model || null,
      preferredGeminiModel: r?.preferred_gemini_model || null,
      allowFallback: r?.allow_fallback !== false,
      teachingLinkUrl: sanitizeTeachingLinkUrl(r?.teaching_link_url) || DEFAULT_TEACHING_LINK_URL,
      teachingLinkLabel: sanitizeTeachingLinkLabel(r?.teaching_link_label || DEFAULT_TEACHING_LINK_LABEL),
      revealAnswersDefault: r?.reveal_answers_default === true,
      personalKeyFirst: r?.personal_key_first === true,
    };
    return jsonResponse({ ok: true, preferences });
  }

  // POST /api/settings/personal-key
  if (subpath === '/personal-key' && request.method === 'POST') {
    if (!checkRateLimit(`keysave:${user.id}`, 6, 60_000)) {
      return jsonResponse({ error: '키 확인 요청이 너무 많습니다. 1분 후 다시 시도해 주세요.' }, 429);
    }
    const body = (await request.json().catch(() => null)) as {
      provider?: unknown;
      apiKey?: unknown;
      modelOverride?: unknown;
      testBeforeSave?: unknown;
    } | null;
    const provider = body?.provider === 'gemini' ? 'gemini' : body?.provider === 'anthropic' ? 'anthropic' : null;
    if (!provider || typeof body?.apiKey !== 'string') {
      return jsonResponse({ error: '제공자(anthropic/gemini)와 API 키를 입력해 주세요.' }, 400);
    }
    const apiKey = body.apiKey.trim();
    if (apiKey.length < 10 || apiKey.length > 300) {
      return jsonResponse({ error: 'API 키 형식이 올바르지 않습니다.' }, 400);
    }

    let modelOverride: string | null = null;
    if (body.modelOverride !== undefined && body.modelOverride !== null && body.modelOverride !== '') {
      if (typeof body.modelOverride !== 'string' || !isSafeModelName(body.modelOverride.trim())) {
        return jsonResponse({ error: '모델명 형식이 올바르지 않습니다.' }, 400);
      }
      modelOverride = body.modelOverride.trim();
    }

    if (!env.KEY_ENCRYPTION_SECRET || env.KEY_ENCRYPTION_SECRET.length < 16) {
      return jsonResponse(
        { error: '서버에 암호화 키가 올바르게 설정되지 않아 개인 키를 보관할 수 없습니다.' },
        503,
      );
    }

    if (body.testBeforeSave === true) {
      const deadlineMs = Date.now() + 15_000;
      // Test with exactly the model the AI calls will use (account Claude choice when the key has no model).
      const testModel = await resolvePersonalKeyModel(env, user.id, user.role ?? undefined, provider, modelOverride);
      try {
        if (provider === 'anthropic') {
          await callAnthropicMessages({
            apiKey,
            model: testModel,
            system: 'JSON {"ok":true}만 출력한다.',
            userPrompt: '연결 확인',
            maxTokens: 64,
            timeoutMs: 15_000,
            deadlineMs,
          });
        } else {
          await callPersonalGeminiApi({
            apiKey,
            model: testModel,
            system: 'JSON {"ok":true}만 출력한다.',
            userPrompt: '연결 확인',
            timeoutMs: 15_000,
            deadlineMs,
          });
        }
      } catch (err) {
        console.error('personal_key_test_failed', provider, err);
        return jsonResponse(
          { error: '키 연결 확인에 실패했습니다. API 키와 모델명, 계정의 크레딧 상태를 확인해 주세요.' },
          400,
        );
      }
    }

    const enc = await encryptPersonalKey(apiKey, env.KEY_ENCRYPTION_SECRET, {
      teacherId: user.id,
      provider,
      keyVersion: 1,
    });
    const res = await sbAdminFetch(env, '/rest/v1/teacher_api_keys?on_conflict=teacher_id,provider', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        teacher_id: user.id,
        provider,
        encrypted_key: enc.encryptedKey,
        key_iv: enc.keyIv,
        key_mask: enc.keyMask,
        key_version: enc.keyVersion,
        model_override: modelOverride,
      }),
    });
    if (!res.ok) return jsonResponse({ error: '개인 API 키 암호화 저장에 실패했습니다.' }, 500);
    return jsonResponse({ ok: true, provider, keyMask: enc.keyMask });
  }

  // DELETE /api/settings/personal-key/:provider
  if (subpath.startsWith('/personal-key/') && request.method === 'DELETE') {
    const provider = subpath.slice('/personal-key/'.length);
    if (provider !== 'anthropic' && provider !== 'gemini') {
      return jsonResponse({ error: '잘못된 제공자입니다.' }, 400);
    }
    const res = await sbAdminFetch(
      env,
      `/rest/v1/teacher_api_keys?teacher_id=eq.${encodeURIComponent(user.id)}&provider=eq.${provider}`,
      { method: 'DELETE' },
    );
    if (!res.ok) return jsonResponse({ error: '키 삭제에 실패했습니다.' }, 500);
    // Last key gone: "개인 키로 연결" can no longer work, so turn it off.
    let personalKeyFirst: boolean | undefined;
    const left = await sbAdminFetch(env, `/rest/v1/teacher_api_keys?teacher_id=eq.${encodeURIComponent(user.id)}&select=provider&limit=1`);
    if (left.ok && !((await left.json().catch(() => [1])) as unknown[]).length) {
      const off = await sbAdminFetch(env, `/rest/v1/teacher_profiles?id=eq.${encodeURIComponent(user.id)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ personal_key_first: false }),
      });
      if (off.ok) personalKeyFirst = false;
    }
    return jsonResponse({ ok: true, deleted: provider, ...(personalKeyFirst === false ? { personalKeyFirst } : {}) });
  }

  return jsonResponse({ error: '알 수 없는 설정 경로입니다.' }, 404);
}
