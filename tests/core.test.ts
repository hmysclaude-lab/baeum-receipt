import { describe, expect, it, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { extractAndParseJson } from '../worker/ai/jsonRepair.ts';
import { callVertexGemini, parseServiceAccountJson, parseVertexEnvConfig } from '../worker/ai/vertex.ts';
import {
  AiUpstreamUnavailableError,
  getAiProviderStatus,
  PersonalKeyFailedError,
  PersonalKeyRequiredError,
  resetTierCooldownsForTest,
  runWaterfallJson,
  ServiceDependencyError,
  toClientSafeFallbackCodes,
} from '../worker/ai/waterfall.ts';
import { sweepAbandonedReservations } from '../worker/index.ts';
import { BadAiRequestError, IncompleteAiResponseError, ProviderExhaustedError } from '../worker/ai/anthropic.ts';
import {
  AuthServiceUnavailableError,
  decryptPersonalKey,
  encryptPersonalKey,
  verifyTeacherAuth,
} from '../worker/auth.ts';
import { detectImageMime, safeStoragePath } from '../worker/routes/photos.ts';
import {
  buildShortReceiptUrl,
  generateShortReceiptCode,
  normalizeReceiptToken,
  pickStudentSafeSnapshot,
  resolvePublicReceiptOrigin,
} from '../worker/routes/receipts.ts';
import { handleAiRoute } from '../worker/routes/ai.ts';
import { handleSettingsRoute } from '../worker/routes/settings.ts';
import { buildSecurityHeaders, readBodyCapped, redactPublicTokens } from '../worker/securityHeaders.ts';
import {
  GEMINI_MODEL_PRESETS,
  GEMINI_PRESET_IDS,
  isSafeModelName,
  sanitizeTeachingLinkUrl,
  sanitizeTeachingLinkLabel,
} from '../src/lib/modelCatalog.ts';
import { emptyAttempt, gradeAttempt, isCorrectChoice, normalizeAnswerText } from '../src/lib/variant.ts';
import { PROMPT_FIGURE_EXEMPLAR } from '../worker/ai/prompts.ts';
import { computeReviewReasons, createDelayedFollowup, sortCasesByReviewQueue } from '../src/lib/reviewQueue.ts';
import { createBlankCase, SAMPLE_CASE_DATA } from '../src/lib/offlineHsteps.ts';
import {
  evalRational,
  parseRationalAnswer,
  splitMathSegments,
  verifyCalculationDetailed,
  verifyCalculationExpr,
} from '../src/lib/math.ts';
import { gateFigure } from '../src/lib/figure/gate.ts';
import { parseFigureSpec } from '../src/lib/figure/spec.ts';
import { sceneSvg } from '../src/lib/figure/render.ts';
import { assertStudentSafeSnapshot, figureRevealsAnswer } from '../src/lib/figure/variantFigureGuard.ts';
import {
  isEmbeddedInAppBrowser,
  parseOAuthErrorFromLocation,
  translateOAuthError,
} from '../src/lib/supabase.ts';
import * as supabaseMod from '../src/lib/supabase.ts';
import { fetchAiStatus } from '../src/lib/api.ts';
import type { WorkerEnv } from '../worker/env.ts';

afterEach(() => {
  vi.restoreAllMocks();
  resetTierCooldownsForTest();
});

describe('JSON + LaTeX escape recovery (M5, M6, M11)', () => {
  it('preserves \\begin, \\to, \\therefore, \\because, \\boxed, \\tfrac, \\nmid, \\not, \\neg, \\nu, \\forall, \\rm, \\times, \\frac', () => {
    const raw =
      '{"prompt":"$\\begin{cases} x \\to 1 \\\\ \\therefore \\because \\boxed{\\tfrac{1}{2}} \\nmid \\not= \\neg \\nu \\forall \\rm{cm} \\times \\frac{2}{3} \\neq 0 \\end{cases}$","note":"line1\\nexample"}';
    const parsed = extractAndParseJson<{ prompt: string; note: string }>(raw);
    expect(parsed.prompt).toContain('\\begin{cases}');
    expect(parsed.prompt).toContain('\\to');
    expect(parsed.prompt).toContain('\\therefore');
    expect(parsed.prompt).toContain('\\because');
    expect(parsed.prompt).toContain('\\boxed');
    expect(parsed.prompt).toContain('\\tfrac{1}{2}');
    expect(parsed.prompt).toContain('\\nmid');
    expect(parsed.prompt).toContain('\\not=');
    expect(parsed.prompt).toContain('\\neg');
    expect(parsed.prompt).toContain('\\nu');
    expect(parsed.prompt).toContain('\\forall');
    expect(parsed.prompt).toContain('\\rm{cm}');
    expect(parsed.prompt).toContain('\\times');
    expect(parsed.prompt).toContain('\\frac{2}{3}');
    expect(parsed.prompt).not.toMatch(/[\u0008\u000c]/);
    // Real newline before `example` must stay a newline, not literal `\n`
    expect(parsed.note).toBe('line1\nexample');
  });

  it('preserves commas inside LaTeX strings while removing real trailing JSON commas (M6)', () => {
    const raw = '{"prompt":"$x=3\\text{, }y=2$ and 1{,}000","items":[1, 2,],}';
    const parsed = extractAndParseJson<{ prompt: string; items: number[] }>(raw);
    expect(parsed.prompt).toBe('$x=3\\text{, }y=2$ and 1{,}000');
    expect(parsed.items).toEqual([1, 2]);
  });
});

describe('Security: Photo path traversal & magic-byte guards (A2-1, A2-P2)', () => {
  const teacherId = '11111111-1111-4111-8111-111111111111';
  const caseId = '22222222-2222-4222-8222-222222222222';
  const photoId = '33333333-3333-4333-8333-333333333333';

  it('accepts valid owner-scoped paths and rejects traversal / query / cross-tenant paths', () => {
    expect(safeStoragePath(`${teacherId}/${caseId}/${photoId}.jpg`, teacherId)).toBe(
      `${teacherId}/${caseId}/${photoId}.jpg`,
    );
    expect(safeStoragePath(`${teacherId}/scratch/${photoId}.png`, teacherId)).toBe(
      `${teacherId}/scratch/${photoId}.png`,
    );
    expect(safeStoragePath('../../../../rest/v1/cases?teacher_id=not.is.null', teacherId)).toBeNull();
    expect(safeStoragePath(`${teacherId}/../other/${photoId}.jpg`, teacherId)).toBeNull();
    expect(safeStoragePath(`${caseId}/${caseId}/${photoId}.jpg`, teacherId)).toBeNull();
    expect(safeStoragePath(`${teacherId}/${caseId}/${photoId}.svg`, teacherId)).toBeNull();
  });

  it('sniffs JPEG, PNG, and WebP magic bytes and rejects non-image payloads', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const html = new TextEncoder().encode('<html><script>alert(1)</script></html>');
    expect(detectImageMime(jpeg)?.mimeType).toBe('image/jpeg');
    expect(detectImageMime(png)?.mimeType).toBe('image/png');
    expect(detectImageMime(webp)?.mimeType).toBe('image/webp');
    expect(detectImageMime(html)).toBeNull();
  });
});

describe('Security: HKDF + AES-256-GCM + AAD personal key encryption (A1-P2)', () => {
  it('round-trips key with matching AAD and rejects tampered teacherId/provider AAD', async () => {
    const secret = '0123456789abcdef0123456789abcdef';
    const teacherA = '11111111-1111-4111-8111-111111111111';
    const teacherB = '22222222-2222-4222-8222-222222222222';
    const enc = await encryptPersonalKey('sk-ant-api03-test-secret-12345', secret, {
      teacherId: teacherA,
      provider: 'anthropic',
      keyVersion: 1,
    });
    const plain = await decryptPersonalKey(enc.encryptedKey, enc.keyIv, secret, {
      teacherId: teacherA,
      provider: 'anthropic',
      keyVersion: 1,
    });
    expect(plain).toBe('sk-ant-api03-test-secret-12345');

    // Cross-tenant or cross-provider AAD mismatch MUST fail decryption
    await expect(
      decryptPersonalKey(enc.encryptedKey, enc.keyIv, secret, {
        teacherId: teacherB,
        provider: 'anthropic',
        keyVersion: 1,
      }),
    ).rejects.toThrow();
    await expect(
      decryptPersonalKey(enc.encryptedKey, enc.keyIv, secret, {
        teacherId: teacherA,
        provider: 'gemini',
        keyVersion: 1,
      }),
    ).rejects.toThrow();
  });
});

