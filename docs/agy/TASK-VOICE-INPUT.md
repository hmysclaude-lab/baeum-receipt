# 작업서 — 학생 응답 칸 음성 녹음·전사 (Vertex AI SA · Live 자막 + Gemini 4 확정)

작성: Claude Code(w1:p2A, "메타인지 성찰 문항 첫화면 문구") · 2026-12-10 14:50 KST. TASK-STUDENT-NOTES 작업과 병렬. **커밋·배포하지 않는다**(통합·커밋·배포는 Claude w1:p26 창에서 1회). 완료 토큰: `VOICE-INPUT-DONE`.

## 0. 확정 요구사항 (사용자 결정)

1. 교사 H-STEPS 화면에서 **학생 응답을 기록하는 칸마다 마이크 버튼**: 누르면 녹음, 다시 누르면 멈춤.
2. **녹음 중**: Vertex AI Live(`gemini-3.8-live`, us-central1)로 **실시간 자막**(학생이 잠깐 멈추면 약 1초 뒤 그 문장이 뜸).
3. **멈춘 뒤**: 녹음 전체를 **Gemini 4 Neon**(Vertex, thinking LOW)으로 다시 받아 적어 칸에 넣는다(수식은 기호로, 학생의 틀린 말은 고치지 않음). 실패하면 실시간 자막 문장을 넣는다.
4. 인증은 운영 **Vertex AI 서비스 계정**(`GOOGLE_VERTEX_SA_KEY`)만 쓴다. 개인 API 키·Claude는 쓰지 않는다.
5. 음성 파일은 **저장하지 않는다**(서버 메모리에서 전사 후 폐기). 전사문만 칸에 들어간다.

확인한 사실(2026-12-10, 이 프로젝트 SA로 실측):
- Vertex 모델 목록에 `gemini-4-live`는 **없다**(Gemini 4는 neon·hydrogen·argon·carbon). Live 최신은 `gemini-3.8-live`이고 **global 위치에서는 없음, us-central1에서 열림**.
- 시험 발화 "이 괄호 와이 더하기 구 …": 3.8 Live → "(y + 9) + y = 93 …"(계수 2 빠짐), Gemini 4 Neon LOW 7.1초 → "2(y+9)+y=93 … ∠x=180°-59°"(정확).
- Live 자막은 VAD 발화 단위로 온다(말 끝나고 약 1초). 자동 응답 끄기(수동 activity) 시 전사 자체가 오지 않아 기본 VAD를 쓰고, 모델의 짧은 음성 답("네")은 버린다.
- `gemini-4-live`가 Vertex에 생기면 `VERTEX_LIVE_MODEL` 값만 바꾸면 된다.

## 1. 파일 소유 (충돌 금지)

| 소유 | 파일 |
|---|---|
| **Claude w1:p2A (이 작업)** — 신규 | `worker/voice/*`, `worker/routes/voice.ts`, `src/lib/voice/*`, `src/components/VoiceField.tsx`, `src/styles/voice-input.css`, `tests/voice.test.ts`, `supabase/migrations/20261210_0009_voice_input.sql`, 이 문서 |
| **Claude w1:p2A** — 마이크 버튼 연결만 | `src/components/hsteps/ScanPanel.tsx`(질문별 학생 응답), `ExpressPanel.tsx`(면담·관찰 메모, 학생 답, 질문별 학생 새 응답), `ReflectPanel.tsx`(풀기 모드 서술형·단답 답안) — 지금 다른 창이 편집하지 않는 파일 |
| **공유 파일 한 줄 수정(w1:p2A가 함, 현재 깨끗한 파일)** | `worker/index.ts`(라우트 2곳 등록), `worker/env.ts`(선택 변수 4개), `worker/securityHeaders.ts`(교사 화면만 `microphone=(self)`, 학생 공개 영수증은 계속 차단), `worker/ai/vertex.ts`(`getVertexAccessToken`에 `export`만) |
| 건드리지 않음 | TASK-STUDENT-NOTES 소유 파일 전부(`worker/live/*`, `worker/routes/live.ts`·`receipts.ts`, `src/lib/api.ts`·`liveApi.ts`, `src/types/domain.ts`, 학생 영수증 화면 등), `src/lib/aiFeatureProfiles.ts`, `waterfall.ts` |

## 2. 계약

