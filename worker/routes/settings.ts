import type { WorkerEnv } from '../env.ts';
import { intEnv } from '../env.ts';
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

const MODEL_NAME_RE = /^[\w.\-]{1,80}$/;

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

  // PUT /api/settings/retention — Updates retention policy AND shortens existing live photos' expires_at
  if (subpath === '/retention' && request.method === 'PUT') {
    const body = (await request.json().catch(() => null)) as { photoRetentionDays?: unknown } | null;
    const rawDays = Number(body?.photoRetentionDays);
    const days = Number.isFinite(rawDays)
      ? Math.max(7, Math.min(30, Math.round(rawDays)))
      : intEnv(env.DEFAULT_PHOTO_RETENTION_DAYS, 14, 7, 30);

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
      if (typeof body.modelOverride !== 'string' || !MODEL_NAME_RE.test(body.modelOverride.trim())) {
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
      try {
        if (provider === 'anthropic') {
          await callAnthropicMessages({
            apiKey,
            model: modelOverride || env.ANTHROPIC_DEFAULT_MODEL || 'claude-sonnet-4-6',
            system: 'JSON {"ok":true}만 출력한다.',
            userPrompt: '연결 확인',
            maxTokens: 64,
            timeoutMs: 15_000,
            deadlineMs,
          });
        } else {
          await callPersonalGeminiApi({
            apiKey,
            model: modelOverride || 'gemini-2.5-pro',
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
    const res = await sbAdminFetch(env, '/rest/v1/teacher_api_keys', {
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
    return jsonResponse({ ok: true, deleted: provider });
  }

  return jsonResponse({ error: '알 수 없는 설정 경로입니다.' }, 404);
}
