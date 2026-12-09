-- ============================================================================
-- 배움잇다 · H-STEPS 질문 영수증 — Supabase Postgres Schema & RLS Migration
-- Version: 20261209_0001
-- Policy:
--   * 교사 계정 단위 완전 격리 (RLS auth.uid() = teacher_id)
--   * 학생 실명 미수집 원칙 (student_label: 번호·별칭만)
--   * 풀이 사진 단기 보관 (7~30일 교사 설정 TTL, 기본 14일 자동 만료 대상)
--   * 3단 AI 폴백(Claude -> Vertex Gemini Neon XHigh -> 교사 개인키) 사용량 원장
--   * 읽기 전용 학생 영수증 공유 토큰(/r/:token)은 public 조회 RPC/토큰으로 제한
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. 교사 프로필 및 개인 설정 (사진 보관 기간 7~30일, 선호 모델, 암호화 개인 API 키 메타)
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

-- 2. 교사 개인 API 키 (Tier 3 BYOK — 서버에서 AES-256-GCM 암호화 후 저장, 클라이언트에 원문 미반환)
create table if not exists public.teacher_api_keys (
  teacher_id uuid not null references auth.users(id) on delete cascade,
  provider text not null check (provider in ('anthropic', 'gemini')),
  encrypted_key text not null,
  key_iv text not null,
  key_mask text not null,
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
  updated_at timestamptz not null default now()
);

create index if not exists idx_cases_teacher_updated on public.cases(teacher_id, updated_at desc);
create index if not exists idx_cases_teacher_stage on public.cases(teacher_id, current_stage) where not archived;

-- 4. 시점별 재확인 기록 (배움잇다 P1: 학습 직후 + 약 1주 후 지연 재확인 — 덮어쓰기 금지, 누적 기록)
create table if not exists public.case_followups (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references public.cases(id) on delete cascade,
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
  updated_at timestamptz not null default now()
);

create index if not exists idx_followups_teacher_due on public.case_followups(teacher_id, due_at) where completed_at is null;
create index if not exists idx_followups_case on public.case_followups(case_id, created_at desc);

