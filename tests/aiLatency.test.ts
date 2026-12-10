import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURE_PROFILES,
  clientAiTimeoutMs,
  modelAcceptsEffort,
  resolveVertexThinkingLevel,
} from '../src/lib/aiFeatureProfiles.ts';
import { AiTimeoutError, callAnthropicMessages, IncompleteAiResponseError } from '../worker/ai/anthropic.ts';
import { AiUpstreamUnavailableError, resetTierCooldownsForTest, runWaterfallJson } from '../worker/ai/waterfall.ts';
import type { WorkerEnv } from '../worker/env.ts';

/**
 * Regression tests for the S-stage "AI takes too long / never returns" incident (2026-12-10):
 * Gemini XHIGH starved the shared 90 s deadline, Opus 5.5 ran at default effort, and timeouts were indistinguishable.
 */

afterEach(() => {
  vi.restoreAllMocks();
  resetTierCooldownsForTest();
});

async function makeTestVertexServiceAccount(): Promise<string> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  let bin = '';
  for (let i = 0; i < pkcs8.length; i += 1) bin += String.fromCharCode(pkcs8[i]);
  return JSON.stringify({
    client_email: 'vertex-latency-test@hmysclaude-prod.iam.gserviceaccount.com',
    private_key: `-----BEGIN PRIVATE KEY-----\n${btoa(bin)}\n-----END PRIVATE KEY-----\n`,
    project_id: 'hmysclaude-prod',
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const claudeOk = (text: string) =>
  json({
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });

const vertexOk = (text: string) =>
  json({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    modelVersion: 'gemini-4-neon',
  });

function profileRow(preferred: 'anthropic' | 'gemini') {
  return [
    {
      photo_retention_days: 14,
      preferred_provider: preferred,
      preferred_claude_model: null,
      preferred_gemini_model: null,
      allow_fallback: true,
      teaching_link_url: 'https://atimath.app',
      teaching_link_label: 'ATIMATH',
    },
  ];
}

async function makeEnv(): Promise<WorkerEnv> {
  return {
    ASSETS: {} as Fetcher,
    SUPABASE_URL: 'https://test.supabase.co',
    SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'service',
    ANTHROPIC_API_KEY: 'sk-ant-test',
    GOOGLE_VERTEX_SA_KEY: await makeTestVertexServiceAccount(),
    VERTEX_THINKING_LEVEL: 'XHIGH',
  } as WorkerEnv;
}

describe('AI feature profiles', () => {
  it('runs the S-stage scan at Claude effort low and Gemini thinking LOW within a bounded wait', () => {
    expect(AI_FEATURE_PROFILES.scan).toMatchObject({ claudeEffort: 'low', vertexThinkingLevel: 'LOW' });
    expect(AI_FEATURE_PROFILES.scan.attemptTimeoutMs * 2).toBeLessThanOrEqual(AI_FEATURE_PROFILES.scan.totalBudgetMs);
    expect(clientAiTimeoutMs('scan')).toBe(175_000);
    for (const p of Object.values(AI_FEATURE_PROFILES)) {
      expect(p.vertexThinkingLevel).not.toBe('XHIGH');
      expect(p.minAttemptMs).toBeLessThan(p.attemptTimeoutMs);
      // The fallback tier always gets at least its minimum after the first tier used its whole cap.
      expect(p.totalBudgetMs - p.attemptTimeoutMs).toBeGreaterThanOrEqual(p.minAttemptMs);
    }
  });

  it('lets VERTEX_THINKING_LEVEL only lower a feature level', () => {
    expect(resolveVertexThinkingLevel('LOW', 'XHIGH')).toBe('LOW');
    expect(resolveVertexThinkingLevel('MEDIUM', 'LOW')).toBe('LOW');
    expect(resolveVertexThinkingLevel('MEDIUM', '')).toBe('MEDIUM');
    expect(resolveVertexThinkingLevel('HIGH', 'nonsense')).toBe('HIGH');
  });

  it('sends effort only to Claude models that accept it', () => {
    for (const m of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-5', 'claude-sonnet-4-6', 'claude-fable-5-2']) {
      expect(modelAcceptsEffort(m)).toBe(true);
    }
    for (const m of ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-1', 'claude-3-7-sonnet-latest', 'gemini-4-neon']) {
      expect(modelAcceptsEffort(m)).toBe(false);
    }
  });
});

describe('Claude call shape', () => {
  it('puts output_config.effort on Opus 5.5 and omits it on Haiku 4.5', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      return claudeOk('{"ok":true}');
    });
    await callAnthropicMessages({ apiKey: 'k', model: 'claude-opus-5-5', system: 's', userPrompt: 'u', effort: 'low' });
    await callAnthropicMessages({ apiKey: 'k', model: 'claude-haiku-4-5', system: 's', userPrompt: 'u', effort: 'low' });
    expect(bodies[0].output_config).toEqual({ effort: 'low' });
    expect(bodies[1].output_config).toBeUndefined();
  });

  it('retries once without effort when a model rejects output_config.effort', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodies.push(body);
      if (body.output_config) {
        return json({ type: 'error', error: { type: 'invalid_request_error', message: 'output_config.effort: not supported' } }, 400);
      }
      return claudeOk('{"ok":true}');
    });
    const res = await callAnthropicMessages({ apiKey: 'k', model: 'claude-custom-x', system: 's', userPrompt: 'u', effort: 'low' });
    expect(res.text).toBe('{"ok":true}');
    expect(bodies).toHaveLength(2);
    expect(bodies[1].output_config).toBeUndefined();
  });

  it('reports an aborted call as AiTimeoutError', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new DOMException('The operation was aborted', 'AbortError');
    });
    await expect(
      callAnthropicMessages({ apiKey: 'k', model: 'claude-opus-5-5', system: 's', userPrompt: 'u', timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(AiTimeoutError);
  });
});

