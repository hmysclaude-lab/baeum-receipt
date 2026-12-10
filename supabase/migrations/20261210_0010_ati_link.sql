-- ============================================================================
-- 배움잇다 · H-STEPS 질문 영수증 — ATIMATH 탐구 연동 (영수증의 「ati」 버튼)
-- Version: 20261210_0010
-- Policy (docs/integration/ATI-BAEUM-LINK-v1.md):
--   * 교사가 설정에서 ATIMATH 연동을 켜고, 영수증을 발급할 때 「ATIMATH 탐구로 풀기」를 켠 경우에만
--     (receipts.ati_enabled) 그 문항을 ATIMATH 수업으로 만든다. 기존 영수증은 꺼짐.
--   * 학생 사례당 링크 1개(ati_links.case_id), 사례 없는 영수증은 영수증당 1개(receipt_id). 닫힌 링크는 기록으로
--     남고, 같은 사례에 새 영수증이 발급되면 새 링크를 만든다(열린 링크는 단위마다 하나).
--   * 교사의 연동 키와 학생 입장 토큰은 Worker가 AES-256-GCM으로 암호화해 저장한다(평문 저장 금지).
--     정답 키는 이 연동으로 밖에 나가지 않는다.
--   * 서비스 롤 전용(Worker). anon/authenticated 정책 없음.
-- ============================================================================

alter table public.receipts add column if not exists ati_enabled boolean not null default false;

create table if not exists public.teacher_ati_settings (
  teacher_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default false,
  default_on boolean not null default false,
  link_key_sealed text,
  link_key_mask text,
  consent_version text,
  consent_at timestamptz,
  account_label text,
  checked_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.ati_links (
  id uuid primary key,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  case_id uuid references public.cases(id) on delete set null,
  receipt_id uuid references public.receipts(id) on delete set null,
  status text not null default 'pending' check (status in ('pending', 'active', 'closed')),
  student_token_sealed text not null,
  am_run_id text,
  am_participant_id text,
  entry_url text,
  dashboard_url text,
  slides jsonb not null default '{}'::jsonb,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists ati_links_open_case on public.ati_links(case_id)
  where case_id is not null and status <> 'closed';
create unique index if not exists ati_links_open_receipt on public.ati_links(receipt_id)
  where receipt_id is not null and status <> 'closed';
create index if not exists idx_ati_links_teacher on public.ati_links(teacher_id, updated_at desc);
create index if not exists idx_receipts_ati on public.receipts(case_id, created_at)
  where ati_enabled = true and share_enabled = true;

drop trigger if exists trg_teacher_ati_settings_updated on public.teacher_ati_settings;
create trigger trg_teacher_ati_settings_updated before update on public.teacher_ati_settings
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_ati_links_updated on public.ati_links;
create trigger trg_ati_links_updated before update on public.ati_links
  for each row execute function public.touch_updated_at();

alter table public.teacher_ati_settings enable row level security;
alter table public.ati_links enable row level security;