describe('Security: Receipt snapshot allowlist & answer-leak barrier (A2-5, M8, M9)', () => {
  it('strips all teacher-only fields from receipt snapshots', () => {
    const dirtyPayload = {
      serialNo: 'R-261209-001',
      stage: 'reflect',
      issuedAt: '2026.12.09 22:00',
      studentLabel: '7번',
      unitLabel: '중1 정수와 유리수',
      title: '질문 영수증',
      badgeText: 'S · 메타인지 성찰',
      badgeColor: '#9f2c6c',
      totalCount: 1,
      totalLabel: '문항',
      // Teacher-only leak fields that MUST be stripped:
      answer: { canonical: '-3/2' },
      correctAnswer: '-3/2',
      diagnosis: '역수 혼동',
      solutionSteps: ['1단계'],
      explanation: '정답 설명',
      analysis: { strategy: '전략' },
      checkExpr: '(-4/5)/(8/15)',
      questions: [
        {
          id: 'q1',
          text: '어느 수를 뒤집어야 할까요?',
          answer: '뒤의 수',
          lookFor: ['관찰'],
          ifStuck: '힌트',
          purpose: '의도',
        },
      ],
      reconstructedItem: {
        title: '유리수 나눗셈',
        difficultyLabel: '동형 문제',
        prompt: '$(-\\frac{4}{5}) \\div \\frac{8}{15}$ 를 계산하시오.',
        answer: { canonical: '-3/2' },
        solutionSteps: ['비밀 풀이'],
        explanation: '비밀 해설',
        checkExpr: '(-4/5)/(8/15)',
      },
    };
    const safe = pickStudentSafeSnapshot(dirtyPayload, 'R-261209-099');
    expect(safe).toBeTruthy();
    const json = JSON.stringify(safe);
    for (const forbidden of ['solutionSteps', 'explanation', 'analysis', 'checkExpr', 'lookFor', 'ifStuck', 'purpose', 'correctAnswer', 'diagnosis', '"answer"']) {
      expect(json).not.toContain(forbidden);
    }
    expect(safe!.serialNo).toBe('R-261209-099');
    expect(safe!.questions?.[0]).toEqual({ id: 'q1', text: '어느 수를 뒤집어야 할까요?' });
  });

  it('catches leaked answer inside hint / figureText / lookHere deterministically (M8)', () => {
    const snap = pickStudentSafeSnapshot({
      serialNo: 'R-261209-001',
      stage: 'reflect',
      issuedAt: '2026.12.09',
      studentLabel: '7번',
      unitLabel: '중2 일차함수',
      title: '질문 영수증',
      badgeText: 'S · 메타인지 성찰',
      badgeColor: '#9f2c6c',
      totalCount: 1,
      totalLabel: '문항',
      reconstructedItem: {
        title: '넓이 구하기',
        difficultyLabel: '동형 문제',
        prompt: '밑변이 4이고 높이가 6인 삼각형의 넓이를 구하시오.',
        hint: '답은 12가 나와야 해요!',
      },
    })!;
    expect(assertStudentSafeSnapshot(snap, ['$12$'], snap.reconstructedItem!.prompt)).toContain('12');
  });
});

describe('Security: AI route authentication & fail-closed waterfall (A1-1, A1-2, A1-3, A1-4)', () => {
  it('rejects unauthenticated requests to /api/ai/scan and /api/ai/status with 401', async () => {
    const fakeEnv = { ASSETS: {} as Fetcher } as WorkerEnv;
    const scanRes = await handleAiRoute(
      new Request('https://example.com/api/ai/scan', { method: 'POST', body: '{}' }),
      fakeEnv,
      '/scan',
    );
    expect(scanRes.status).toBe(401);

    const statusRes = await handleAiRoute(
      new Request('https://example.com/api/ai/status', { method: 'GET' }),
      fakeEnv,
      '/status',
    );
    expect(statusRes.status).toBe(401);
  });

  it('fails closed when Supabase ledger is unconfigured (refuses operator tiers without metering)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const fakeEnv = {
      ASSETS: {} as Fetcher,
      ANTHROPIC_API_KEY: 'sk-ant-test-key',
    } as WorkerEnv;

    await expect(
      runWaterfallJson({
        env: fakeEnv,
        teacherId: '11111111-1111-4111-8111-111111111111',
        feature: 'scan',
        system: 'sys',
        userPrompt: 'usr',
      }),
    ).rejects.toBeInstanceOf(PersonalKeyRequiredError);
    // Must NEVER hit Anthropic when Supabase ledger is unavailable
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reserves atomic slot and succeeds on Tier 1 Claude when Supabase ledger approves', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        return new Response(JSON.stringify('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('api.anthropic.com')) {
        return new Response(
          JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"ok":true,"msg":"ready"}' }],
            usage: { input_tokens: 12, output_tokens: 8 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) {
        return new Response(null, { status: 204 });
      }
      return new Response('[]', { status: 200 });
    });

    const fakeEnv = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-test-ok',
    } as WorkerEnv;

    const { data, meta } = await runWaterfallJson<{ ok: boolean }>({
      env: fakeEnv,
      teacherId: '11111111-1111-4111-8111-111111111111',
      feature: 'scan',
      system: 'sys',
      userPrompt: 'usr',
    });
    expect(data.ok).toBe(true);
    expect(meta.tier).toBe(1);
    expect(meta.provider).toBe('anthropic');
    expect(fetchSpy).toHaveBeenCalledTimes(4); // preferences -> reserve -> anthropic -> settle
  });

  it('does NOT cascade HTTP 400 BadAiRequestError from Tier 1 to Tier 2 or Tier 3 (A1-3)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        return new Response(JSON.stringify('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), { status: 200 });
      }
      if (url.includes('api.anthropic.com')) {
        return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'invalid image' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(null, { status: 204 });
    });

    const fakeEnv = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-test-ok',
    } as WorkerEnv;

    await expect(
      runWaterfallJson({
        env: fakeEnv,
        teacherId: '11111111-1111-4111-8111-111111111111',
        feature: 'scan',
        system: 'sys',
        userPrompt: 'usr',
      }),
    ).rejects.toBeInstanceOf(BadAiRequestError);
  });

  it('throws PersonalKeyFailedError (502) rather than PersonalKeyRequiredError (402) when saved BYOK key fails (A1-3)', async () => {
    const secret = '0123456789abcdef0123456789abcdef';
    const teacherId = '11111111-1111-4111-8111-111111111111';
    const enc = await encryptPersonalKey('sk-ant-personal-bad-key', secret, {
      teacherId,
      provider: 'anthropic',
      keyVersion: 1,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_api_keys')) {
        return new Response(
          JSON.stringify([
            {
              provider: 'anthropic',
              encrypted_key: enc.encryptedKey,
              key_iv: enc.keyIv,
              key_mask: enc.keyMask,
              key_version: 1,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('api.anthropic.com')) {
        return new Response(JSON.stringify({ error: { message: 'server error' } }), { status: 500 });
      }
      return new Response(null, { status: 204 });
    });

    const fakeEnv = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      KEY_ENCRYPTION_SECRET: secret,
    } as WorkerEnv;

    await expect(
      runWaterfallJson({
        env: fakeEnv,
        teacherId,
        feature: 'scan',
        system: 'sys',
        userPrompt: 'usr',
      }),
    ).rejects.toBeInstanceOf(PersonalKeyFailedError);
  });
});

