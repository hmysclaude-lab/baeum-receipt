-- ============================================================================
-- 배움잇다 · H-STEPS 질문 영수증 — Live Solution Pads (학생 풀이 메모장 + 교사 동시필기)
-- Version: 20261210_0006
-- Policy:
--   * 영수증 발급 시 교사가 메모장을 켠 경우에만(memo_enabled) 학생 풀이를 받는다. 기존 영수증은 꺼짐.
--   * 정답 키(answer_key)는 서버 채점 전용. 학생용 공개 API는 이 열을 절대 선택하지 않는다.
--   * 풀이(receipt_solutions)는 영수증과 함께 삭제(on delete cascade). 공유 중지·만료 시
--     Worker가 즉시/야간 크론으로 삭제한다(보관 = 영수증 기한).
--   * 실시간 편집의 원본은 Cloudflare Durable Object(ReceiptRoom). 이 테이블은 교사 제출함 목록과
--     장애 복구를 위한 요약·현재 필기 사본이다(서비스 롤 전용, RLS 정책 없음).
-- ============================================================================

alter table public.receipts add column if not exists memo_enabled boolean not null default false;
alter table public.receipts add column if not exists reveal_answers boolean not null default false;
alter table public.receipts add column if not exists answer_key jsonb;

alter table public.teacher_profiles add column if not exists reveal_answers_default boolean not null default false;

create table if not exists public.receipt_solutions (
  receipt_id uuid not null references public.receipts(id) on delete cascade,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  item_key text not null check (item_key in ('problem', 'reconstructed')),
  strokes jsonb not null default '[]'::jsonb,
  pages smallint not null default 1 check (pages between 1 and 20),
  answer jsonb,
  result jsonb,
  teacher_verdict text check (teacher_verdict in ('correct', 'wrong')),
  submitted_at timestamptz,
  submit_count integer not null default 0 check (submit_count >= 0),
  stroke_count integer not null default 0 check (stroke_count >= 0),
  last_student_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (receipt_id, item_key)
);

create index if not exists idx_receipt_solutions_teacher on public.receipt_solutions(teacher_id, updated_at desc);

-- Service role only (Worker). No anon/authenticated policies on purpose.
alter table public.receipt_solutions enable row level security;

create index if not exists idx_receipts_teacher_memo on public.receipts(teacher_id, created_at desc) where memo_enabled = true;