describe('Waterfall time budget', () => {
  it('Gemini-first scan: sends thinking LOW (not env XHIGH) and Claude effort low', async () => {
    const env = await makeEnv();
    let vertexThinking: unknown = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) return json(profileRow('gemini'));
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) return json('11111111-2222-4333-8444-555555555555');
      if (url.includes('oauth2.googleapis.com/token')) return json({ access_token: 't', expires_in: 3600 });
      if (url.includes('aiplatform.googleapis.com')) {
        vertexThinking = JSON.parse(String(init?.body || '{}')).generationConfig?.thinkingConfig?.thinkingLevel;
        return vertexOk('{"ok":true}');
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) return new Response(null, { status: 204 });
      return json([]);
    });
    const { meta } = await runWaterfallJson({ env, teacherId: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', feature: 'scan', system: 's', userPrompt: 'u' });
    expect(meta.tier).toBe(2);
    expect(vertexThinking).toBe('LOW');
  });

  it('a slow first tier no longer starves the fallback: Gemini times out at its cap, Claude still runs and answers', async () => {
    const env = await makeEnv();
    const base = Date.now();
    let clock = base;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const timerDelays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      timerDelays.push(Number(ms));
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    const patches: Array<{ status?: string; error_code?: string | null }> = [];
    let claudeEffort: unknown = null;
    let claudeTimerMs = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) return json(profileRow('gemini'));
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) return json('22222222-3333-4444-8555-666666666666');
      if (url.includes('oauth2.googleapis.com/token')) return json({ access_token: 't', expires_in: 3600 });
      if (url.includes('aiplatform.googleapis.com')) {
        // Simulate Gemini using its full 75 s attempt cap and being aborted (the old setup lost 90 s here).
        clock = base + AI_FEATURE_PROFILES.scan.attemptTimeoutMs;
        throw new DOMException('The operation was aborted', 'AbortError');
      }
      if (url.includes('api.anthropic.com')) {
        claudeEffort = JSON.parse(String(init?.body || '{}')).output_config?.effort;
        claudeTimerMs = timerDelays[timerDelays.length - 1];
        return claudeOk('{"recovered":true}');
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) {
        patches.push(JSON.parse(String(init?.body || '{}')));
        return new Response(null, { status: 204 });
      }
      return json([]);
    });
    const { data, meta } = await runWaterfallJson<{ recovered: boolean }>({
      env,
      teacherId: 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2',
      feature: 'scan',
      system: 's',
      userPrompt: 'u',
    });
    expect(data.recovered).toBe(true);
    expect(meta.tier).toBe(1);
    expect(claudeEffort).toBe('low');
    // Claude gets a full attempt (75 s), not the 0–30 s leftovers the old shared 90 s deadline gave it.
    expect(claudeTimerMs).toBe(AI_FEATURE_PROFILES.scan.attemptTimeoutMs);
    expect(patches.some((p) => p.error_code === 'tier2:timeout')).toBe(true);
  });

  it('an incomplete first tier (max_tokens) falls through to the other operator tier instead of failing', async () => {
    const env = await makeEnv();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) return json(profileRow('anthropic'));
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) return json('33333333-4444-4555-8666-777777777777');
      if (url.includes('oauth2.googleapis.com/token')) return json({ access_token: 't', expires_in: 3600 });
      if (url.includes('api.anthropic.com')) {
        return json({ model: 'claude-opus-5-5', stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"partial":' }] });
      }
      if (url.includes('aiplatform.googleapis.com')) return vertexOk('{"fromGemini":true}');
      if (url.includes('/rest/v1/ai_usage_ledger')) return new Response(null, { status: 204 });
      return json([]);
    });
    const { data, meta } = await runWaterfallJson<{ fromGemini: boolean }>({
      env,
      teacherId: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3',
      feature: 'express',
      system: 's',
      userPrompt: 'u',
    });
    expect(data.fromGemini).toBe(true);
    expect(meta.tier).toBe(2);
  });

  it('both operator tiers incomplete: re-throws IncompleteAiResponseError', async () => {
    const env = await makeEnv();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) return json(profileRow('anthropic'));
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) return json('44444444-5555-4666-8777-888888888888');
      if (url.includes('oauth2.googleapis.com/token')) return json({ access_token: 't', expires_in: 3600 });
      if (url.includes('api.anthropic.com')) {
        return json({ model: 'claude-opus-5-5', stop_reason: 'max_tokens', content: [{ type: 'text', text: '{' }] });
      }
      if (url.includes('aiplatform.googleapis.com')) {
        return json({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{' }] } }] });
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) return new Response(null, { status: 204 });
      return json([]);
    });
    await expect(
      runWaterfallJson({ env, teacherId: 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4', feature: 'scan', system: 's', userPrompt: 'u' }),
    ).rejects.toBeInstanceOf(IncompleteAiResponseError);
  });

  it('both operator tiers time out: 504-class AiUpstreamUnavailableError, never the personal-key prompt', async () => {
    const env = await makeEnv();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) return json(profileRow('anthropic'));
      if (url.includes('/rest/v1/teacher_api_keys')) return json([]);
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) return json('55555555-6666-4777-8888-999999999999');
      if (url.includes('oauth2.googleapis.com/token')) return json({ access_token: 't', expires_in: 3600 });
      if (url.includes('api.anthropic.com') || url.includes('aiplatform.googleapis.com')) {
        throw new DOMException('The operation was aborted', 'AbortError');
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) return new Response(null, { status: 204 });
      return json([]);
    });
    await expect(
      runWaterfallJson({ env, teacherId: 'e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5', feature: 'scan', system: 's', userPrompt: 'u' }),
    ).rejects.toBeInstanceOf(AiUpstreamUnavailableError);
  });
});
