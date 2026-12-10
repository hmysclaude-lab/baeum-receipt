import { intEnv, type WorkerEnv } from '../env.ts';
import { parseVertexEnvConfig, type ParsedVertexConfig } from '../ai/vertex.ts';
import { VOICE_MAX_SECONDS_DEFAULT } from '../../src/lib/voice/pcm.ts';

/**
 * Voice input runs only on the operator's Vertex AI service account (never a personal key, never Claude):
 * - live captions: a Vertex Live model while the teacher records (`VERTEX_LIVE_MODEL`, regional only);
 * - final transcript: a Gemini 4 model over the whole recording (`VERTEX_TRANSCRIBE_MODEL`).
 *
 * Measured 2026-12-10 on this project: `gemini-4-live` does not exist on Vertex; `gemini-3.8-live` opens in
 * us-central1 (not in `global`). Switch `VERTEX_LIVE_MODEL` once a Gemini 4 Live model ships.
 */
export const DEFAULT_VOICE_LIVE_MODEL = 'gemini-3.8-live';
export const DEFAULT_VOICE_LIVE_LOCATION = 'us-central1';
export const DEFAULT_VOICE_TRANSCRIBE_MODEL = 'gemini-4-neon';

const MODEL_RE = /^[a-z0-9][a-z0-9.-]{1,62}$/;
const LOCATION_RE = /^(global|[a-z]+-[a-z]+[0-9]+)$/;

export interface VoiceConfig {
  vertex: ParsedVertexConfig;
  liveModel: string;
  liveLocation: string;
  transcribeModel: string;
  transcribeLocation: string;
  maxSeconds: number;
}

export class VoiceConfigError extends Error {
  override readonly name = 'VoiceConfigError';
}

function pick(value: string | undefined, fallback: string, re: RegExp, what: string): string {
  const v = (value || '').trim() || fallback;
  if (!re.test(v)) throw new VoiceConfigError(`${what} 값을 확인하세요.`);
  return v;
}

/** Null when no Vertex service account is configured; throws VoiceConfigError on a malformed value. */
export function parseVoiceConfig(env: WorkerEnv): VoiceConfig | null {
  let vertex: ParsedVertexConfig | null;
  try {
    vertex = parseVertexEnvConfig(env);
  } catch (err) {
    throw new VoiceConfigError(err instanceof Error ? err.message : 'Vertex AI 설정을 확인하세요.');
  }
  if (!vertex) return null;
  return {
    vertex,
    liveModel: pick(env.VERTEX_LIVE_MODEL, DEFAULT_VOICE_LIVE_MODEL, MODEL_RE, 'VERTEX_LIVE_MODEL'),
    liveLocation: pick(env.VERTEX_LIVE_LOCATION, DEFAULT_VOICE_LIVE_LOCATION, LOCATION_RE, 'VERTEX_LIVE_LOCATION'),
    transcribeModel: pick(env.VERTEX_TRANSCRIBE_MODEL, DEFAULT_VOICE_TRANSCRIBE_MODEL, MODEL_RE, 'VERTEX_TRANSCRIBE_MODEL'),
    transcribeLocation: pick(vertex.location, 'global', LOCATION_RE, 'VERTEX_LOCATION'),
    maxSeconds: intEnv(env.VOICE_MAX_SECONDS, VOICE_MAX_SECONDS_DEFAULT, 10, 120),
  };
}

export function vertexHost(location: string): string {
  return location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
}

export function publisherModelPath(project: string, location: string, model: string): string {
  return `projects/${project}/locations/${location}/publishers/google/models/${model}`;
}
