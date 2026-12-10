-- ============================================================================
-- 배움잇다 · H-STEPS 질문 영수증 — Case-scoped solution notes (문항당 노트 1개)
-- Version: 20261210_0008
-- Policy:
--   * live_scope = 'case': 같은 학생 사례의 영수증들이 문항별 노트를 공유한다(핵심 문제 1개, 재구성 문항마다 1개).
--     Worker가 사례당 실시간 방(Durable Object) 하나로 연결한다.
--   * live_scope = 'receipt' 또는 null(0008 이전 발급): 지금처럼 영수증마다 연습장.
--   * 노트 보관: 그 노트를 보여 주는 영수증 중 하나라도 공유 중·미만료면 유지, 모두 끝나면 삭제(방이 처리).
-- ============================================================================

alter table public.receipts add column if not exists live_scope text check (live_scope in ('receipt', 'case'));

create index if not exists idx_receipts_case_shared on public.receipts(case_id, created_at)
  where case_id is not null and share_enabled = true;
