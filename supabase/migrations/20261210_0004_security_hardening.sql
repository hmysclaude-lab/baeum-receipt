-- Forward migration: Security hardening constraints & cron poison-row guard
-- 1) Allow preferred_claude_model to be NULL ("use server default"), matching settings.ts / waterfall.ts
ALTER TABLE public.teacher_profiles
  ALTER COLUMN preferred_claude_model DROP NOT NULL,
  ALTER COLUMN preferred_claude_model DROP DEFAULT;

-- 2) Enforce safe model identifier & URL/label constraints at DB level (defense-in-depth behind Worker validation)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'teacher_profiles_claude_model_chk'
  ) THEN
    ALTER TABLE public.teacher_profiles
      ADD CONSTRAINT teacher_profiles_claude_model_chk
      CHECK (
        preferred_claude_model IS NULL
        OR (preferred_claude_model ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' AND position('..' in preferred_claude_model) = 0)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'teacher_profiles_gemini_model_chk'
  ) THEN
    ALTER TABLE public.teacher_profiles
      ADD CONSTRAINT teacher_profiles_gemini_model_chk
      CHECK (
        preferred_gemini_model IS NULL
        OR (preferred_gemini_model ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' AND position('..' in preferred_gemini_model) = 0)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'teacher_profiles_teaching_url_chk'
  ) THEN
    ALTER TABLE public.teacher_profiles
      ADD CONSTRAINT teacher_profiles_teaching_url_chk
      CHECK (
        length(teaching_link_url) BETWEEN 8 AND 500
        AND (
          teaching_link_url ~ '^https://[^/@\s]+'
          OR teaching_link_url ~ '^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/|$)'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'teacher_profiles_teaching_label_chk'
  ) THEN
    ALTER TABLE public.teacher_profiles
      ADD CONSTRAINT teacher_profiles_teaching_label_chk
      CHECK (char_length(teaching_link_label) BETWEEN 1 AND 32);
  END IF;
END $$;

-- 3) Skip permanently failing photo rows (purge_attempts >= 5) so poison rows never starve the daily cron cleanup
CREATE OR REPLACE FUNCTION public.list_expired_case_photos(batch_limit integer DEFAULT 100)
RETURNS TABLE (id uuid, storage_path text, purge_attempts integer)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p.id, p.storage_path, p.purge_attempts
  FROM public.case_photos p
  WHERE p.deleted_at IS NULL
    AND p.expires_at <= now()
    AND p.purge_attempts < 5
  ORDER BY p.purge_attempts ASC, p.expires_at ASC
  LIMIT GREATEST(1, LEAST(batch_limit, 500));
$$;

REVOKE EXECUTE ON FUNCTION public.list_expired_case_photos(integer) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_expired_case_photos(integer) TO service_role;
