-- Forward migration: switch default preferred Claude model to claude-opus-5-5
-- Applied live to ulalbgywprzdsiqmffvj on 2026-12-09.
alter table public.teacher_profiles
  alter column preferred_claude_model set default 'claude-opus-5-5';

update public.teacher_profiles
  set preferred_claude_model = 'claude-opus-5-5',
      updated_at = now()
  where preferred_claude_model = 'claude-sonnet-4-6';
