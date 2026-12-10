import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetTierCooldownsForTest, runWaterfallJson } from '../worker/ai/waterfall.ts';
import { encryptPersonalKey } from '../worker/auth.ts';
import { handleSettingsRoute } from '../worker/routes/settings.ts';
import type { WorkerEnv } from '../worker/env.ts';

/** "개인 키로 연결" (personal key first, shared pool as automatic fallback) — decided 2026-12-10. */

afterEach(() => {
  vi.restoreAllMocks();
  resetTierCooldownsForTest();
});

const SECRET = 'unit-test-key-encryption-secret-01';
const TEACHER = '0a0a0a0a-0b0b-4c0c-8d0d-0e0e0e0e0e0e';
const OPERATOR_KEY = 'sk-ant-operator-key';
const PERSONAL_KEY = 'sk-ant-personal-key-123';

const env = {
  ASSETS: {} as Fetcher,
  SUPABASE_URL: 'https://test.supabase.co',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  ANTHROPIC_API_KEY: OPERATOR_KEY,
  KEY_ENCRYPTION_SECRET: SECRET,
} as WorkerEnv;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function storedAnthropicKey() {
  const enc = await encryptPersonalKey(PERSONAL_KEY, SECRET, { teacherId: TEACHER, provider: 'anthropic', keyVersion: 1 });
  return {
    provider: 'anthropic',
    encrypted_key: enc.encryptedKey,
    key_iv: enc.keyIv,
    key_mask: enc.keyMask,
    key_version: 1,
    model_override: 'claude-sonnet-5-5',
  };
}

function mockBackend(opts: { personalFirst: boolean; personalStatus: number; keys: unknown[] }) {
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes('/rest/v1/teacher_profiles')) {
      return json([{ preferred_provider: 'auto', allow_fallback: true, personal_key_first: opts.personalFirst }]);
    }
    if (url.includes('/rest/v1/teacher_api_keys')) return json(opts.keys);
    if (url.includes('/rest/v1/rpc/reserve_ai_slot')) return json('12121212-3434-4565-8787-909090909090');
    if (url.includes('api.anthropic.com')) {
      const key = new Headers(init?.headers).get('x-api-key');
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      calls.push(`${key === PERSONAL_KEY ? 'personal' : key === OPERATOR_KEY ? 'operator' : 'unknown'}:${body.model}`);
      if (key === PERSONAL_KEY && opts.personalStatus !== 200) {
        return json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, opts.personalStatus);
      }
      return json({
        model: body.model,
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: `{"from":"${key === PERSONAL_KEY ? 'personal' : 'operator'}"}` }],
        usage: { input_tokens: 5, output_tokens: 5 },
      });
    }
    return new Response(null, { status: 204 });
  });
  return calls;
}

