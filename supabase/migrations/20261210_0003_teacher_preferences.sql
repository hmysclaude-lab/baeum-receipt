-- Forward migration: Per-account AI provider/model preferences & H-STEPS T-stage custom link
ALTER TABLE public.teacher_profiles
  ADD COLUMN IF NOT EXISTS preferred_provider TEXT NOT NULL DEFAULT 'auto'
    CHECK (preferred_provider IN ('auto', 'anthropic', 'gemini')),
  ADD COLUMN IF NOT EXISTS preferred_claude_model TEXT,
  ADD COLUMN IF NOT EXISTS preferred_gemini_model TEXT,
  ADD COLUMN IF NOT EXISTS allow_fallback BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS teaching_link_url TEXT NOT NULL DEFAULT 'https://atimath.app',
  ADD COLUMN IF NOT EXISTS teaching_link_label TEXT NOT NULL DEFAULT 'ATIMATH';

COMMENT ON COLUMN public.teacher_profiles.preferred_provider IS 'Approved teacher AI provider preference: auto | anthropic | gemini';
COMMENT ON COLUMN public.teacher_profiles.preferred_claude_model IS 'Optional Claude model preset or master custom model ID';
COMMENT ON COLUMN public.teacher_profiles.preferred_gemini_model IS 'Optional Vertex Gemini model preset or master custom model ID';
COMMENT ON COLUMN public.teacher_profiles.allow_fallback IS 'Whether to fall back to the other provider tier if preferred tier fails or exhausts quota';
COMMENT ON COLUMN public.teacher_profiles.teaching_link_url IS 'Per-account custom URL opened when clicking H-STEPS T (Teaching) stage';
COMMENT ON COLUMN public.teacher_profiles.teaching_link_label IS 'Display label for the custom H-STEPS T (Teaching) stage link';