- `POST /api/voice/ticket` (교사 로그인) → `{ wsUrl, expiresAt }` — 60초짜리 입장권(기존 `worker/live/ticket.ts` 재사용, 범위 `voice-live`). 주소는 Worker 자체 호스트(re.atimath.app은 Vercel 경유라 WebSocket 불가 — 기존 실시간 메모장과 같은 방식).
- `GET /api/voice/live?ticket=…` (WebSocket) — 브라우저 → 서버: 16kHz mono PCM16 바이너리 조각, 텍스트 `{"type":"end"}`. 서버 → 브라우저: `{"type":"ready"}`, `{"type":"caption","text"}`, `{"type":"error","message"}`, `{"type":"closed"}`. 최대 90초.
- `POST /api/voice/transcribe` (교사 로그인) — `{ audio: <WAV base64, 16kHz mono PCM16, 최대 90초>, mode: 'utterance'|'answer', context?: { question?, unit? } }` → `{ text, model }`. 예상 답·정답은 보내지 않는다(받아쓰기가 정답 쪽으로 끌려가지 않게).
- 사용 기록: `ai_usage_ledger`에 `voice_live`·`voice_transcribe`(tier 2, vertex)로 예약·정산(fail-closed). **마이그레이션 0009 적용 전에는 음성 기능이 503**("음성 입력 준비 중")으로 막힌다.

## 3. 통합 시 w1:p26 요청

1. `supabase/migrations/20261210_0009_voice_input.sql`을 운영 DB에 적용(ledger feature 체크 제약에 `voice_live`, `voice_transcribe` 추가). 적용 전 배포해도 다른 기능은 영향 없음.
2. 개인정보 처리 안내(`PublicPrivacyPage.tsx`, agy B 소유)에 한 줄 추가 요청 — 문안은 5절.
3. 통합 커밋에 이 작업 파일을 넣는 것은 `VOICE-INPUT-DONE`을 받은 뒤에만.

## 4. Claude w1:p2A 결과 (2026-12-10 15:15, 기준 627112e·f881e88 위, 미커밋)

**바뀐 파일**
- 신규: `worker/voice/{config,ledger,live,transcribe}.ts`, `worker/routes/voice.ts`, `src/lib/voice/{pcm,recorder,voiceApi,useVoiceInput}.ts`, `src/components/VoiceField.tsx`, `src/styles/voice-input.css`, `tests/voice.test.ts`, `supabase/migrations/20261210_0009_voice_input.sql`
- 수정(한두 줄): `worker/index.ts`(라우트 2곳), `worker/env.ts`(선택 변수 4개), `worker/securityHeaders.ts`(교사 화면 `microphone=(self)`, 학생 공개 영수증은 `microphone=()` 유지), `worker/ai/vertex.ts`(`getVertexAccessToken` export)
- 마이크 버튼 연결: `ScanPanel.tsx`(질문별 학생 응답), `ExpressPanel.tsx`(면담·관찰 메모 / 학생 답[답만] / 질문별 학생 새 응답), `ReflectPanel.tsx`(서술형 답안 / 단답·수식 답안[답만])

**동작**
- 녹음 중 실시간 자막(gemini-3.8-live, us-central1) → 멈추면 Gemini 4 Neon(LOW)이 녹음 전체를 다시 받아 적어 칸에 넣는다(기존 글 뒤에 덧붙임, 답 칸은 바꿈). 실패하면 실시간 자막을 넣는다. 받아 적는 동안 [자막 그대로 넣기]·녹음 중 [취소].
- Gemini 4 Neon 지연 꼬리(실측 52.9/8.0/6.2/6.6초) 대비: 첫 요청이 12초 안에 안 오면 같은 요청을 하나 더 보내 먼저 온 답을 쓴다(두 번째 요청도 ledger에 별도 예약·정산, 진 쪽은 error/timeout).
- 최대 90초(`VOICE_MAX_SECONDS`, 10~120). 음성 파일은 저장하지 않음.
- 선택 변수(없어도 기본값): `VERTEX_LIVE_MODEL`(gemini-3.8-live), `VERTEX_LIVE_LOCATION`(us-central1), `VERTEX_TRANSCRIBE_MODEL`(gemini-4-neon), `VOICE_MAX_SECONDS`(90).

