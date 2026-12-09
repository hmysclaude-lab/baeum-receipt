-- ============================================================================
-- 배움잇다 · H-STEPS 질문 영수증 — Supabase Postgres Schema & RLS Migration
-- Version: 20261209_0001 (Hardened after Fable 5.2 XHigh Security Audit)
-- Policy:
--   * 교사 계정 단위 완전 격리 (RLS to authenticated, (select auth.uid()) = teacher_id)
--   * 학생 실명 미수집 원칙 (student_label: 번호·별칭만)
--   * 풀이 사진 단기 보관 (7~30일 교사 설정 TTL, 기본 14일 자동 만료, 서버 전용 쓰기/삭제)
--   * 3단 AI 폴백(Claude -> Vertex Gemini Neon XHigh -> 교사 개인키) 원자적 예약 원장
--   * 읽기 전용 학생 영수증 공유 토큰(/r/:token)은 서버 허용필드 필터 + 만료 강제
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. 교사 프로필 및 개인 설정 (사진 보관 기간 7~30일, 선호 모델, 영수증 일련번호)
create table if not exists public.teacher_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  display_name text,
  photo_retention_days integer not null default 14 check (photo_retention_days between 7 and 30),
  preferred_claude_model text not null default 'claude-sonnet-4-6',
  receipt_serial integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2. 교사 개인 API 키 (Tier 3 BYOK — 서버에서 HKDF+AES-256-GCM+AAD 암호화 후 저장, 클라이언트 접근 전면 차단)
create table if not exists public.teacher_api_keys (
  teacher_id uuid not null references auth.users(id) on delete cascade,
  provider text not null check (provider in ('anthropic', 'gemini')),
  encrypted_key text not null,
  key_iv text not null,
  key_mask text not null,
  key_version integer not null default 1,
  model_override text,
  updated_at timestamptz not null default now(),
  primary key (teacher_id, provider)
);

-- 3. 학생 사례 (배움잇다 Case + H-STEPS S/E/P/S 통합 단위)
create table if not exists public.cases (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  student_label text not null default '', -- 실명 금지: 번호/별칭 권장
  school_level text not null default 'middle' check (school_level in ('elementary', 'middle', 'high')),
  unit_id text,
  standard_ids text[] not null default '{}',
  type_refs text[] not null default '{}',
  current_stage text not null default 'scan' check (current_stage in ('scan', 'express', 'feedback', 'reflect')),
  evidence_version integer not null default 1,
  -- S/E/P/S 구조화 스냅샷 (원응답 인용, 도움 조건, Scan 반응 ○△✕, 진단/전략/유사문항)
  scan_state jsonb not null default '{}'::jsonb,
  express_state jsonb not null default '{}'::jsonb,
  feedback_state jsonb not null default '{}'::jsonb,
  reflect_state jsonb not null default '{}'::jsonb,
  -- 배움잇다 검토큐(Review Queue) 계산용 상태 플래그
  source_confirmed boolean not null default false,
  has_unconfirmed_support boolean not null default false,
  stale_stages text[] not null default '{}',
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint cases_id_teacher_unique unique (id, teacher_id)
);

create index if not exists idx_cases_teacher_updated on public.cases(teacher_id, updated_at desc);
create index if not exists idx_cases_teacher_stage on public.cases(teacher_id, current_stage) where not archived;

-- 4. 시점별 재확인 기록 (배움잇다 P1: 학습 직후 + 약 1주 후 지연 재확인 — 덮어쓰기 금지, 누적 기록)
create table if not exists public.case_followups (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  checkpoint text not null check (checkpoint in ('immediate', 'delayed_7d', 'custom')),
  due_at timestamptz not null,
  completed_at timestamptz,
  prompt_text text not null default '',
  student_response text not null default '',
  support_level text not null default 'unselected' check (support_level in ('unselected', 'independent', 'hint', 'worked_example', 'not_attempted')),
  observation_status text not null default 'pending' check (observation_status in ('pending', 'demonstrated', 'partial', 'needs_check', 'insufficient_evidence')),
  teacher_note text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint case_followups_case_teacher_fkey
    foreign key (case_id, teacher_id) references public.cases(id, teacher_id) on delete cascade
);