describe('Vertex AI SA security guard & safe JSON parsing (A1-4)', () => {
  it('blocks legacy aimataihmys SA / project and never leaks raw JSON fragments on malformed secret', () => {
    const badSa = JSON.stringify({
      client_email: 'oneq-vertex@aimataihmys-oneq-260826.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
      project_id: 'aimataihmys-oneq-260826',
    });
    expect(() => parseVertexEnvConfig({ GOOGLE_VERTEX_SA_KEY: badSa })).toThrow(/구 계정/);
    expect(() => parseServiceAccountJson('{PRIVATE_KEY_SECRET_FRAGMENT')).toThrow('GOOGLE_VERTEX_SA_KEY JSON 파싱 실패');
  });

  it('accepts valid hmysclaude SA and defaults to gemini-4-neon XHIGH', () => {
    const goodSa = JSON.stringify({
      client_email: 'danwon@hmysclaude-math-2026.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
      project_id: 'hmysclaude-math-2026',
    });
    const cfg = parseVertexEnvConfig({ GOOGLE_VERTEX_SA_KEY: goodSa });
    expect(cfg?.project).toBe('hmysclaude-math-2026');
    expect(cfg?.primaryModel).toBe('gemini-4-neon');
    expect(cfg?.thinkingLevel).toBe('XHIGH');
  });
});

describe('Cloudflare Security Headers (C2, C3, C6, C8)', () => {
  it('handles malformed SUPABASE_URL without throwing and adds public receipt privacy headers', () => {
    const h = buildSecurityHeaders('not-a-valid-url', { isPublicReceipt: true });
    expect(h['Content-Security-Policy']).toContain("script-src 'self'");
    expect(h['Content-Security-Policy']).toContain('report-uri /api/csp-report');
    expect(h['Strict-Transport-Security']).not.toContain('preload');
    expect(h['X-Robots-Tag']).toContain('noindex');
    expect(h['Referrer-Policy']).toBe('no-referrer');
    expect(h['Cache-Control']).toBe('no-store');
  });
});

describe('배움잇다 Review Queue & Delayed 1-Week Follow-up (M10, M19, M20)', () => {
  it('computes deterministic priorities including followup_not_demonstrated & completed followup support checks', () => {
    const c = createBlankCase('m1_int');
    expect(c.id).toMatch(/^[0-9a-f-]{36}$/i);
    c.express.result = JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.express));
    c.express.result!.questions[0].studentResponse = '4/9를 뒤집어야 해요';
    c.express.result!.questions[0].supportLevel = 'unselected';
    const due = createDelayedFollowup(c.id, 'delayed_7d', '유사 문제 확인', -1);
    expect(due.id).toMatch(/^[0-9a-f-]{36}$/i);
    const failed = createDelayedFollowup(c.id, 'immediate', '즉시 재확인', 0);
    failed.completedAt = new Date().toISOString();
    failed.observationStatus = 'partial';
    failed.supportLevel = 'hint';
    c.followups = [due, failed];

    const reasons = computeReviewReasons(c);
    const codes = reasons.map((r) => r.code);
    expect(codes).toContain('source_unconfirmed');
    expect(codes).toContain('followup_due');
    expect(codes).toContain('followup_not_demonstrated');
    expect(codes).toContain('support_unconfirmed');
    expect(codes).toContain('observation_pending');

    const clean = createBlankCase('m1_int');
    const sorted = sortCasesByReviewQueue([clean, c], 'review');
    expect(sorted[0].id).toBe(c.id);
  });

  it('does NOT let an older independent followup clear a newer assisted response (M10)', () => {
    const c = createBlankCase('m1_int');
    c.sourceConfirmed = true;
    c.express.result = JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.express));
    c.express.result!.transcriptConfirmed = true;
    c.express.result!.errorObservations = [];
    c.express.result!.questions[0].studentResponse = '힌트 보고 풀었어요';
    c.express.result!.questions[0].supportLevel = 'hint';
    c.express.result!.questions[0].responseUpdatedAt = '2026-12-10T10:00:00Z';

    const oldFu = createDelayedFollowup(c.id, 'immediate', '이전 확인', 0);
    oldFu.completedAt = '2026-12-09T10:00:00Z'; // EARLIER than responseUpdatedAt!
    oldFu.supportLevel = 'independent';
    oldFu.observationStatus = 'demonstrated';
    c.followups = [oldFu];

    expect(computeReviewReasons(c).map((r) => r.code)).toContain('independent_check_needed');
  });
});

describe('Atimath Figure Engine, Prompt Exemplar & Answer Leak Guard (M7, M13, M14, M15, M17)', () => {
  it('validates the exact PROMPT_FIGURE_EXEMPLAR through parseFigureSpec, gateFigure, and leak guard (M17)', () => {
    const spec = parseFigureSpec(PROMPT_FIGURE_EXEMPLAR);
    const gated = gateFigure(spec);
    expect(gated.ok).toBe(true);
    if (gated.ok) {
      expect(sceneSvg(gated.scene)).toContain('<svg');
      expect(
        figureRevealsAnswer(gated.spec, {
          prompt: '일차함수 $y = -\\frac{3}{2}x + 6$과 두 축으로 둘러싸인 삼각형 OAB의 넓이를 구하시오.',
          choices: [],
          answer: { canonical: '$12$', acceptable: ['12'] },
        }),
      ).toBeNull();
    }
  });

  it('catches answer leaks with assignment prefixes, units, unicode minus, and ignores cm^2 exponents (M7, M13, M14)', () => {
    const sampleGraph = SAMPLE_CASE_DATA.reconstructed[1];
    const leakyFig = JSON.parse(JSON.stringify(sampleGraph.figure));
    leakyFig.caption = '점 A의 x좌표는 4이고 선분 AB 5cm이다';
    const gated = gateFigure(leakyFig);
    expect(gated.ok).toBe(true);
    if (gated.ok) {
      expect(figureRevealsAnswer(gated.spec, { prompt: 'x의 값을 구하시오.', choices: [], answer: { canonical: '$x = 4$' } })).toContain('4');
      expect(figureRevealsAnswer(gated.spec, { prompt: '길이를 구하시오.', choices: [], answer: { canonical: '5 m' } })).toContain('5');
      // `cm^2` in prompt must NOT mark answer `2` as given
      leakyFig.caption = '높이는 2이다';
      const gated2 = gateFigure(leakyFig);
      if (gated2.ok) {
        expect(
          figureRevealsAnswer(gated2.spec, {
            prompt: '넓이가 $10\\text{ cm}^2$일 때 높이를 구하시오.',
            choices: [],
            answer: { canonical: '2' },
          }),
        ).toContain('2');
      }
    }
  });

  it('does NOT falsely flag choiceId "4" on multiple-choice questions (M15)', () => {
    const sampleGraph = SAMPLE_CASE_DATA.reconstructed[1];
    const fig = JSON.parse(JSON.stringify(sampleGraph.figure));
    fig.points[1].label = 'A(4, 0)';
    const gated = gateFigure(fig);
    expect(gated.ok).toBe(true);
    if (gated.ok) {
      expect(
        figureRevealsAnswer(gated.spec, {
          prompt: '옳은 것을 고르시오.',
          choices: [
            { id: '1', text: '10' },
            { id: '2', text: '11' },
            { id: '3', text: '15' },
            { id: '4', text: '12' },
          ],
          answer: { choiceId: '4', canonical: '4' },
        }),
      ).toBeNull();
    }
  });
});