describe('personal key first ("개인 키로 연결")', () => {
  it('calls the teacher own key before the shared pool, with the chosen model', async () => {
    const calls = mockBackend({ personalFirst: true, personalStatus: 200, keys: [await storedAnthropicKey()] });
    const { data, meta } = await runWaterfallJson<{ from: string }>({
      env,
      teacherId: TEACHER,
      feature: 'scan',
      system: 's',
      userPrompt: 'u',
    });
    expect(data.from).toBe('personal');
    expect(meta).toMatchObject({ tier: 3, provider: 'byok_anthropic', model: 'claude-sonnet-5-5' });
    expect(meta.personalKeyFailed).toBeUndefined();
    expect(calls).toEqual(['personal:claude-sonnet-5-5']);
  });

  it('falls back to the shared pool when the personal key fails, and flags it for the on-screen notice', async () => {
    const calls = mockBackend({ personalFirst: true, personalStatus: 401, keys: [await storedAnthropicKey()] });
    const { data, meta } = await runWaterfallJson<{ from: string }>({
      env,
      teacherId: TEACHER,
      feature: 'scan',
      system: 's',
      userPrompt: 'u',
    });
    expect(data.from).toBe('operator');
    expect(meta).toMatchObject({ tier: 1, personalKeyFailed: true });
    expect(calls[0]).toBe('personal:claude-sonnet-5-5');
    expect(calls[1]).toMatch(/^operator:/);
  });

  it('keeps the old order (shared first, personal key only as last resort) when the switch is off', async () => {
    const calls = mockBackend({ personalFirst: false, personalStatus: 200, keys: [await storedAnthropicKey()] });
    const { data, meta } = await runWaterfallJson<{ from: string }>({
      env,
      teacherId: TEACHER,
      feature: 'scan',
      system: 's',
      userPrompt: 'u',
    });
    expect(data.from).toBe('operator');
    expect(meta.tier).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('with the switch on but no saved key, behaves exactly like the shared pool', async () => {
    const calls = mockBackend({ personalFirst: true, personalStatus: 200, keys: [] });
    const { meta } = await runWaterfallJson({ env, teacherId: TEACHER, feature: 'scan', system: 's', userPrompt: 'u' });
    expect(meta.tier).toBe(1);
    expect(meta.personalKeyFailed).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

describe('settings: personal key switch', () => {
  const user = {
    id: TEACHER,
    email: 'teacher@school.kr',
    email_confirmed_at: '2026-12-09T00:00:00Z',
    app_metadata: { role: 'teacher' },
  };

  it('refuses to turn the switch on before any personal key is saved', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/auth/v1/user')) return json(user);
      if (url.includes('/rest/v1/teacher_api_keys')) return json([]);
      return json([]);
    });
    const res = await handleSettingsRoute(
      new Request('https://example.com/api/settings/preferences', {
        method: 'PUT',
        headers: { Authorization: 'Bearer teacher-jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({ personalKeyFirst: true }),
      }),
      { ...env, ALLOWED_TEACHER_EMAILS: 'teacher@school.kr' },
      '/preferences',
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('먼저 개인 API 키');
  });

  it('turns the switch off when the last personal key is deleted', async () => {
    const patches: Array<{ url: string; body: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v1/user')) return json(user);
      if (url.includes('/rest/v1/teacher_api_keys') && init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (url.includes('/rest/v1/teacher_api_keys')) return json([]);
      if (url.includes('/rest/v1/teacher_profiles') && init?.method === 'PATCH') {
        patches.push({ url, body: String(init.body) });
        return new Response(null, { status: 204 });
      }
      return json([]);
    });
    const res = await handleSettingsRoute(
      new Request('https://example.com/api/settings/personal-key/anthropic', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer teacher-jwt' },
      }),
      { ...env, ALLOWED_TEACHER_EMAILS: 'teacher@school.kr' },
      '/personal-key/anthropic',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, deleted: 'anthropic', personalKeyFirst: false });
    expect(patches[0]?.body).toContain('"personal_key_first":false');
  });
});

describe('AI status for the settings screen', () => {
  it('returns each personal key model and the saved reveal default / personal-first intent', async () => {
    const { getAiProviderStatus } = await import('../worker/ai/waterfall.ts');
    const key = await storedAnthropicKey();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) {
        return json([{ preferred_provider: 'auto', allow_fallback: true, personal_key_first: true, reveal_answers_default: true }]);
      }
      if (url.includes('/rest/v1/teacher_api_keys')) return json([key]);
      if (url.includes('/rest/v1/rpc/get_ai_quota_summary')) return json([{ teacher_daily: 0, tier1_has_headroom: true, tier2_has_headroom: true }]);
      return json([]);
    });
    const st = await getAiProviderStatus(env, TEACHER, 'teacher');
    expect(st.tier3PersonalKey).toMatchObject({ anthropicSaved: true, anthropicModel: 'claude-sonnet-5-5', geminiModel: null, preferredFirst: true });
    expect(st.preferences).toMatchObject({ revealAnswersDefault: true, personalKeyFirst: true });
    expect(st.activeTier).toBe(3);
  });
});

describe('personal key save-time test uses the run-time model', () => {
  it('tests a Claude key without its own model on the account Claude model (Sonnet), not the operator default', async () => {
    const models: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v1/user')) {
        return json({ id: TEACHER, email: 'teacher@school.kr', email_confirmed_at: '2026-12-09T00:00:00Z', app_metadata: { role: 'teacher' } });
      }
      if (url.includes('/rest/v1/teacher_profiles')) {
        return json([{ preferred_provider: 'anthropic', preferred_claude_model: 'claude-sonnet-5-5', allow_fallback: true }]);
      }
      if (url.includes('api.anthropic.com')) {
        const model = (JSON.parse(String(init?.body || '{}')) as { model: string }).model;
        models.push(model);
        if (model !== 'claude-sonnet-5-5') return json({ type: 'error', error: { type: 'invalid_request_error', message: 'model not allowed' } }, 400);
        return json({ model, stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ok":true}' }], usage: { input_tokens: 1, output_tokens: 1 } });
      }
      if (url.includes('/rest/v1/teacher_api_keys')) return new Response(null, { status: 201 });
      return json([]);
    });
    const res = await handleSettingsRoute(
      new Request('https://example.com/api/settings/personal-key', {
        method: 'POST',
        headers: { Authorization: 'Bearer teacher-jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'anthropic', apiKey: PERSONAL_KEY, testBeforeSave: true }),
      }),
      { ...env, ALLOWED_TEACHER_EMAILS: 'teacher@school.kr' },
      '/personal-key',
    );
    expect(models).toEqual(['claude-sonnet-5-5']);
    expect(res.status).toBe(200);
  });
});
