/**
 * Recommended models for teacher personal API keys (settings → 개인 API 키). Teachers may also type any model id;
 * the server checks the key + model with a test call before saving.
 */
export interface PersonalModelPreset {
  id: string;
  label: string;
  note: string;
}

export const PERSONAL_CLAUDE_MODELS: readonly PersonalModelPreset[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: '가장 정확 · 기본 권장' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: '빠른 응답 · 비용 약 절반' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: '가장 빠름 · 가장 저렴' },
] as const;

/** Google AI Studio (generativelanguage API) model ids. */
export const PERSONAL_GEMINI_MODELS: readonly PersonalModelPreset[] = [
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', note: '심층 추론' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', note: '빠른 수학 추론' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', note: '이전 세대 · 기존 기본값' },
] as const;

/** Model used when a personal key has no model chosen. Claude follows the account's Claude model setting. */
export const PERSONAL_GEMINI_DEFAULT_MODEL = 'gemini-2.5-pro';
