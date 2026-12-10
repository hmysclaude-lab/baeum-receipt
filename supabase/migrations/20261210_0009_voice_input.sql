-- ============================================================================
-- 배움잇다 · H-STEPS 질문 영수증 — Voice input usage ledger (학생 응답 칸 음성 녹음·전사)
-- Version: 20261210_0009
-- Policy:
--   * 음성 입력도 다른 AI 호출처럼 ai_usage_ledger에 예약·정산한다(fail-closed 감사).
--     voice_live       : 녹음 중 Vertex AI Live 실시간 자막 세션 1회
--     voice_transcribe : 멈춘 뒤 Gemini 4 확정 전사 1회
--   * 음성 파일은 어디에도 저장하지 않는다(이 테이블에는 시각·기능·모델·성공 여부·토큰 수만).
--   * 테이블 구조·RLS·reserve_ai_slot 함수는 바꾸지 않는다. feature 체크 제약만 넓힌다.
--
-- Rollback (음성 입력을 거둘 때):
--   delete from public.ai_usage_ledger where feature in ('voice_live', 'voice_transcribe');
--   alter table public.ai_usage_ledger drop constraint if exists ai_usage_ledger_feature_check;
--   alter table public.ai_usage_ledger add constraint ai_usage_ledger_feature_check
--     check (feature in ('scan', 'express', 'feedback', 'simpler_question', 'reconstruct'));
-- ============================================================================

-- The original check was declared inline (auto-named); drop whichever check constraint covers `feature`.
do $$
declare
  c record;
begin
  for c in
    select con.conname
      from pg_constraint con
      join pg_class rel on rel.oid = con.conrelid
      join pg_namespace nsp on nsp.oid = rel.relnamespace
     where nsp.nspname = 'public'
       and rel.relname = 'ai_usage_ledger'
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%feature%'
  loop
    execute format('alter table public.ai_usage_ledger drop constraint %I', c.conname);
  end loop;
end
$$;

alter table public.ai_usage_ledger add constraint ai_usage_ledger_feature_check
  check (feature in ('scan', 'express', 'feedback', 'simpler_question', 'reconstruct', 'voice_live', 'voice_transcribe'));