create index if not exists idx_followups_teacher_due on public.case_followups(teacher_id, due_at) where completed_at is null;
create index if not exists idx_followups_case on public.case_followups(case_id, created_at desc);

-- 5. 풀이·문항 사진 단기 보관 메타데이터 (7~30일 TTL 자동 만료 + 서버 전용 쓰기/삭제)
create table if not exists public.case_photos (
  id uuid primary key default gen_random_uuid(),
  case_id uuid,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  slot text not null check (slot in ('scan', 'express')),
  storage_path text not null unique,
  mime_type text not null default 'image/jpeg' check (mime_type in ('image/jpeg', 'image/png', 'image/webp')),
  byte_size integer not null check (byte_size > 0 and byte_size <= 8388608),
  retention_days integer not null default 14 check (retention_days between 7 and 30),
  expires_at timestamptz not null,
  purge_attempts integer not null default 0 check (purge_attempts >= 0),
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  constraint case_photos_case_teacher_fkey
    foreign key (case_id, teacher_id) references public.cases(id, teacher_id) on delete set null (case_id),
  constraint case_photos_path_shape check (
    storage_path ~ ('^' || teacher_id::text || '/([0-9a-fA-F-]{36}|scratch)/' || id::text || '\.(jpg|png|webp)$')
  )
);

create index if not exists idx_case_photos_expiry on public.case_photos(purge_attempts asc, expires_at asc) where deleted_at is null;
create index if not exists idx_case_photos_teacher on public.case_photos(teacher_id, created_at desc);

-- 5b. 계정 삭제(CASCADE) 등으로 case_photos 행이 제거될 때도 Storage 파일을 누락 없이 정리하기 위한 대기열
create table if not exists public.photo_purge_queue (
  id uuid primary key default gen_random_uuid(),
  storage_path text not null unique,
  purge_attempts integer not null default 0 check (purge_attempts >= 0),
  created_at timestamptz not null default now()
);

alter table public.photo_purge_queue enable row level security;

-- 6. 재구성 문항(Atimath 동형/유사/심화 + ati-figure/1 SVG 도형 명세) 보관
create table if not exists public.reconstructed_items (
  id uuid primary key default gen_random_uuid(),
  case_id uuid,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  unit_id text,
  standard_ids text[] not null default '{}',
  difficulty text not null check (difficulty in ('same', 'similar', 'harder')),
  response_kind text not null default 'math-input' check (response_kind in ('multiple-choice', 'math-input', 'text-input', 'essay')),
  original_problem text not null default '',
  item_payload jsonb not null, -- title, conceptTag, prompt, choices, answer, hint, explanation, analysis, solutionSteps, figure
  provider_tier integer not null default 1,
  model_used text not null default '',
  created_at timestamptz not null default now(),
  constraint reconstructed_items_case_teacher_fkey
    foreign key (case_id, teacher_id) references public.cases(id, teacher_id) on delete set null (case_id)
);

create index if not exists idx_reconstructed_teacher on public.reconstructed_items(teacher_id, created_at desc);

-- 7. 학생용 질문 영수증 스냅샷 + QR/읽기전용 링크 공유 (생성은 서버 Service Role 전용)
create table if not exists public.receipts (
  id uuid primary key default gen_random_uuid(),
  case_id uuid,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  share_token text not null unique default encode(gen_random_bytes(16), 'hex'),
  serial_no text not null,
  stage text not null check (stage in ('scan', 'express', 'feedback', 'reflect')),
  student_label text not null default '',
  unit_label text not null default '',
  snapshot jsonb not null, -- 학생에게 안전한 허용 필드만 서버에서 필터 저장 (교사용 정답/내부 진단 메모 제외!)
  student_checks jsonb not null default '{}'::jsonb, -- 학생 태블릿 자가 체크 상태
  share_enabled boolean not null default true,
  expires_at timestamptz not null default (now() + interval '30 days'),
  created_at timestamptz not null default now(),
  constraint receipts_teacher_serial_unique unique (teacher_id, serial_no),
  constraint receipts_case_teacher_fkey
    foreign key (case_id, teacher_id) references public.cases(id, teacher_id) on delete set null (case_id)
);