describe('Zero-eval BigInt Math Splitting & Rational Verification (M1, M2, M3, M21)', () => {
  it('splits inline/display LaTeX cleanly without breaking plain currency (M21)', () => {
    const segs = splitMathSegments('식 $\\frac{1}{2}$와 $$x^2+1$$');
    expect(segs.map((s) => s.kind)).toEqual(['text', 'inline', 'text', 'display']);
    const cur = splitMathSegments('연필은 $5와 $10입니다.');
    expect(cur.every((s) => s.kind === 'text')).toBe(true);
  });

  it('evaluates exact rationals without Function/eval and handles mixed fractions & unicode minus (M1, M2)', () => {
    expect(evalRational('(-4/5)/(8/15)')).toEqual([-3n, 2n]);
    expect(evalRational('3--2')).toEqual([5n, 1n]);
    expect(evalRational('1/0')).toBeNull();
    expect(parseRationalAnswer('$2\\frac{3}{4}$')?.value).toEqual([11n, 4n]);
    expect(parseRationalAnswer('3과 1/2')?.value).toEqual([7n, 2n]);
    expect(parseRationalAnswer('−3')?.value).toEqual([-3n, 1n]);
    expect(parseRationalAnswer('\\dfrac{3}{2}')?.value).toEqual([3n, 2n]);
    expect(verifyCalculationExpr('2+3/4', '$2\\frac{3}{4}$')).toBe('');
    expect(verifyCalculationExpr('(-4/5)/(8/15)', '-2/3')).toContain('정답 검산 경고');
  });

  it('rejects wrong decimals unless prompt asks for rounding, and reports unverifiable expressions (M2, M3)', () => {
    expect(verifyCalculationDetailed('0.25*0.3', '0.07').status).toBe('mismatch');
    expect(verifyCalculationDetailed('0.125', '0.12').status).toBe('mismatch');
    expect(verifyCalculationDetailed('1/3', '0.33').status).toBe('mismatch');
    expect(verifyCalculationDetailed('1/3', '0.33', '소수 둘째 자리까지 반올림하여 구하시오.').status).toBe('match');
    expect(verifyCalculationDetailed('2/3', '0.66', '소수 둘째 자리까지 버림하여 구하시오.').status).toBe('match');
    expect(verifyCalculationDetailed('2/3', '0.67', '소수 둘째 자리까지 버림하여 구하시오.').status).toBe('mismatch');
    expect(verifyCalculationDetailed('12', '답: 12').status).toBe('match');
    expect(verifyCalculationDetailed('2(3+4)', '99').status).toBe('unverifiable');
    expect(verifyCalculationDetailed('2(3+4)', '99').warning).toContain('검산식 자동 계산 불가');
  });
});

describe('Compiled 배움잇다 2022 Curriculum Shards', () => {
  it('contains all 435 official standards and 29,448 verified links', () => {
    const corePath = path.resolve(import.meta.dirname, '..', 'public', 'data', 'curriculum-core.json');
    const core = JSON.parse(fs.readFileSync(corePath, 'utf8'));
    expect(core.counts.courses).toBe(19);
    expect(core.counts.standards).toBe(435);
    expect(core.counts.typesTotal).toBeGreaterThan(12900);
    expect(core.counts.verifiedLinksTotal).toBe(29448);
  });
});

describe('Master Role Authorization & Claude Opus 5.5 Default', () => {
  it('authorizes confirmed master accounts via app_metadata.role and returns role="master"', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: '3b42e3ba-f94b-48c6-b78b-22fdd6bc4b11',
          email: 'hotdeli88@gmail.com',
          email_confirmed_at: '2026-12-09T14:30:00Z',
          app_metadata: { role: 'master', is_master: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
    } as WorkerEnv;
    const req = new Request('https://example.com/api/ai/status', {
      headers: { Authorization: 'Bearer fake-jwt' },
    });
    const user = await verifyTeacherAuth(req, env);
    expect(user).toEqual({
      id: '3b42e3ba-f94b-48c6-b78b-22fdd6bc4b11',
      email: 'hotdeli88@gmail.com',
      role: 'master',
      accessToken: 'fake-jwt',
    });
  });

  it('defaults Tier 1 Claude model to claude-opus-5-5 when ANTHROPIC_DEFAULT_MODEL is unset', async () => {
    let sentModel = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        return new Response(JSON.stringify('cccccccc-cccc-4ccc-8ccc-cccccccccccc'), { status: 200 });
      }
      if (url.includes('api.anthropic.com')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        sentModel = parsed.model;
        return new Response(
          JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"ok":true}' }],
            usage: { input_tokens: 10, output_tokens: 4 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 204 });
    });

    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-test-ok',
    } as WorkerEnv;

    const { meta } = await runWaterfallJson({
      env,
      teacherId: '3b42e3ba-f94b-48c6-b78b-22fdd6bc4b11',
      userRole: 'master',
      feature: 'scan',
      system: 'sys',
      userPrompt: 'usr',
    });
    expect(sentModel).toBe('claude-opus-5-5');
    expect(meta.model).toBe('claude-opus-5-5');
  });
});

