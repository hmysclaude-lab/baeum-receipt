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

export const SAFE_MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function isSafeModelName(raw: unknown): raw is string {
  return typeof raw === 'string' && SAFE_MODEL_NAME_RE.test(raw) && !raw.includes('..');
}

/**
 * Validates that a custom T-stage teaching URL is strictly https:// (or http:// on localhost only),
 * has no embedded userinfo credentials, and stays <= 500 chars AFTER URL normalization.
 */
export function sanitizeTeachingLinkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return null;
  try {
    const u = new URL(trimmed);
    const isLocalhost = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalhost)) return null;
    if (!u.hostname) return null;
    if (u.username || u.password) return null;
    const normalized = u.toString();
    if (normalized.length > 500) return null;
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Strips control, format/bidi spoofing, private-use, and lone-surrogate characters,
 * collapses whitespace, and slices by Unicode code points (max 32) so Postgres TEXT/JSON never fails.
 */
export function sanitizeTeachingLinkLabel(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_TEACHING_LINK_LABEL;
  const stripped = raw
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const cleaned = Array.from(stripped).slice(0, 32).join('').trim();
  return cleaned || DEFAULT_TEACHING_LINK_LABEL;
}
