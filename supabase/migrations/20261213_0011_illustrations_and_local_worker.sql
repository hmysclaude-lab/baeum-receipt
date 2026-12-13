-- ============================================================================
-- Migration 0011: CSAT-style exam illustrations & Mac mini local worker queue
--
-- 1) Private Storage bucket `item-illustrations` + metadata table `item_illustrations`
--    (teacher-owned, served through Worker auth route or token-verified public receipt route).
-- 2) `baeum_local_workers` + `baeum_local_jobs` + atomic `claim_baeum_local_job` RPC
--    so the Mac mini full-pipeline worker (GPT Image 2 + g3A_11i style reference + blind verify)
--    runs first when online, with automatic 15-second fallback to cloud Worker + Vertex Gemini Image.
-- ============================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'item-illustrations',
  'item-illustrations',
  false,
  2097152,
  array['image/png', 'image/webp', 'image/jpeg']
)
on conflict (id) do update
set
  public = false,
  file_size_limit = 2097152,
  allowed_mime_types = array['image/png', 'image/webp', 'image/jpeg'];

create table if not exists public.item_illustrations (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references auth.users(id) on delete cascade,
  case_id uuid references public.cases(id) on delete set null,
  storage_path text not null unique,
  mime_type text not null check (mime_type in ('image/png', 'image/webp', 'image/jpeg')),
  byte_size integer not null check (byte_size > 0 and byte_size <= 2097152),
  width integer not null check (width between 64 and 4096),
  height integer not null check (height between 64 and 4096),
  alt text not null default '' check (char_length(alt) <= 400),
  prompt text not null default '' check (char_length(prompt) <= 4000),
  source text not null default 'vertex-gemini-image'
    check (source in ('local-gpt-image-2', 'vertex-gemini-image', 'byok-gemini-image')),
  created_at timestamptz not null default now()
);

create index if not exists idx_item_illustrations_teacher
  on public.item_illustrations(teacher_id, created_at desc);

create index if not exists idx_item_illustrations_case
  on public.item_illustrations(case_id)
  where case_id is not null;

alter table public.item_illustrations enable row level security;

drop policy if exists "item_illustrations_own_select" on public.item_illustrations;
create policy "item_illustrations_own_select"
  on public.item_illustrations
  for select
  using (auth.uid() = teacher_id);

drop policy if exists "item_illustrations_own_delete" on public.item_illustrations;
create policy "item_illustrations_own_delete"
  on public.item_illustrations
  for delete
  using (auth.uid() = teacher_id);

-- Local Mac mini worker registry (service_role only via Worker)
create table if not exists public.baeum_local_workers (
  worker_id text primary key check (char_length(worker_id) between 1 and 80),
  version text not null default '' check (char_length(version) <= 80),
  capabilities jsonb not null default '{}'::jsonb,
  status text not null default 'online' check (status in ('online', 'paused', 'offline')),
  paused_until timestamptz,
  last_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.baeum_local_workers enable row level security;

-- Local Mac mini full-pipeline job queue (service_role only via Worker)
create table if not exists public.baeum_local_jobs (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('reconstruct', 'revise-item', 'redraw-figure')),
  status text not null default 'queued'
    check (status in ('queued', 'claimed', 'completed', 'failed', 'cancelled')),
  payload jsonb not null,
  result jsonb,
  error_code text check (error_code is null or char_length(error_code) <= 120),
  error_message text check (error_message is null or char_length(error_message) <= 600),
  worker_id text references public.baeum_local_workers(worker_id) on delete set null,
  lease_token uuid,
  lease_expires_at timestamptz,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  completed_at timestamptz
);

create index if not exists idx_baeum_local_jobs_queue
  on public.baeum_local_jobs(status, created_at asc)
  where status in ('queued', 'claimed');

create index if not exists idx_baeum_local_jobs_teacher
  on public.baeum_local_jobs(teacher_id, created_at desc);

alter table public.baeum_local_jobs enable row level security;

-- Atomic heartbeat + stale-lease cleanup + next-job claim for Mac mini worker
create or replace function public.claim_baeum_local_job(
  p_worker_id text,
  p_version text default '',
  p_capabilities jsonb default '{}'::jsonb,
  p_lease_seconds integer default 300
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease_secs integer := greatest(30, least(600, coalesce(p_lease_seconds, 300)));
  v_now timestamptz := now();
  v_job public.baeum_local_jobs%rowtype;
begin
  if p_worker_id is null or char_length(trim(p_worker_id)) = 0 or char_length(p_worker_id) > 80 then
    raise exception 'invalid worker_id';
  end if;

  insert into public.baeum_local_workers (worker_id, version, capabilities, status, paused_until, last_seen_at, updated_at)
  values (p_worker_id, coalesce(left(p_version, 80), ''), coalesce(p_capabilities, '{}'::jsonb), 'online', null, v_now, v_now)
  on conflict (worker_id) do update
  set
    version = excluded.version,
    capabilities = excluded.capabilities,
    status = 'online',
    paused_until = null,
    last_seen_at = v_now,
    updated_at = v_now;

  -- Expire abandoned claims so callers fall back to cloud cleanly
  update public.baeum_local_jobs
  set
    status = 'failed',
    error_code = 'lease-expired',
    error_message = '로컬 작업기 처리 시간이 초과되었습니다.',
    completed_at = v_now
  where status = 'claimed'
    and lease_expires_at is not null
    and lease_expires_at < v_now;

  -- Cancel orphaned queued items older than 2 minutes (caller already fell back after 15s)
  update public.baeum_local_jobs
  set
    status = 'cancelled',
    error_code = 'stale-queue',
    completed_at = v_now
  where status = 'queued'
    and created_at < v_now - interval '2 minutes';

  select *
  into v_job
  from public.baeum_local_jobs
  where status = 'queued'
  order by created_at asc
  limit 1
  for update skip locked;

  if not found then
    return jsonb_build_object('enabled', true, 'job', null);
  end if;

  update public.baeum_local_jobs
  set
    status = 'claimed',
    worker_id = p_worker_id,
    lease_token = gen_random_uuid(),
    claimed_at = v_now,
    lease_expires_at = v_now + make_interval(secs => v_lease_secs)
  where id = v_job.id
  returning * into v_job;

  return jsonb_build_object(
    'enabled', true,
    'job', jsonb_build_object(
      'id', v_job.id,
      'teacherId', v_job.teacher_id,
      'kind', v_job.kind,
      'payload', v_job.payload,
      'leaseToken', v_job.lease_token,
      'leaseSeconds', v_lease_secs,
      'createdAt', v_job.created_at
    )
  );
end;
$$;

revoke execute on function public.claim_baeum_local_job(text, text, jsonb, integer) from public, anon, authenticated;
grant execute on function public.claim_baeum_local_job(text, text, jsonb, integer) to service_role;

-- Cleanup helper for Cron: removes completed/failed/cancelled local jobs older than 7 days
create or replace function public.purge_old_baeum_local_jobs()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted integer := 0;
begin
  delete from public.baeum_local_jobs
  where created_at < now() - interval '7 days';
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke execute on function public.purge_old_baeum_local_jobs() from public, anon, authenticated;
grant execute on function public.purge_old_baeum_local_jobs() to service_role;