-- 5. 풀이·문항 사진 단기 보관 메타데이터 (7~30일 TTL 자동 만료 + Supabase Storage 연동)
create table if not exists public.case_photos (
  id uuid primary key default gen_random_uuid(),
  case_id uuid references public.cases(id) on delete cascade,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  slot text not null check (slot in ('scan', 'express')),
  storage_path text not null unique,
  mime_type text not null default 'image/jpeg',
  byte_size integer not null check (byte_size > 0 and byte_size <= 8388608),
  retention_days integer not null default 14 check (retention_days between 7 and 30),
  expires_at timestamptz not null,
  deleted_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_case_photos_expiry on public.case_photos(expires_at) where deleted_at is null;
create index if not exists idx_case_photos_teacher on public.case_photos(teacher_id, created_at desc);

-- 6. 재구성 문항(Atimath 동형/유사/심화 + ati-figure/1 SVG 도형 명세) 보관
create table if not exists public.reconstructed_items (
  id uuid primary key default gen_random_uuid(),
  case_id uuid references public.cases(id) on delete set null,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  unit_id text,
  standard_ids text[] not null default '{}',
  difficulty text not null check (difficulty in ('same', 'similar', 'harder')),
  response_kind text not null default 'math-input' check (response_kind in ('multiple-choice', 'math-input', 'text-input', 'essay')),
  original_problem text not null default '',
  item_payload jsonb not null, -- title, conceptTag, prompt, choices, answer, hint, explanation, analysis, solutionSteps, figure
  provider_tier integer not null default 1,
  model_used text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_reconstructed_teacher on public.reconstructed_items(teacher_id, created_at desc);

-- 7. 학생용 질문 영수증 스냅샷 + QR/읽기전용 링크 공유
create table if not exists public.receipts (
  id uuid primary key default gen_random_uuid(),
  case_id uuid references public.cases(id) on delete set null,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  share_token text not null unique default encode(gen_random_bytes(16), 'hex'),
  serial_no text not null,
  stage text not null check (stage in ('scan', 'express', 'feedback', 'reflect')),
  student_label text not null default '',
  unit_label text not null default '',
  snapshot jsonb not null, -- 학생에게 안전한 필드만 저장 (교사용 정답/내부 진단 메모 제외!)
  student_checks jsonb not null default '{}'::jsonb, -- 학생 태블릿 자가 체크 상태
  share_enabled boolean not null default true,
  expires_at timestamptz not null default (now() + interval '30 days'),
  created_at timestamptz not null default now()
);

create index if not exists idx_receipts_teacher on public.receipts(teacher_id, created_at desc);
create index if not exists idx_receipts_token on public.receipts(share_token) where share_enabled = true;

-- 8. 3단 AI 폴백 사용량 원장 (운영자 Claude / Vertex 무료 크레딧 보호 + 감사 추적)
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
  error_code text,
  created_at timestamptz not null default now()
);

create index if not exists idx_ai_ledger_day_tier on public.ai_usage_ledger(budget_day, provider_tier, status);
create index if not exists idx_ai_ledger_teacher_day on public.ai_usage_ledger(teacher_id, budget_day, status);

-- ============================================================================
-- Updated-at Trigger
-- ============================================================================
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_teacher_profiles_updated on public.teacher_profiles;
create trigger trg_teacher_profiles_updated before update on public.teacher_profiles
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_cases_updated on public.cases;
create trigger trg_cases_updated before update on public.cases
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_followups_updated on public.case_followups;
create trigger trg_followups_updated before update on public.case_followups
  for each row execute function public.touch_updated_at();

-- ============================================================================
-- Row Level Security (RLS)
-- ============================================================================
alter table public.teacher_profiles enable row level security;
alter table public.teacher_api_keys enable row level security;
alter table public.cases enable row level security;
alter table public.case_followups enable row level security;
alter table public.case_photos enable row level security;
alter table public.reconstructed_items enable row level security;
alter table public.receipts enable row level security;
alter table public.ai_usage_ledger enable row level security;

-- teacher_profiles: 본인만 조회/수정
create policy "profiles_own_all" on public.teacher_profiles
  for all using (auth.uid() = id) with check (auth.uid() = id);

-- teacher_api_keys: 클라이언트 직접 조회 차단(서버 Service Role만 접근), 삭제만 본인 허용
create policy "api_keys_owner_delete" on public.teacher_api_keys
  for delete using (auth.uid() = teacher_id);

-- cases: 교사 본인 소유만 CRUD
create policy "cases_own_all" on public.cases
  for all using (auth.uid() = teacher_id) with check (auth.uid() = teacher_id);

-- case_followups: 교사 본인 소유만 CRUD
create policy "followups_own_all" on public.case_followups
  for all using (auth.uid() = teacher_id) with check (auth.uid() = teacher_id);

-- case_photos: 교사 본인 소유만 CRUD
create policy "photos_own_all" on public.case_photos
  for all using (auth.uid() = teacher_id) with check (auth.uid() = teacher_id);

-- reconstructed_items: 교사 본인 소유만 CRUD
create policy "items_own_all" on public.reconstructed_items
  for all using (auth.uid() = teacher_id) with check (auth.uid() = teacher_id);

-- receipts: 교사는 본인 영수증 전체 CRUD (공개 학생 열람은 Worker가 share_token 검증 후 반환)
create policy "receipts_own_all" on public.receipts
  for all using (auth.uid() = teacher_id) with check (auth.uid() = teacher_id);

-- ai_usage_ledger: 교사는 본인 호출 이력만 읽기 가능 (쓰기는 서버 Service Role)
create policy "ledger_own_read" on public.ai_usage_ledger
  for select using (auth.uid() = teacher_id);

-- ============================================================================
-- Supabase Storage: 비공개 풀이 사진 버킷 (7~30일 단기 보관)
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

-- Storage 경로 규칙: {teacher_id}/{case_id}/{photo_id}.jpg
create policy "photos_bucket_own_read" on storage.objects
  for select using (
    bucket_id = 'student-work-photos'
    and auth.uid()::text = (storage.foldername(name))[1]
  );

create policy "photos_bucket_own_insert" on storage.objects
  for insert with check (
    bucket_id = 'student-work-photos'
    and auth.uid()::text = (storage.foldername(name))[1]
  );

create policy "photos_bucket_own_delete" on storage.objects
  for delete using (
    bucket_id = 'student-work-photos'
    and auth.uid()::text = (storage.foldername(name))[1]
  );

-- 만료된 사진 정리용 RPC (Cloudflare Cron Trigger 또는 pg_cron에서 호출)
create or replace function public.list_expired_case_photos(batch_limit integer default 100)
returns table (id uuid, storage_path text)
language sql
security definer
set search_path = public
as $$
  select p.id, p.storage_path
  from public.case_photos p
  where p.deleted_at is null
    and p.expires_at <= now()
  order by p.expires_at asc
  limit greatest(1, least(batch_limit, 500));
$$;