describe('Google OAuth PKCE UX, In-App WebView Detection & Unapproved Account Handling', () => {
  it('detects KakaoTalk/Naver/Instagram/Line/Android WebViews while allowing Safari/Chrome', () => {
    expect(
      isEmbeddedInAppBrowser(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 KAKAOTALK 10.5.0',
      ),
    ).toBe(true);
    expect(
      isEmbeddedInAppBrowser(
        'Mozilla/5.0 (Linux; Android 14; SM-S928N Build/UP1A; wv) AppleWebKit/537.36 NAVER(inapp; search; 1200)',
      ),
    ).toBe(true);
    expect(isEmbeddedInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Instagram 310.0')).toBe(true);
    expect(isEmbeddedInAppBrowser('Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36')).toBe(true);
    // Standard mobile & desktop browsers must pass
    expect(
      isEmbeddedInAppBrowser(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      ),
    ).toBe(false);
    expect(
      isEmbeddedInAppBrowser(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe(false);
  });

  it('parses OAuth callback errors from query/hash into Korean and ignores normal PKCE ?code= redirects', () => {
    expect(parseOAuthErrorFromLocation('?code=pkce-auth-code-12345', '')).toBeNull();
    const qErr = parseOAuthErrorFromLocation('?error=access_denied&error_description=User+denied', '');
    expect(qErr?.code).toBe('access_denied');
    expect(qErr?.message).toContain('취소');

    const hErr = parseOAuthErrorFromLocation('', '#error=server_error&error_description=Bad+gateway');
    expect(hErr?.code).toBe('server_error');
    expect(hErr?.message).toContain('지연');

    expect(translateOAuthError('flow_state_expired', 'PKCE code verifier missing')).toContain('PKCE');
    expect(translateOAuthError('403', 'disallowed_useragent')).toContain('Safari');
  });

  it('distinguishes unauthorized (401), authorized (200), and transient network error (503) in fetchAiStatus', async () => {
    vi.spyOn(supabaseMod, 'getAccessToken').mockResolvedValue('valid-google-jwt');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: '미승인 계정' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const unauth = await fetchAiStatus();
    expect(unauth.authState).toBe('unauthorized');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          mode: 'live',
          userRole: 'master',
          tier1Claude: { configured: true, available: true, model: 'claude-opus-5-5' },
          tier2Vertex: { configured: false, available: false, model: 'gemini-4-neon', thinkingLevel: 'XHIGH', fallbackModel: 'gemini-4-hydrogen' },
          tier3PersonalKey: { anthropicSaved: false, anthropicMask: null, geminiSaved: false, geminiMask: null },
          teacherDailyUsed: 0,
          teacherDailyLimit: 40,
          activeTier: 1,
          photoRetentionDays: 14,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const ok = await fetchAiStatus();
    expect(ok.authState).toBe('authorized');
    expect(ok.userRole).toBe('master');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Service Unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const netErr = await fetchAiStatus();
    expect(netErr.authState).toBe('network_error');
  });
});

describe('Phase 2: Teaching Link Sanitizer, Preferences RBAC & Multi-Provider Routing', () => {
  it('allows only http(s) URLs for T-stage teaching links and blocks javascript:/data: payloads', () => {
    expect(sanitizeTeachingLinkUrl('https://atimath.app')).toBe('https://atimath.app/');
    expect(sanitizeTeachingLinkUrl('https://math.school.kr/lesson?id=3')).toBe('https://math.school.kr/lesson?id=3');
    expect(sanitizeTeachingLinkUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeTeachingLinkUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeTeachingLinkUrl('ftp://example.com')).toBeNull();
    expect(sanitizeTeachingLinkUrl('not-a-url')).toBeNull();
    expect(sanitizeTeachingLinkLabel('  ATIMATH   수업  ')).toBe('ATIMATH 수업');
    expect(sanitizeTeachingLinkLabel('')).toBe('ATIMATH');
  });

  it('blocks non-master custom model IDs (403) and invalid T-links (400), while allowing master custom models', async () => {
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
    } as WorkerEnv;

    // 1) Regular teacher trying custom non-preset model -> 403
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: '44444444-4444-4444-8444-444444444444',
          email: 'teacher@school.kr',
          email_confirmed_at: '2026-12-09T00:00:00Z',
          app_metadata: { role: 'teacher' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const forbiddenRes = await handleSettingsRoute(
      new Request('https://example.com/api/settings/preferences', {
        method: 'PUT',
        headers: { Authorization: 'Bearer teacher-jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredProvider: 'anthropic', preferredClaudeModel: 'claude-experimental-99' }),
      }),
      env,
      '/preferences',
    );
    expect(forbiddenRes.status).toBe(403);

    // 2) Master trying javascript: T-link -> 400
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: '3b42e3ba-f94b-48c6-b78b-22fdd6bc4b11',
          email: 'hotdeli88@gmail.com',
          email_confirmed_at: '2026-12-09T00:00:00Z',
          app_metadata: { role: 'master', is_master: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const badUrlRes = await handleSettingsRoute(
      new Request('https://example.com/api/settings/preferences', {
        method: 'PUT',
        headers: { Authorization: 'Bearer master-jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({ teachingLinkUrl: 'javascript:alert(1)' }),
      }),
      env,
      '/preferences',
    );
    expect(badUrlRes.status).toBe(400);

    // 3) Master saving custom Claude model + custom T-link -> 200
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: '3b42e3ba-f94b-48c6-b78b-22fdd6bc4b11',
            email: 'hotdeli88@gmail.com',
            email_confirmed_at: '2026-12-09T00:00:00Z',
            app_metadata: { role: 'master', is_master: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              preferred_provider: 'anthropic',
              preferred_claude_model: 'claude-opus-5-5',
              preferred_gemini_model: 'gemini-4-neon',
              allow_fallback: true,
              teaching_link_url: 'https://atimath.app',
              teaching_link_label: 'ATIMATH',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    const okRes = await handleSettingsRoute(
      new Request('https://example.com/api/settings/preferences', {
        method: 'PUT',
        headers: { Authorization: 'Bearer master-jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preferredProvider: 'anthropic',
          preferredClaudeModel: 'claude-opus-5-5',
          teachingLinkUrl: 'https://atimath.app',
          teachingLinkLabel: 'ATIMATH',
        }),
      }),
      env,
      '/preferences',
    );
    expect(okRes.status).toBe(200);
  });

  it('respects teacher preferred_provider=anthropic with custom chosen Claude model in runWaterfallJson', async () => {
    let sentModel = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) {
        return new Response(
          JSON.stringify([
            {
              photo_retention_days: 14,
              preferred_provider: 'anthropic',
              preferred_claude_model: 'claude-sonnet-5-5',
              preferred_gemini_model: null,
              allow_fallback: false,
              teaching_link_url: 'https://atimath.app',
              teaching_link_label: 'ATIMATH',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        return new Response(JSON.stringify('dddddddd-dddd-4ddd-8ddd-dddddddddddd'), { status: 200 });
      }
      if (url.includes('api.anthropic.com')) {
        sentModel = JSON.parse(String(init?.body || '{}')).model;
        return new Response(
          JSON.stringify({
            model: 'claude-sonnet-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"ok":true}' }],
            usage: { input_tokens: 10, output_tokens: 4 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 204 });
    });

    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-test-ok',
    } as WorkerEnv;

    const { meta } = await runWaterfallJson({
      env,
      teacherId: '44444444-4444-4444-8444-444444444444',
      userRole: 'teacher',
      feature: 'scan',
      system: 'sys',
      userPrompt: 'usr',
    });
    expect(sentModel).toBe('claude-sonnet-5-5');
    expect(meta.model).toBe('claude-sonnet-5-5');
  });
});

describe('Phase 2 Security Audit Hardening & Variant Grading (claude-meta)', () => {
  it('blocks userinfo phishing URLs, plain http non-localhost, bidi/null labels, and .. model names', () => {
    expect(sanitizeTeachingLinkUrl('https://atimath.app@evil.example/')).toBeNull();
    expect(sanitizeTeachingLinkUrl('http://evil.example/lesson')).toBeNull();
    expect(sanitizeTeachingLinkUrl('http://localhost:5173/lesson')).toBe('http://localhost:5173/lesson');
    expect(sanitizeTeachingLinkUrl(`https://atimath.app/${'가'.repeat(200)}`)).toBeNull(); // >500 after percent-encoding
    expect(sanitizeTeachingLinkLabel('ATI\u0000\u202EMATH\u200B')).toBe('ATIMATH');
    expect(isSafeModelName('claude-opus-5-5')).toBe(true);
    expect(isSafeModelName('..')).toBe(false);
    expect(isSafeModelName('foo..bar')).toBe(false);
  });

  it('redacts 32-hex public receipt tokens and caps chunked streams in readBodyCapped', async () => {
    const tok = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
    expect(redactPublicTokens(`https://baeum.dev/r/${tok}`)).toBe('https://baeum.dev/r/[redacted]');
    expect(redactPublicTokens(`/api/public/receipts/${tok}`)).toBe('/api/public/receipts/[redacted]');

    const encoder = new TextEncoder();
    const bigStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('x'.repeat(500)));
        controller.enqueue(encoder.encode('y'.repeat(500)));
        controller.close();
      },
    });
    const req = new Request('https://example.com/test', { method: 'POST', body: bigStream, duplex: 'half' } as RequestInit);
    const res = await readBodyCapped(req, 600);
    expect(res.ok).toBe(false);

    const h = buildSecurityHeaders('https://test.supabase.co');
    expect(h['Content-Security-Policy']).toContain('https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/');
    expect(h['Content-Security-Policy']).not.toMatch(/style-src[^;]*cdn\.jsdelivr\.net;/);
  });

  it('rejects malformed photoRetentionDays (null/empty/false) with 400 and non-boolean allowFallback with 400', async () => {
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
    } as WorkerEnv;
    const mockAuth = () =>
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: '44444444-4444-4444-8444-444444444444',
            email: 'teacher@school.kr',
            email_confirmed_at: '2026-12-09T00:00:00Z',
            app_metadata: { role: 'teacher' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    for (const badBody of [{ photoRetentionDays: null }, { photoRetentionDays: '' }, { photoRetentionDays: false }, { photoRetentionDays: 5 }]) {
      mockAuth();
      const res = await handleSettingsRoute(
        new Request('https://example.com/api/settings/retention', {
          method: 'PUT',
          headers: { Authorization: 'Bearer teacher-jwt', 'Content-Type': 'application/json' },
          body: JSON.stringify(badBody),
        }),
        env,
        '/retention',
      );
      expect(res.status).toBe(400);
    }

    mockAuth();
    const badFb = await handleSettingsRoute(
      new Request('https://example.com/api/settings/preferences', {
        method: 'PUT',
        headers: { Authorization: 'Bearer teacher-jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowFallback: 'false' }),
      }),
      env,
      '/preferences',
    );
    expect(badFb.status).toBe(400);
  });

  it('throws AuthServiceUnavailableError on Supabase 429 and rejects anonymous users', async () => {
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
    } as WorkerEnv;

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('rate limited', { status: 429 }));
    await expect(
      verifyTeacherAuth(new Request('https://example.com', { headers: { Authorization: 'Bearer tok' } }), env),
    ).rejects.toBeInstanceOf(AuthServiceUnavailableError);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: '55555555-5555-4555-8555-555555555555',
          email: 'anon@school.kr',
          email_confirmed_at: '2026-12-09T00:00:00Z',
          is_anonymous: true,
          app_metadata: { role: 'teacher' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const anonRes = await verifyTeacherAuth(
      new Request('https://example.com', { headers: { Authorization: 'Bearer tok' } }),
      env,
    );
    expect(anonRes).toBeNull();
  });

  it('fails closed on profile read outage (503) and does not cascade unparseable billed Tier 1 JSON', async () => {
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-test',
    } as WorkerEnv;

    // 1) Profile DB error -> ServiceDependencyError (never silently fails open to auto/fallback)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('db down', { status: 500 }));
    await expect(
      runWaterfallJson({
        env,
        teacherId: '44444444-4444-4444-8444-444444444444',
        feature: 'scan',
        system: 'sys',
        userPrompt: 'usr',
      }),
    ).rejects.toBeInstanceOf(ServiceDependencyError);

    // 2) Unparseable Tier 1 JSON -> settles tokens and throws IncompleteAiResponseError without cascading
    let settlePayload = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        return new Response(JSON.stringify('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'), { status: 200 });
      }
      if (url.includes('api.anthropic.com')) {
        return new Response(
          JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'not json at all without braces' }],
            usage: { input_tokens: 120, output_tokens: 45 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) {
        settlePayload = String(init?.body || '');
        return new Response(null, { status: 204 });
      }
      return new Response('[]', { status: 200 });
    });

    await expect(
      runWaterfallJson({
        env,
        teacherId: '44444444-4444-4444-8444-444444444444',
        feature: 'scan',
        system: 'sys',
        userPrompt: 'usr',
      }),
    ).rejects.toBeInstanceOf(IncompleteAiResponseError);
    expect(settlePayload).toContain('"input_tokens":120');
    expect(settlePayload).toContain('"error_code":"tier1:unparseable"');

    // 3) Coarse client-safe fallback codes never leak internal pool state
    expect(toClientSafeFallbackCodes(['tier1:quota_reached', 'tier2:expired', 'tier2:cooldown'])).toEqual([
      'tier1:unavailable',
      'tier2:unavailable',
      'tier2:unavailable',
    ]);
  });

  it('grades variants accurately: unwraps \\text{}, rejects empty strings, handles fractions & blank MC choices', () => {
    expect(normalizeAnswerText('$\\text{예}$')).toBe('예');
    expect(normalizeAnswerText('$\\text{아니오}$')).toBe('아니오');
    expect(normalizeAnswerText('12\\text{cm}')).toBe('12cm');
    expect(normalizeAnswerText('−3/2')).toBe('-3/2');

    const baseItem = SAMPLE_CASE_DATA.reconstructed[0];
    const yesNoItem = {
      ...baseItem,
      responseKind: 'text-input' as const,
      answer: { choiceId: '', canonical: '$\\text{예}$', acceptable: [] },
    };
    expect(gradeAttempt(yesNoItem, { ...emptyAttempt(), value: '아니오' })).toBe(false);
    expect(gradeAttempt(yesNoItem, { ...emptyAttempt(), value: '예' })).toBe(true);

    const unitItem = {
      ...baseItem,
      responseKind: 'math-input' as const,
      answer: { choiceId: '', canonical: '$12\\text{cm}$', acceptable: [] },
    };
    expect(gradeAttempt(unitItem, { ...emptyAttempt(), value: '12cm' })).toBe(true);

    const fracItem = {
      ...baseItem,
      responseKind: 'math-input' as const,
      answer: { choiceId: '', canonical: '-3/2', acceptable: [] },
    };
    expect(gradeAttempt(fracItem, { ...emptyAttempt(), value: '−1.5' })).toBe(true);
    expect(gradeAttempt(fracItem, { ...emptyAttempt(), value: '3/2' })).toBe(false);

    // Blank choice texts with no choiceId must NEVER mark choices correct
    const blankMcItem = {
      ...baseItem,
      responseKind: 'multiple-choice' as const,
      choices: [
        { id: '1', text: '' },
        { id: '2', text: '' },
      ],
      answer: { choiceId: '', canonical: '', acceptable: [] },
    };
    expect(isCorrectChoice(blankMcItem, '1')).toBe(false);
    expect(gradeAttempt(blankMcItem, { ...emptyAttempt(), selectedId: '1' })).toBe(false);
  });

  it('allows approved teachers unlimited calls within Claude API & Vertex AI SA credits (limit=0) and still falls back on real credit exhaustion', async () => {
    resetTierCooldownsForTest();
    let reserveArgs: Record<string, unknown> | null = null;
    let settledStatus = '';
    const validSa = JSON.stringify({
      client_email: 'hmys-vertex@hmysclaude-prod.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n',
      project_id: 'hmysclaude-prod',
    });
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-credit-ok',
      GOOGLE_VERTEX_SA_KEY: validSa,
      GOOGLE_VERTEX_PROJECT: 'hmysclaude-prod',
      OPERATOR_DAILY_CLAUDE_LIMIT: '0',
      OPERATOR_DAILY_VERTEX_LIMIT: '0',
      TEACHER_DAILY_FREE_LIMIT: '0',
    } as WorkerEnv;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/get_ai_quota_summary')) {
        const body = JSON.parse(String(init?.body || '{}'));
        expect(body.p_tier1_limit).toBe(0);
        expect(body.p_tier2_limit).toBe(0);
        return new Response(
          JSON.stringify([{ teacher_daily: 500, tier1_has_headroom: true, tier2_has_headroom: true }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/teacher_api_keys') || url.includes('/rest/v1/teacher_profiles')) {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        reserveArgs = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify('ffffffff-ffff-4fff-8fff-ffffffffffff'), { status: 200 });
      }
      if (url.includes('api.anthropic.com')) {
        // Real upstream Claude credit exhaustion triggers automatic fallback (not BadAiRequestError)
        return new Response(
          JSON.stringify({
            error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) {
        settledStatus = JSON.parse(String(init?.body || '{}')).status || '';
        return new Response(null, { status: 204 });
      }
      return new Response('[]', { status: 200 });
    });

    // 1) Status reports unlimited (teacherDailyLimit=0) & both Claude + Vertex available even at 500 calls today
    const st = await getAiProviderStatus(env, '55555555-5555-4555-8555-555555555555', 'teacher', 'approved@school.kr');
    expect(st.teacherDailyUsed).toBe(500);
    expect(st.teacherDailyLimit).toBe(0);
    expect(st.tier1Claude.available).toBe(true);
    expect(st.tier2Vertex.available).toBe(true);
    expect(st.activeTier).toBe(1);

    // 2) Run passes 0/0 limits to reserve_ai_slot, catches real Claude credit exhaustion, settles as 'exhausted', and attempts Tier 2
    const envClaudeOnly = { ...env, GOOGLE_VERTEX_SA_KEY: undefined };
    await expect(
      runWaterfallJson({
        env: envClaudeOnly,
        teacherId: '55555555-5555-4555-8555-555555555555',
        userRole: 'teacher',
        feature: 'scan',
        system: 'sys',
        userPrompt: 'usr',
      }),
    ).rejects.toBeInstanceOf(PersonalKeyRequiredError);
    expect(reserveArgs).toMatchObject({ p_tier_limit: 0, p_teacher_limit: 0 });
    expect(settledStatus).toBe('exhausted');

    // 3) Positive explicit limits still cap status when configured
    resetTierCooldownsForTest();
    const cappedEnv = { ...env, OPERATOR_DAILY_CLAUDE_LIMIT: '10', TEACHER_DAILY_FREE_LIMIT: '5' };
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/get_ai_quota_summary')) {
        return new Response(
          JSON.stringify([{ teacher_daily: 5, tier1_has_headroom: true, tier2_has_headroom: true }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const cappedStatus = await getAiProviderStatus(cappedEnv, '55555555-5555-4555-8555-555555555555', 'teacher');
    expect(cappedStatus.teacherDailyLimit).toBe(5);
    expect(cappedStatus.tier1Claude.available).toBe(false);
    expect(cappedStatus.tier2Vertex.available).toBe(false);
  });
});

async function makeTestVertexServiceAccount(clientEmail: string, projectId = 'hmysclaude-prod'): Promise<string> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  let bin = '';
  for (let i = 0; i < pkcs8.length; i += 1) bin += String.fromCharCode(pkcs8[i]);
  const b64 = btoa(bin);
  const pem = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`;
  return JSON.stringify({
    client_email: clientEmail,
    private_key: pem,
    project_id: projectId,
  });
}

describe('AI Reliability, 1000/day Per-Provider Caps & Long-Running Call Guard', () => {
  it('throws AiUpstreamUnavailableError (HTTP 504) on transient operator timeout/5xx, NOT PersonalKeyRequiredError (402)', async () => {
    const teacherId = '66666666-6666-4666-8666-666666666666';
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-test-ok',
    } as WorkerEnv;

    // 1) Direct waterfall: upstream HTTP 503 -> AiUpstreamUnavailableError (never PersonalKeyRequiredError)
    const trackedPromises: Promise<unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles') || url.includes('/rest/v1/teacher_api_keys')) {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        return new Response(JSON.stringify('11111111-2222-4333-8444-555555555555'), { status: 200 });
      }
      if (url.includes('api.anthropic.com')) {
        return new Response(JSON.stringify({ error: { message: 'upstream 503' } }), { status: 503 });
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) {
        return new Response(null, { status: 204 });
      }
      return new Response('[]', { status: 200 });
    });

    await expect(
      runWaterfallJson({
        env,
        teacherId,
        feature: 'scan',
        system: 'sys',
        userPrompt: 'usr',
        waitUntil: (p) => trackedPromises.push(p),
      }),
    ).rejects.toBeInstanceOf(AiUpstreamUnavailableError);
    expect(trackedPromises.length).toBeGreaterThan(0);

    // 2) Full handleAiRoute: AbortError timeout on Tier 1 -> HTTP 504 AI_UPSTREAM_TIMEOUT (retryable: true)
    vi.restoreAllMocks();
    const routeTracked: Promise<unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/auth/v1/user')) {
        return new Response(
          JSON.stringify({
            id: teacherId,
            email: 'teacher@school.kr',
            email_confirmed_at: '2026-12-09T00:00:00Z',
            app_metadata: { role: 'teacher' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/teacher_profiles') || url.includes('/rest/v1/teacher_api_keys')) {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        return new Response(JSON.stringify('22222222-3333-4444-8555-666666666666'), { status: 200 });
      }
      if (url.includes('api.anthropic.com')) {
        throw new DOMException('The operation was aborted', 'AbortError');
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) {
        return new Response(null, { status: 204 });
      }
      return new Response('[]', { status: 200 });
    });

    const res = await handleAiRoute(
      new Request('https://example.com/api/ai/scan', {
        method: 'POST',
        headers: { Authorization: 'Bearer teacher-jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({ problem: '2 + 2 = ?' }),
      }),
      env,
      '/scan',
      (p) => routeTracked.push(p),
    );
    expect(res.status).toBe(504);
    const json = (await res.json()) as { code?: string; retryable?: boolean; error?: string };
    expect(json.code).toBe('AI_UPSTREAM_TIMEOUT');
    expect(json.retryable).toBe(true);
    expect(json.error).toContain('개인 API 키 등록은 필요하지 않습니다');
    expect(routeTracked.length).toBeGreaterThan(0);
  });

  it('classifies Vertex 403 BILLING_DISABLED as ProviderExhaustedError, trips cooldown, falls back to Claude, and skips fallbackModel retry on timeout', async () => {
    const saJson = await makeTestVertexServiceAccount('billing-guard@hmysclaude-prod.iam.gserviceaccount.com');
    const cfg = parseVertexEnvConfig({ GOOGLE_VERTEX_SA_KEY: saJson })!;

    // 1) Direct callVertexGemini: 403 PERMISSION_DENIED + BILLING_DISABLED -> ProviderExhaustedError without retrying fallbackModel
    let vertexHits = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-vertex-token', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('aiplatform.googleapis.com')) {
        vertexHits += 1;
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'This API method requires billing to be enabled on the project.',
              details: [{ reason: 'BILLING_DISABLED' }],
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('[]', { status: 200 });
    });

    await expect(
      callVertexGemini({ config: cfg, system: 'sys', userPrompt: 'usr' }),
    ).rejects.toBeInstanceOf(ProviderExhaustedError);
    expect(vertexHits).toBe(1);

    // 2) Direct callVertexGemini: primary timeout (status === undefined) does NOT retry fallbackModel
    vi.restoreAllMocks();
    vertexHits = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-vertex-token', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('aiplatform.googleapis.com')) {
        vertexHits += 1;
        throw new DOMException('The operation was aborted', 'AbortError');
      }
      return new Response('[]', { status: 200 });
    });
    await expect(callVertexGemini({ config: cfg, system: 'sys', userPrompt: 'usr' })).rejects.toThrow();
    expect(vertexHits).toBe(1);

    // 3) Waterfall with preferred_provider=gemini + allow_fallback=true: BILLING_DISABLED trips cooldown & falls back to Claude
    vi.restoreAllMocks();
    resetTierCooldownsForTest();
    let waterfallVertexCalls = 0;
    const settledPatches: Array<{ status?: string; error_code?: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) {
        return new Response(
          JSON.stringify([
            {
              photo_retention_days: 14,
              preferred_provider: 'gemini',
              preferred_claude_model: null,
              preferred_gemini_model: 'gemini-4-neon',
              allow_fallback: true,
              teaching_link_url: 'https://atimath.app',
              teaching_link_label: 'ATIMATH',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        return new Response(JSON.stringify('33333333-4444-4555-8666-777777777777'), { status: 200 });
      }
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-vertex-token', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('aiplatform.googleapis.com')) {
        waterfallVertexCalls += 1;
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'This API method requires billing to be enabled',
              details: [{ reason: 'BILLING_DISABLED' }],
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('api.anthropic.com')) {
        return new Response(
          JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"recovered":true}' }],
            usage: { input_tokens: 15, output_tokens: 5 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) {
        settledPatches.push(JSON.parse(String(init?.body || '{}')));
        return new Response(null, { status: 204 });
      }
      return new Response('[]', { status: 200 });
    });

    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-fallback-ok',
      GOOGLE_VERTEX_SA_KEY: saJson,
    } as WorkerEnv;

    const first = await runWaterfallJson<{ recovered: boolean }>({
      env,
      teacherId: '77777777-7777-4777-8777-777777777777',
      feature: 'scan',
      system: 'sys',
      userPrompt: 'usr',
    });
    expect(first.data.recovered).toBe(true);
    expect(first.meta.tier).toBe(1);
    expect(first.meta.fallbackFrom).toEqual(['tier2:unavailable']);
    expect(waterfallVertexCalls).toBe(1);
    expect(settledPatches.some((p) => p.status === 'exhausted' && p.error_code === 'tier2:exhausted')).toBe(true);

    // Subsequent call skips Tier 2 immediately because cooldown was tripped
    const second = await runWaterfallJson<{ recovered: boolean }>({
      env,
      teacherId: '77777777-7777-4777-8777-777777777777',
      feature: 'scan',
      system: 'sys',
      userPrompt: 'usr',
    });
    expect(second.meta.tier).toBe(1);
    expect(waterfallVertexCalls).toBe(1);
  });

  it('defaults daily limits to claudeLimit=1000, vertexLimit=1000, teacherLimit=0 and exposes dailyLimit in status', async () => {
    let quotaArgs: Record<string, unknown> | null = null;
    let reserveArgs: Record<string, unknown> | null = null;
    let sentMaxTokens = 0;

    const validSa = JSON.stringify({
      client_email: 'defaults@hmysclaude-prod.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n',
      project_id: 'hmysclaude-prod',
    });
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-test',
      GOOGLE_VERTEX_SA_KEY: validSa,
      // Explicitly omit OPERATOR_DAILY_CLAUDE_LIMIT, OPERATOR_DAILY_VERTEX_LIMIT, TEACHER_DAILY_FREE_LIMIT
    } as WorkerEnv;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/rpc/get_ai_quota_summary')) {
        quotaArgs = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify([{ teacher_daily: 120, tier1_has_headroom: true, tier2_has_headroom: true }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/teacher_api_keys') || url.includes('/rest/v1/teacher_profiles')) {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        reserveArgs = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify('44444444-5555-4666-8777-888888888888'), { status: 200 });
      }
      if (url.includes('api.anthropic.com')) {
        sentMaxTokens = JSON.parse(String(init?.body || '{}')).max_tokens;
        return new Response(
          JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"ok":true}' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 204 });
    });

    const st = await getAiProviderStatus(env, '88888888-8888-4888-8888-888888888888', 'teacher');
    expect(quotaArgs).toMatchObject({ p_tier1_limit: 1000, p_tier2_limit: 1000 });
    expect(st.tier1Claude.dailyLimit).toBe(1000);
    expect(st.tier2Vertex.dailyLimit).toBe(1000);
    expect(st.teacherDailyLimit).toBe(0);
    expect(st.tier1Claude.available).toBe(true);
    expect(st.tier2Vertex.available).toBe(true);

    await runWaterfallJson({
      env,
      teacherId: '88888888-8888-4888-8888-888888888888',
      userRole: 'teacher',
      feature: 'scan',
      system: 'sys',
      userPrompt: 'usr',
    });
    expect(reserveArgs).toMatchObject({ p_tier_limit: 1000, p_teacher_limit: 0 });
    expect(sentMaxTokens).toBe(12288);
  });

  it('respects allowFallback=false + preferredProvider when computing tier3Avail in getAiProviderStatus', async () => {
    const teacherId = '99999999-9999-4999-8999-999999999999';
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      KEY_ENCRYPTION_SECRET: '0123456789abcdef0123456789abcdef',
    } as WorkerEnv;

    const mockStatusFetch = (
      preferredProvider: 'auto' | 'anthropic' | 'gemini',
      allowFallback: boolean,
      savedProviders: Array<'anthropic' | 'gemini'>,
    ) => {
      vi.restoreAllMocks();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/rest/v1/rpc/get_ai_quota_summary')) {
          return new Response(
            JSON.stringify([{ teacher_daily: 0, tier1_has_headroom: false, tier2_has_headroom: false }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/rest/v1/teacher_profiles')) {
          return new Response(
            JSON.stringify([
              {
                photo_retention_days: 14,
                preferred_provider: preferredProvider,
                preferred_claude_model: null,
                preferred_gemini_model: null,
                allow_fallback: allowFallback,
                teaching_link_url: 'https://atimath.app',
                teaching_link_label: 'ATIMATH',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/rest/v1/teacher_api_keys')) {
          return new Response(
            JSON.stringify(
              savedProviders.map((provider) => ({
                provider,
                encrypted_key: 'enc',
                key_iv: 'iv',
                key_mask: 'sk-...1234',
                key_version: 1,
              })),
            ),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('[]', { status: 200 });
      });
    };

    // Pinned to anthropic, no fallback, only gemini personal key saved -> tier3Avail MUST be false (activeTier=0)
    mockStatusFetch('anthropic', false, ['gemini']);
    const anthPinnedMissing = await getAiProviderStatus(env, teacherId, 'teacher');
    expect(anthPinnedMissing.activeTier).toBe(0);
    expect(anthPinnedMissing.mode).toBe('local-offline');

    // Pinned to gemini, no fallback, only anthropic personal key saved -> tier3Avail MUST be false (activeTier=0)
    mockStatusFetch('gemini', false, ['anthropic']);
    const gemPinnedMissing = await getAiProviderStatus(env, teacherId, 'teacher');
    expect(gemPinnedMissing.activeTier).toBe(0);
    expect(gemPinnedMissing.mode).toBe('local-offline');

    // Pinned to gemini, no fallback, gemini personal key saved -> tier3Avail is true (activeTier=3)
    mockStatusFetch('gemini', false, ['gemini']);
    const gemPinnedPresent = await getAiProviderStatus(env, teacherId, 'teacher');
    expect(gemPinnedPresent.activeTier).toBe(3);
    expect(gemPinnedPresent.mode).toBe('live');

    // Preferred anthropic, fallback allowed, only gemini personal key saved -> tier3Avail is true (activeTier=3)
    mockStatusFetch('anthropic', true, ['gemini']);
    const anthWithFallback = await getAiProviderStatus(env, teacherId, 'teacher');
    expect(anthWithFallback.activeTier).toBe(3);
    expect(anthWithFallback.mode).toBe('live');
  });

  it('keeps only verified live Gemini presets, records exact incomplete stopReason, and sweeps 15-min abandoned reservations', async () => {
    expect(GEMINI_MODEL_PRESETS.map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-4-hydrogen']);
    expect(GEMINI_PRESET_IDS.has('gemini-2.5-pro')).toBe(false);
    expect(GEMINI_PRESET_IDS.has('gemini-2.5-flash')).toBe(false);

    // Incomplete stop_reason recorded in settleOperatorSlot
    const env = {
      ASSETS: {} as Fetcher,
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ANTHROPIC_API_KEY: 'sk-ant-test',
    } as WorkerEnv;
    let settledErrorCode = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/rest/v1/teacher_profiles')) {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
        return new Response(JSON.stringify('55555555-6666-4777-8888-999999999999'), { status: 200 });
      }
      if (url.includes('api.anthropic.com')) {
        return new Response(
          JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'max_tokens',
            content: [{ type: 'text', text: '{"partial":' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/rest/v1/ai_usage_ledger')) {
        settledErrorCode = JSON.parse(String(init?.body || '{}')).error_code || '';
        return new Response(null, { status: 204 });
      }
      return new Response('[]', { status: 200 });
    });

    await expect(
      runWaterfallJson({
        env,
        teacherId: '12121212-1212-4121-8121-121212121212',
        feature: 'reconstruct',
        system: 'sys',
        userPrompt: 'usr',
      }),
    ).rejects.toBeInstanceOf(IncompleteAiResponseError);
    expect(settledErrorCode).toBe('tier1:incomplete:max_tokens');

    // sweepAbandonedReservations uses 15-minute cutoff
    vi.restoreAllMocks();
    let sweepUrl = '';
    let sweepMethod = '';
    let sweepBody = '';
    const beforeMs = Date.now();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      sweepUrl = String(input);
      sweepMethod = String(init?.method || '');
      sweepBody = String(init?.body || '');
      return new Response(null, { status: 204 });
    });
    const swept = await sweepAbandonedReservations(env);
    expect(swept).toBe(true);
    expect(sweepMethod).toBe('PATCH');
    expect(sweepUrl).toContain('/rest/v1/ai_usage_ledger?status=eq.reserved&created_at=lt.');
    const cutoffParam = decodeURIComponent(sweepUrl.split('created_at=lt.')[1] || '');
    const cutoffMs = Date.parse(cutoffParam);
    const deltaMin = (beforeMs - cutoffMs) / 60_000;
    expect(deltaMin).toBeGreaterThanOrEqual(14.9);
    expect(deltaMin).toBeLessThanOrEqual(15.2);
    expect(JSON.parse(sweepBody)).toEqual({ status: 'error', error_code: 'abandoned' });
  });
});

describe('Short-Code Student Receipts on re.atimath.app & Empty Answer Key Grading', () => {
  it('generates 6-char unambiguous codes with >=1 digit, normalizes tokens, builds re.atimath.app URLs, and redacts logs', () => {
    for (let i = 0; i < 40; i += 1) {
      const code = generateShortReceiptCode();
      expect(code).toMatch(/^(?=.*[2-9])[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);
      expect(code).not.toMatch(/[01IO]/);
      expect(normalizeReceiptToken(code.toLowerCase())).toBe(code);
    }
    expect(normalizeReceiptToken('k7m4p9')).toBe('K7M4P9');
    expect(normalizeReceiptToken('ABCDEF')).toBeNull(); // all letters without digit -> rejected so routes like /assets never collide
    expect(normalizeReceiptToken('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4')).toBe('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4');
    expect(normalizeReceiptToken('bad-token')).toBeNull();

    const prodEnv = { ASSETS: {} as Fetcher, PUBLIC_RECEIPT_ORIGIN: 'https://re.atimath.app' } as WorkerEnv;
    expect(resolvePublicReceiptOrigin(new Request('https://baeum-receipt.baeum-receipt.workers.dev/api/receipts'), prodEnv)).toBe(
      'https://re.atimath.app',
    );
    expect(resolvePublicReceiptOrigin(new Request('http://127.0.0.1:8789/api/receipts'), prodEnv)).toBe('http://127.0.0.1:8789');

    expect(buildShortReceiptUrl('https://re.atimath.app', 'K7M4P9')).toBe('https://re.atimath.app/K7M4P9');
    expect(buildShortReceiptUrl('https://re.atimath.app', 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4')).toBe(
      'https://re.atimath.app/r/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
    );

    expect(redactPublicTokens('https://re.atimath.app/K7M4P9')).toBe('https://re.atimath.app/[redacted]');
    expect(redactPublicTokens('/api/public/receipts/K7M4P9')).toBe('/api/public/receipts/[redacted]');
    expect(redactPublicTokens('/assets/index.js')).toBe('/assets/index.js');
  });

  it('returns null from gradeAttempt when reconstructed item has an empty answer key', () => {
    const sample = JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.reconstructed[0]));
    sample.responseKind = 'short-answer';
    sample.answer = { canonical: '', acceptable: [] };
    expect(gradeAttempt(sample, { ...emptyAttempt(), value: '42' })).toBeNull();
  });
});
