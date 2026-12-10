import type { AiFeature } from '../types/domain.ts';

/**
 * Per-feature AI latency profiles, shared by the Worker (provider calls) and the client (request timeout).
 *
 * Measured 2026-12-10 on the S-stage scan prompt with a geometry photo (circle, arc ratio; 6,250 input tokens):
 *   Claude Opus 5.5  effort default(medium)  25.5–28.9 s, 3,017–3,410 output tokens (thinking included)
 *   Claude Opus 5.5  effort low              19.4–19.7 s, 2,267–2,269 output tokens, same correct 1:3 answer
 *   Gemini 4 Neon    thinking XHIGH          164.7 s, then MAX_TOKENS at 16,384 (no result)
 *   Gemini 4 Neon    thinking HIGH / MEDIUM / LOW      92.4 s / 56.4 s / 23.7 s, valid JSON, 4 questions
 *   Gemini 4 Hydrogen thinking HIGH / MEDIUM / LOW  55.9 s / 31.9 s / 12.9 s
 * Claude Opus 5.5 always thinks (thinking cannot be disabled); effort is the only depth control and its API default is
 * `medium`. Gemini XHIGH is far too slow for an interactive screen, so every feature pins its own level here.
 */

export type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type VertexThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';

export interface AiFeatureProfile {
  /** `output_config.effort` for Claude models that accept it. */
  claudeEffort: ClaudeEffort;
  /** Upper bound for Vertex Gemini `thinkingConfig.thinkingLevel` (VERTEX_THINKING_LEVEL can only lower it). */
  vertexThinkingLevel: VertexThinkingLevel;
  /** Wall-clock budget for the whole operator waterfall (tier 1 + tier 2 + tier 3). */
  totalBudgetMs: number;
  /** Cap for one provider attempt, so a slow first provider leaves time for the fallback. */
  attemptTimeoutMs: number;
  /** An attempt is skipped when less than this remains (it could not finish anyway). */
  minAttemptMs: number;
}

export const AI_FEATURE_PROFILES: Readonly<Record<AiFeature, AiFeatureProfile>> = {
  // S stage: read the problem photo, list prerequisite concepts, draft 4 check questions.
  scan: {
    claudeEffort: 'low',
    vertexThinkingLevel: 'LOW',
    totalBudgetMs: 150_000,
    attemptTimeoutMs: 75_000,
    minAttemptMs: 30_000,
  },
  // One easier question under an existing one: short output.
  simpler_question: {
    claudeEffort: 'low',
    vertexThinkingLevel: 'LOW',
    totalBudgetMs: 90_000,
    attemptTimeoutMs: 45_000,
    minAttemptMs: 20_000,
  },
  // Receipt feedback text from an already-diagnosed case.
  feedback: {
    claudeEffort: 'low',
    vertexThinkingLevel: 'LOW',
    totalBudgetMs: 120_000,
    attemptTimeoutMs: 60_000,
    minAttemptMs: 25_000,
  },
  // E stage: transcribe handwriting and diagnose the error line — accuracy-sensitive, keep medium.
  express: {
    claudeEffort: 'medium',
    vertexThinkingLevel: 'MEDIUM',
    totalBudgetMs: 200_000,
    attemptTimeoutMs: 100_000,
    minAttemptMs: 45_000,
  },
  // Variant problem + figure authoring with server-side verification — accuracy-sensitive, keep medium.
  reconstruct: {
    claudeEffort: 'medium',
    vertexThinkingLevel: 'MEDIUM',
    totalBudgetMs: 200_000,
    attemptTimeoutMs: 100_000,
    minAttemptMs: 45_000,
  },
};

/** Worker overhead around the provider calls: auth, profile/key reads, ledger reserve/settle, body upload. */
const CLIENT_OVERHEAD_MS = 25_000;

export function getAiFeatureProfile(feature: AiFeature): AiFeatureProfile {
  return AI_FEATURE_PROFILES[feature] ?? AI_FEATURE_PROFILES.scan;
}

/** How long the browser should wait for `/api/ai/<feature>` before aborting with a timeout message. */
export function clientAiTimeoutMs(feature: AiFeature): number {
  return getAiFeatureProfile(feature).totalBudgetMs + CLIENT_OVERHEAD_MS;
}

const THINKING_ORDER: readonly VertexThinkingLevel[] = ['LOW', 'MEDIUM', 'HIGH', 'XHIGH'];

/**
 * Lower of the feature level and the operator ceiling (`VERTEX_THINKING_LEVEL`).
 * An unknown or empty ceiling leaves the feature level unchanged.
 */
export function resolveVertexThinkingLevel(
  featureLevel: VertexThinkingLevel,
  ceiling?: string | null,
): VertexThinkingLevel {
  const ceil = THINKING_ORDER.indexOf(String(ceiling || '').trim().toUpperCase() as VertexThinkingLevel);
  const want = THINKING_ORDER.indexOf(featureLevel);
  if (ceil < 0) return featureLevel;
  return THINKING_ORDER[Math.min(ceil, want)];
}

/**
 * Models that reject `output_config.effort` (Claude 3.x, Opus 4.0/4.1, Sonnet 4.0/4.5, Haiku 4.5).
 * Everything newer (Opus 4.5+, Sonnet 4.6+/5/5.5, Haiku 5.5, Fable/Mythos) accepts it.
 */
const NO_EFFORT_MODEL_RE = /^claude-(?:3|instant|2)|^claude-(?:opus-4-[01]|opus-4-(?:2025)|sonnet-4-(?:[05]|2025)|haiku-4)/;

export function modelAcceptsEffort(model: string): boolean {
  const m = String(model || '').trim().toLowerCase();
  if (!m.startsWith('claude-')) return false;
  if (NO_EFFORT_MODEL_RE.test(m)) return false;
  // Opus 4.5 accepts only low/medium/high; callers only send low/medium from the profiles above.
  return true;
}