create index if not exists idx_receipts_teacher on public.receipts(teacher_id, created_at desc);
create index if not exists idx_receipts_token on public.receipts(share_token) where share_enabled = true;
create index if not exists idx_receipts_expiry on public.receipts(expires_at);

-- 8. 3단 AI 폴백 사용량 원장 (원자적 슬롯 예약 + 운영자 Claude / Vertex 무료 크레딧 보호)
create table if not exists public.ai_usage_ledger (
  id uuid primary key default gen_random_uuid(),
  budget_day date not null default ((now() at time zone 'Asia/Seoul')::date),
  teacher_id uuid references auth.users(id) on delete set null,
  feature text not null check (feature in ('scan', 'express', 'feedback', 'simpler_question', 'reconstruct')),
  provider_tier integer not null check (provider_tier in (1, 2, 3)),
  provider_name text not null check (provider_name in ('anthropic', 'vertex', 'byok_anthropic', 'byok_gemini')),
  model_name text not null,
  status text not null check (status in ('reserved', 'ok', 'exhausted', 'error')),
  input_tokens integer,
  output_tokens integer,
  error_code text, -- 고정 안전 코드만 저장 (외부 원문 에러 미저장)
  created_at timestamptz not null default now()
);

create index if not exists idx_ai_ledger_day_tier on public.ai_usage_ledger(budget_day, provider_tier, status, created_at);
create index if not exists idx_ai_ledger_teacher_day on public.ai_usage_ledger(teacher_id, budget_day, provider_tier, status, created_at);

-- ============================================================================
-- Triggers: updated_at & Case-deletion TTL/Share Revocation
-- ============================================================================
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_teacher_profiles_updated on public.teacher_profiles;
create trigger trg_teacher_profiles_updated before update on public.teacher_profiles
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_teacher_api_keys_updated on public.teacher_api_keys;
create trigger trg_teacher_api_keys_updated before update on public.teacher_api_keys
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_cases_updated on public.cases;
create trigger trg_cases_updated before update on public.cases
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_followups_updated on public.case_followups;
create trigger trg_followups_updated before update on public.case_followups
  for each row execute function public.touch_updated_at();

-- 사례 삭제 시 연결된 풀이 사진은 즉시 만료(Cron 정리 대상), 연결된 학생 공유 영수증은 즉시 비공개 전환
create or replace function public.on_case_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.case_photos
     set expires_at = least(expires_at, now())
   where case_id = old.id
     and deleted_at is null;
  update public.receipts
     set share_enabled = false
   where case_id = old.id;
  return old;
end;
$$;

drop trigger if exists trg_cases_on_delete on public.cases;
create trigger trg_cases_on_delete before delete on public.cases
  for each row execute function public.on_case_delete();

-- 계정 삭제(CASCADE) 등으로 미삭제 case_photos 행이 제거될 때 purge 대기열에 경로를 보존
create or replace function public.on_case_photo_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.deleted_at is null and old.storage_path is not null then
    insert into public.photo_purge_queue (storage_path)
    values (old.storage_path)
    on conflict (storage_path) do nothing;
  end if;
  return old;
end;
$$;

drop trigger if exists trg_case_photos_on_delete on public.case_photos;
create trigger trg_case_photos_on_delete before delete on public.case_photos
  for each row execute function public.on_case_photo_delete();

-- ============================================================================
-- Row Level Security (RLS) — authenticated 전용 + (select auth.uid()) 최적화
-- ============================================================================
alter table public.teacher_profiles enable row level security;
alter table public.teacher_api_keys enable row level security;
alter table public.cases enable row level security;
alter table public.case_followups enable row level security;
alter table public.case_photos enable row level security;
alter table public.reconstructed_items enable row level security;
alter table public.receipts enable row level security;
alter table public.ai_usage_ledger enable row level security;

