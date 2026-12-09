import { describe, expect, it, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { extractAndParseJson } from '../worker/ai/jsonRepair.ts';
import { parseVertexEnvConfig } from '../worker/ai/vertex.ts';
import { PersonalKeyRequiredError, runWaterfallJson } from '../worker/ai/waterfall.ts';
import { computeReviewReasons, createDelayedFollowup, sortCasesByReviewQueue } from '../src/lib/reviewQueue.ts';
import { createBlankCase, SAMPLE_CASE_DATA } from '../src/lib/offlineHsteps.ts';
import { splitMathSegments, verifyCalculationExpr } from '../src/lib/math.ts';
import { gateFigure } from '../src/lib/figure/gate.ts';
import { sceneSvg } from '../src/lib/figure/render.ts';
import { figureRevealsAnswer } from '../src/lib/figure/variantFigureGuard.ts';
import type { WorkerEnv } from '../worker/env.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('JSON + LaTeX escape recovery', () => {
  it('preserves \\times, \\frac, \\neq, \\right inside JSON strings', () => {
    const raw = '{"prompt":"$\\frac{2}{3} \\times \\frac{9}{4} \\neq 0$","answer":"\\right)"}';
    const parsed = extractAndParseJson<{ prompt: string; answer: string }>(raw);
    expect(parsed.prompt).toContain('\\times');
    expect(parsed.prompt).toContain('\\frac{2}{3}');
    expect(parsed.prompt).toContain('\\neq');
    expect(parsed.answer).toContain('\\right)');
  });
});

describe('Vertex AI SA security guard', () => {
  it('blocks legacy aimataihmys SA / project', () => {
    const badSa = JSON.stringify({
      client_email: 'oneq-vertex@aimataihmys-oneq-260826.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
      project_id: 'aimataihmys-oneq-260826',
    });
    expect(() => parseVertexEnvConfig({ GOOGLE_VERTEX_SA_KEY: badSa })).toThrow(/구 계정/);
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

describe('3-Tier AI Waterfall', () => {
  it('falls through Tier 1 Claude exhaustion -> Tier 2 Vertex -> Tier 3 PersonalKeyRequiredError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Your credit balance is too low' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const fakeEnv = {
      ASSETS: {} as Fetcher,
      ANTHROPIC_API_KEY: 'sk-ant-test-exhausted',
      ANTHROPIC_DEFAULT_MODEL: 'claude-sonnet-4-6',
    } as WorkerEnv;

    await expect(
      runWaterfallJson({
        env: fakeEnv,
        teacherId: null,
        feature: 'scan',
        system: 'sys',
        userPrompt: 'usr',
      }),
    ).rejects.toBeInstanceOf(PersonalKeyRequiredError);
  });

  it('succeeds on Tier 1 Claude when available', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: '{"ok":true,"msg":"ready"}' }],
          usage: { input_tokens: 12, output_tokens: 8 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const fakeEnv = {
      ASSETS: {} as Fetcher,
      ANTHROPIC_API_KEY: 'sk-ant-test-ok',
    } as WorkerEnv;

    const { data, meta } = await runWaterfallJson<{ ok: boolean }>({
      env: fakeEnv,
      teacherId: null,
      feature: 'scan',
      system: 'sys',
      userPrompt: 'usr',
    });
    expect(data.ok).toBe(true);
    expect(meta.tier).toBe(1);
    expect(meta.provider).toBe('anthropic');
  });
});

describe('배움잇다 Review Queue & Delayed 1-Week Follow-up', () => {
  it('computes deterministic priorities without AI calls', () => {
    const c = createBlankCase('m1_int');
    c.express.result = JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.express));
    c.express.result!.questions[0].studentResponse = '4/9를 뒤집어야 해요';
    c.express.result!.questions[0].supportLevel = 'unselected';
    const due = createDelayedFollowup(c.id, 'delayed_7d', '유사 문제 확인', -1);
    c.followups = [due];

    const reasons = computeReviewReasons(c);
    const codes = reasons.map((r) => r.code);
    expect(codes).toContain('source_unconfirmed');
    expect(codes).toContain('followup_due');
    expect(codes).toContain('support_unconfirmed');
    expect(codes).toContain('observation_pending');

    const clean = createBlankCase('m1_int');
    const sorted = sortCasesByReviewQueue([clean, c], 'review');
    expect(sorted[0].id).toBe(c.id);
  });
});

describe('Atimath Figure Engine & Answer Leak Guard', () => {
  it('gates and renders sample linear function graph into valid SVG', () => {
    const sampleGraph = SAMPLE_CASE_DATA.reconstructed[1];
    expect(sampleGraph.figure).toBeTruthy();
    const gated = gateFigure(sampleGraph.figure);
    expect(gated.ok).toBe(true);
    if (gated.ok) {
      const svg = sceneSvg(gated.scene);
      expect(svg).toContain('<svg');
      expect(figureRevealsAnswer(gated.spec, sampleGraph)).toBeNull();
    }
  });

  it('catches answer leak when figure caption/label reveals answer value', () => {
    const sampleGraph = SAMPLE_CASE_DATA.reconstructed[1];
    const leakyFig = JSON.parse(JSON.stringify(sampleGraph.figure));
    leakyFig.caption = '넓이는 12이다';
    const gated = gateFigure(leakyFig);
    expect(gated.ok).toBe(true);
    if (gated.ok) {
      const leak = figureRevealsAnswer(gated.spec, sampleGraph);
      expect(leak).toContain('12');
    }
  });
});

describe('Math splitting & arithmetic verification', () => {
  it('splits inline and display LaTeX cleanly', () => {
    const segs = splitMathSegments('식 $\\frac{1}{2}$와 $$x^2+1$$');
    expect(segs.map((s) => s.kind)).toEqual(['text', 'inline', 'text', 'display']);
  });

  it('flags mismatched arithmetic answer in checkExpr', () => {
    expect(verifyCalculationExpr('(-4/5)/(8/15)', '-3/2')).toBe('');
    expect(verifyCalculationExpr('(-4/5)/(8/15)', '-2/3')).toContain('정답 검산 경고');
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
