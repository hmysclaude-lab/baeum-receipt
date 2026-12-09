export interface ModelPreset {
  id: string;
  label: string;
  note: string;
}

export const CLAUDE_MODEL_PRESETS: readonly ModelPreset[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: '최고 정확도 · 기본 권장' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: '균형형 · 빠른 응답' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', note: '초경량 · 즉시 응답' },
] as const;

export const GEMINI_MODEL_PRESETS: readonly ModelPreset[] = [
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon (XHigh)', note: '심층 추론 · 기본 권장' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', note: '빠른 수학 진단' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', note: '안정형 범용 추론' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', note: '고속 경량 모델' },
] as const;

export const CLAUDE_PRESET_IDS = new Set<string>(CLAUDE_MODEL_PRESETS.map((m) => m.id));
export const GEMINI_PRESET_IDS = new Set<string>(GEMINI_MODEL_PRESETS.map((m) => m.id));

export const DEFAULT_TEACHING_LINK_URL = 'https://atimath.app';
export const DEFAULT_TEACHING_LINK_LABEL = 'ATIMATH';

/**
 * Validates that a custom T-stage teaching URL is strictly http(s) and non-empty.
 * Rejects javascript:, data:, file:, vbscript:, or malformed strings.
 */
export function sanitizeTeachingLinkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (!u.hostname) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function sanitizeTeachingLinkLabel(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_TEACHING_LINK_LABEL;
  const cleaned = raw.trim().replace(/\s+/g, ' ').slice(0, 32);
  return cleaned || DEFAULT_TEACHING_LINK_LABEL;
}