-- teacher_profiles: 본인만 조회/수정 (receipt_serial, photo_retention_days 등 민감 필드는 Worker RPC도 지원)
drop policy if exists "profiles_own_all" on public.teacher_profiles;
create policy "profiles_own_all" on public.teacher_profiles
  for all to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

-- teacher_api_keys: 클라이언트 직접 접근 전면 차단 (서버 Service Role 전용)
drop policy if exists "api_keys_owner_delete" on public.teacher_api_keys;

-- cases: 교사 본인 소유만 CRUD
drop policy if exists "cases_own_all" on public.cases;
create policy "cases_own_all" on public.cases
  for all to authenticated
  using ((select auth.uid()) = teacher_id)
  with check ((select auth.uid()) = teacher_id);

-- case_followups: 교사 본인 소유만 CRUD
drop policy if exists "followups_own_all" on public.case_followups;
create policy "followups_own_all" on public.case_followups
  for all to authenticated
  using ((select auth.uid()) = teacher_id)
  with check ((select auth.uid()) = teacher_id);

-- case_photos: 교사는 읽기만 가능 (업로드/만료/삭제는 Worker Service Role 전용 — storage_path 변조 및 TTL 연장 차단)
drop policy if exists "photos_own_all" on public.case_photos;
drop policy if exists "photos_own_read" on public.case_photos;
create policy "photos_own_read" on public.case_photos
  for select to authenticated
  using ((select auth.uid()) = teacher_id);

-- reconstructed_items: 교사 본인 소유만 CRUD
drop policy if exists "items_own_all" on public.reconstructed_items;
create policy "items_own_all" on public.reconstructed_items
  for all to authenticated
  using ((select auth.uid()) = teacher_id)
  with check ((select auth.uid()) = teacher_id);

-- receipts: 생성은 Worker Service Role 전용(허용필드/만료/일련번호 강제). 교사는 조회·비공개전환·삭제 가능
drop policy if exists "receipts_own_all" on public.receipts;
drop policy if exists "receipts_own_read" on public.receipts;
drop policy if exists "receipts_own_update" on public.receipts;
drop policy if exists "receipts_own_delete" on public.receipts;
create policy "receipts_own_read" on public.receipts
  for select to authenticated
  using ((select auth.uid()) = teacher_id);
create policy "receipts_own_update" on public.receipts
  for update to authenticated
  using ((select auth.uid()) = teacher_id)
  with check ((select auth.uid()) = teacher_id);
create policy "receipts_own_delete" on public.receipts
  for delete to authenticated
  using ((select auth.uid()) = teacher_id);

revoke update on public.receipts from authenticated;
grant update (share_enabled) on public.receipts to authenticated;

-- ai_usage_ledger: 교사는 본인 호출 이력만 읽기 가능 (쓰기는 서버 Service Role)
drop policy if exists "ledger_own_read" on public.ai_usage_ledger;
create policy "ledger_own_read" on public.ai_usage_ledger
  for select to authenticated
  using ((select auth.uid()) = teacher_id);

-- ============================================================================
-- Supabase Storage: 비공개 풀이 사진 버킷 (7~30일 단기 보관, 서버 전용 업로드/삭제)
-- ============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'student-work-photos',
  'student-work-photos',
  false,
  8388608,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do nothing;

drop policy if exists "photos_bucket_own_read" on storage.objects;
drop policy if exists "photos_bucket_own_insert" on storage.objects;
drop policy if exists "photos_bucket_own_delete" on storage.objects;

-- 본인 폴더 읽기만 허용 (업로드/삭제는 Worker Service Role이 case_photos 메타와 원자적으로 동기화)
create policy "photos_bucket_own_read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'student-work-photos'
    and (select auth.uid())::text = (storage.foldername(name))[1]
  );

-- ============================================================================
-- Service-Role-Only RPC Functions (Public/Anon/Authenticated Execute Revoked)
-- ============================================================================