**검증**
- `npm run typecheck` 통과, `vitest` 132/132(음성 23개: PCM·WAV, 설정, Live 메시지, 프롬프트, 소켓 인증·출처·영수증 입장권 거부, ledger 없으면 Vertex 미호출, Blob 프레임, 헤지).
- workerd(로컬 wrangler, 실제 Vertex)에서 3문장 녹음 실시간 중계: 자막 3개(마지막은 멈춘 뒤 0.6초), 세션 정상 종료. 확정 전사 "제 생각에는 x 자리에 y+9를 넣어야 할 것 같아요. 그러면 2(y+9)+y=93이에요. 그래서 y=25예요."(10~14초), 답 칸 모드 "y=25".
- 헤드리스 Chrome + 가짜 마이크(같은 WAV): 폰 390·데스크톱 1280에서 S 4개·E 5개 마이크 버튼, 가로 넘침 0, 콘솔 오류 0. 로그인 없으면 "교사 계정으로 로그인한 뒤" 안내로 멈춤. 전체 흐름(입장권·전사를 로컬 Worker로 돌린 시험)에서 자막 6.2초부터 표시 → 멈춘 뒤 11초에 칸 채움.
- `npx astryx doctor --built` 실패 0(기존 전역 purity 경고 1개는 그대로).
- 고친 결함 2개(실측으로 발견): workerd가 바이너리 프레임을 Blob으로 넘김 → `binaryType='arraybuffer'` + 순서 보장 처리. 핸드셰이크용 8초 AbortSignal이 열린 소켓까지 끊음(1006) → 핸드셰이크에만 적용.

**배포 순서(중요)**
1. 사용자 승인 후 `supabase/migrations/20261210_0009_voice_input.sql` 운영 적용(ledger feature 체크 제약만 교체, 테이블·RLS·함수 변경 없음). **롤백**: 파일 머리 주석의 SQL(음성 행 삭제 후 예전 5개 값으로 제약 복원) — 데이터 손실은 음성 사용 기록 행뿐.
2. 그다음 Worker 배포. 0009 없이 배포하면 마이크 버튼은 보이지만 누르면 "사용 기록을 남기지 못해 시작하지 않았습니다"로 막힌다(다른 기능 영향 없음).
3. 배포 후 운영 확인: 교사 로그인 → E 단계 5번 마이크 → 자막·확정 전사, `ai_usage_ledger`에 `voice_live`·`voice_transcribe` 행.

**남은 요청**
- 개인정보 처리 안내 한 줄(5절 문안) — `PublicPrivacyPage.tsx` 소유자(agy B)에게.
- 학생 공개 영수증 화면의 음성 답안은 이번 범위 밖(공개 화면이라 마이크 차단 유지, 비용·미성년자 음성 처리 결정 필요).

## 5. 개인정보 안내 문안(제안)

> 교사가 마이크 버튼을 누른 동안의 음성은 받아쓰기를 위해 Google Cloud Vertex AI로 전송되며, 음성 파일은 서버에 저장하지 않습니다. 받아쓴 글자만 교사가 확인한 뒤 학생 기록에 남습니다. 학생 실명 대신 번호·별칭으로 불러 주세요.

## 6. 배포 결과 (2026-12-10 15:30 KST, w1:p2A — 사용자 지시로 직접 통합)

- 커밋 `4ddf782`(main 푸시). 운영 DB 마이그레이션 0009 적용(Management API `database/query`): `ai_usage_ledger_feature_check`가 7개 값(`voice_live`, `voice_transcribe` 추가)으로 하나만 남음을 확인.
- `XDG_CONFIG_HOME=$HOME/.config ./scripts/deploy-prod.sh --deploy` 통과(typecheck, vitest 132/132, build, workerd 보안 11/11, strict-CSP E2E) → Worker 버전 `ea4e0bf4-d833-4976-bc6c-dd4438dbf6a6`.
- 운영 확인(로그인 없이 가능한 범위): 교사 화면 `Permissions-Policy: microphone=(self)`(workers.dev·re.atimath.app), 학생 영수증 `/r/<32hex>`·`/<6자>`는 `microphone=()`. `/api/voice/ticket`·`/transcribe` 무인증 401, `/api/voice/live` 업그레이드 없음 426·잘못된 입장권 401·외부 출처 403, `/api/health` 정상.
- 미확인: 교사 로그인 상태의 운영 녹음→자막→확정 전사 실사용(로그인 세션 필요). 로컬 workerd+실제 Vertex와 헤드리스 Chrome 가짜 마이크로는 전체 흐름 확인함(4절).
