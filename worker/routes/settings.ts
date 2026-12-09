import type { WorkerEnv } from '../env.ts';
import { intEnv } from '../env.ts';
import { encryptPersonalKey, hasSupabaseConfig, sbAdminFetch, verifyTeacherAuth } from '../auth.ts';
import { jsonResponse } from '../securityHeaders.ts';
import { callAnthropicMessages } from '../ai/anthropic.ts';
import { callPersonalGeminiApi } from '../ai/vertex.ts';

export async function handleSettingsRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
): Promise<Response> {
  const user = await verifyTeacherAuth(request, env);
  if (!user) {
    return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
  }
  if (!hasSupabaseConfig(env)) {
    return jsonResponse({ error: 'Supabase 서버 설정이 연결되지 않았습니다.' }, 503);
  }

  // PUT /api/settings/retention
  if (subpath === '/retention' && request.method === 'PUT') {
    const body = (await request.json().catch(() => null)) as { photoRetentionDays?: number } | null;
    const days = Math.max(7, Math.min(30, Number(body?.photoRetentionDays) || intEnv(env.DEFAULT_PHOTO_RETENTION_DAYS, 14, 7, 30)));
    const res = await sbAdminFetch(env, '/rest/v1/teacher_profiles', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify({
        id: user.id,
        email: user.email,
        photo_retention_days: days,
      }),
    });
    if (!res.ok) return jsonResponse({ error: '보관 기간 저장에 실패했습니다.' }, 500);
    return jsonResponse({ ok: true, photoRetentionDays: days });
  }

  // POST /api/settings/personal-key
  if (subpath === '/personal-key' && request.method === 'POST') {
    const body = (await request.json().catch(() => null)) as {
      provider?: string;
      apiKey?: string;
      modelOverride?: string;
      testBeforeSave?: boolean;
    } | null;
    const provider = body?.provider === 'gemini' ? 'gemini' : body?.provider === 'anthropic' ? 'anthropic' : null;
    const apiKey = String(body?.apiKey || '').trim();
    if (!provider || !apiKey) {
      return jsonResponse({ error: '제공자(anthropic/gemini)와 API 키를 입력해 주세요.' }, 400);
    }
    if (!env.KEY_ENCRYPTION_SECRET) {
      return jsonResponse({ error: '서버에 KEY_ENCRYPTION_SECRET이 설정되지 않아 개인 키를 안전하게 보관할 수 없습니다.' }, 503);
    }

    if (body?.testBeforeSave) {
      try {
        if (provider === 'anthropic') {
          await callAnthropicMessages({
            apiKey,
            model: body.modelOverride || env.ANTHROPIC_DEFAULT_MODEL || 'claude-sonnet-4-6',
            system: 'JSON {"ok":true}만 출력한다.',
            userPrompt: '연결 확인',
            maxTokens: 64,
            timeoutMs: 15_000,
          });
        } else {
          await callPersonalGeminiApi({
            apiKey,
            model: body.modelOverride || 'gemini-2.5-pro',
            system: 'JSON {"ok":true}만 출력한다.',
            userPrompt: '연결 확인',
          });
        }
      } catch (err) {
        return jsonResponse(
          { error: `키 연결 확인 실패: ${err instanceof Error ? err.message : '알 수 없는 오류'}` },
          400,
        );
      }
    }

    const enc = await encryptPersonalKey(apiKey, env.KEY_ENCRYPTION_SECRET);
    const res = await sbAdminFetch(env, '/rest/v1/teacher_api_keys', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        teacher_id: user.id,
        provider,
        encrypted_key: enc.encryptedKey,
        key_iv: enc.keyIv,
        key_mask: enc.keyMask,
        model_override: body?.modelOverride?.trim() || null,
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