-- 1) 원자적 AI 일일 슬롯 예약 (TOCTOU 레이스 차단 + error/진행중 reserved 포함 계수 + PostgREST 1000행 절단 해소)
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
  perform pg_advisory_xact_lock(hashtextextended('ai:t:' || p_teacher::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('ai:d:' || d::text || ':' || p_tier::text, 0));

  if (
    select count(*)
      from public.ai_usage_ledger
     where budget_day = d
       and provider_tier = p_tier
       and status in ('ok', 'error', 'reserved')
  ) >= p_tier_limit
  or (
    select count(*)
      from public.ai_usage_ledger
     where budget_day = d
       and teacher_id = p_teacher
       and provider_tier in (1, 2)
       and status in ('ok', 'error', 'reserved')
  ) >= p_teacher_limit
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

-- 2) 상태판용 일일 집계 (교사 본인 사용량 + 운영자 풀 잔여 여부만 계산 — 행 수 제한 없음)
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
    (c.t1_used < p_tier1_limit) as tier1_has_headroom,
    (c.t2_used < p_tier2_limit) as tier2_has_headroom
  from counts c;
$$;

revoke execute on function public.get_ai_quota_summary(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.get_ai_quota_summary(uuid, integer, integer) to service_role;

-- 3) 만료된 사진 조회 (purge_attempts 우선 정렬 + service_role 전용)
create or replace function public.list_expired_case_photos(batch_limit integer default 100)
returns table (id uuid, storage_path text, purge_attempts integer)
language sql
security definer
set search_path = public
as $$
  select p.id, p.storage_path, p.purge_attempts
  from public.case_photos p
  where p.deleted_at is null
    and p.expires_at <= now()
  order by p.purge_attempts asc, p.expires_at asc
  limit greatest(1, least(batch_limit, 500));
$$;

revoke execute on function public.list_expired_case_photos(integer) from public, anon, authenticated;
grant execute on function public.list_expired_case_photos(integer) to service_role;

-- 4) 사진 보관 기간 변경 시 기존 미삭제 사진 만료일도 단축 적용
create or replace function public.update_teacher_photo_retention(
  p_teacher uuid,
  p_email text,
  p_days integer
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_days integer := greatest(7, least(30, p_days));
begin
  insert into public.teacher_profiles (id, email, photo_retention_days)
  values (p_teacher, p_email, v_days)
  on conflict (id) do update
    set photo_retention_days = excluded.photo_retention_days,
        email = coalesce(nullif(excluded.email, ''), public.teacher_profiles.email),
        updated_at = now();

  update public.case_photos
     set expires_at = least(expires_at, created_at + make_interval(days => v_days)),
         retention_days = least(retention_days, v_days)
   where teacher_id = p_teacher
     and deleted_at is null;

  return v_days;
end;
$$;

revoke execute on function public.update_teacher_photo_retention(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.update_teacher_photo_retention(uuid, text, integer) to service_role;

-- 5) 교사별 영수증 일련번호 원자적 발급
create or replace function public.next_teacher_receipt_serial(
  p_teacher uuid,
  p_email text,
  p_prefix text
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_seq integer;
  v_prefix text := left(regexp_replace(coalesce(p_prefix, 'R'), '[^A-Z0-9]', '', 'g'), 4);
  v_ymd text := to_char(now() at time zone 'Asia/Seoul', 'YYMMDD');
begin
  if v_prefix = '' then
    v_prefix := 'R';
  end if;

  insert into public.teacher_profiles (id, email, receipt_serial)
  values (p_teacher, p_email, 1)
  on conflict (id) do update
    set receipt_serial = public.teacher_profiles.receipt_serial + 1,
        updated_at = now()
  returning receipt_serial into v_seq;

  return v_prefix || '-' || v_ymd || '-' || lpad(v_seq::text, greatest(3, length(v_seq::text)), '0');
end;
$$;

revoke execute on function public.next_teacher_receipt_serial(uuid, text, text) from public, anon, authenticated;
grant execute on function public.next_teacher_receipt_serial(uuid, text, text) to service_role;

-- 6) 만료 후 7일 경과한 영수증 정리 (Cron 호출용, service_role 전용)
create or replace function public.purge_expired_receipts()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted integer;
begin
  delete from public.receipts
   where expires_at < now() - interval '7 days';
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke execute on function public.purge_expired_receipts() from public, anon, authenticated;
grant execute on function public.purge_expired_receipts() to service_role;
