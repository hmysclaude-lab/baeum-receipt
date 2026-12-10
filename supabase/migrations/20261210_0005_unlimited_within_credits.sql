-- ============================================================================
-- 배움잇다 · H-STEPS 질문 영수증 — Unlimited Usage Within Provider Credits
-- Version: 20261210_0005
-- Policy:
--   * 승인된 교사(마스터 승인·허용목록·마스터)는 운영자 Claude API 및 Vertex AI SA
--     실제 크레딧 한도 내에서 인위적 일일 횟수 상한 없이 사용 (p_*_limit <= 0 = 무제한)
--   * 모든 호출은 ai_usage_ledger에 계속 기록(fail-closed 감사·토큰 집계 유지)
--   * 양수 상한(> 0)을 env로 지정하면 기존 원자적 상한 보호가 그대로 작동
-- ============================================================================

create or replace function public.reserve_ai_slot(
  p_teacher uuid,
  p_feature text,
  p_tier integer,
  p_provider text,
  p_model text,
  p_tier_limit integer,
  p_teacher_limit integer
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  d date := (now() at time zone 'Asia/Seoul')::date;
  v uuid;
begin
  if p_teacher_limit > 0 then
    perform pg_advisory_xact_lock(hashtextextended('ai:t:' || p_teacher::text, 0));
  end if;
  if p_tier_limit > 0 then
    perform pg_advisory_xact_lock(hashtextextended('ai:d:' || d::text || ':' || p_tier::text, 0));
  end if;

  if (
    p_tier_limit > 0
    and (
      select count(*)
        from public.ai_usage_ledger
       where budget_day = d
         and provider_tier = p_tier
         and status in ('ok', 'error', 'reserved')
    ) >= p_tier_limit
  )
  or (
    p_teacher_limit > 0
    and (
      select count(*)
        from public.ai_usage_ledger
       where budget_day = d
         and teacher_id = p_teacher
         and provider_tier in (1, 2)
         and status in ('ok', 'error', 'reserved')
    ) >= p_teacher_limit
  )
  then
    return null;
  end if;

  insert into public.ai_usage_ledger (
    budget_day, teacher_id, feature, provider_tier, provider_name, model_name, status
  )
  values (d, p_teacher, p_feature, p_tier, p_provider, p_model, 'reserved')
  returning id into v;

  return v;
end;
$$;

revoke execute on function public.reserve_ai_slot(uuid, text, integer, text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.reserve_ai_slot(uuid, text, integer, text, text, integer, integer) to service_role;

create or replace function public.get_ai_quota_summary(
  p_teacher uuid,
  p_tier1_limit integer,
  p_tier2_limit integer
)
returns table (
  teacher_daily integer,
  tier1_has_headroom boolean,
  tier2_has_headroom boolean
)
language sql
security definer
set search_path = public
as $$
  with d as (
    select (now() at time zone 'Asia/Seoul')::date as today
  ),
  counts as (
    select
      count(*) filter (where teacher_id = p_teacher and provider_tier in (1, 2))::integer as t_used,
      count(*) filter (where provider_tier = 1)::integer as t1_used,
      count(*) filter (where provider_tier = 2)::integer as t2_used
    from public.ai_usage_ledger, d
    where budget_day = d.today
      and status in ('ok', 'error', 'reserved')
  )
  select
    c.t_used as teacher_daily,
    (p_tier1_limit <= 0 or c.t1_used < p_tier1_limit) as tier1_has_headroom,
    (p_tier2_limit <= 0 or c.t2_used < p_tier2_limit) as tier2_has_headroom
  from counts c;
$$;

revoke execute on function public.get_ai_quota_summary(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.get_ai_quota_summary(uuid, integer, integer) to service_role;
