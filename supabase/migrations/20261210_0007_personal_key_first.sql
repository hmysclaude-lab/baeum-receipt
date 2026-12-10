-- ============================================================================
-- 배움잇다 · H-STEPS 질문 영수증 — Personal API key first ("개인 키로 연결")
-- Version: 20261210_0007
-- Policy:
--   * 교사가 설정에서 켜면 공용 Claude API·Vertex AI보다 본인 개인 API 키를 먼저 호출한다.
--   * 개인 키 호출이 실패하면 공용 풀로 자동 대체한다(Worker waterfall).
--   * 저장된 개인 키가 하나도 없으면 Worker가 켜기를 거절하고, 마지막 키를 지우면 자동으로 끈다.
-- ============================================================================

alter table public.teacher_profiles add column if not exists personal_key_first boolean not null default false;
