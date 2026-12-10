# 작업서 — 영수증 학생 풀이 메모장 + 교사 실시간 동시필기 (Claude · agy · Codex 병렬)

작성: Claude Code(w1:p26) · 2026-12-10 11:20 KST. 기준 커밋 `9dfe9d0`. 중간 확인 없이 끝까지 진행한다.

## 0. 확정 요구사항 (사용자 grill 결과)

1. 학생 영수증(`/<6자리코드>`)의 **풀이 문항**(핵심 문제 `problemText`, R단계 재구성 문항 `reconstructedItem`)마다 메모장 1개. 확인 질문은 지금처럼 체크만.
2. 1인 1링크(링크 = 학생 1명, 로그인 없음).
3. **자동 저장 + [제출]**. 제출 후에도 수정·재제출 가능(제출 횟수 표시).
4. **양방향 실시간 동시필기**(Cloudflare Durable Objects). 교사 필기는 다른 색. **교사는 모든 필기를 지우기·옮기기 가능, 학생은 자기 필기만.**
5. 교사는 **리플레이**(쓴 순서대로 재생, 지운 획도 기록에 남음)로 풀이 과정을 본다.
6. 교사 화면: **제출함 탭** + **사례 화면의 영수증 목록에서 [학생 풀이 보기]**.
7. 보관: 영수증 기한과 같음. 공유를 끄거나 영수증이 만료되면 풀이도 삭제.
8. 교사가 보고 있으면 학생 화면에 **"선생님이 함께 보고 있어요" + 교사 포인터**. 교사 화면에는 학생 접속·작성 중 표시.
9. **답 입력**(선택지 고르기·단답) 후 제출 → 서버 채점, 결과는 교사만. 단, **설정의 "학생에게 정답 바로 공개"**(기본 꺼짐)를 켜면 학생도 제출 직후 ○/✕와 정답을 본다. 이 값은 **설정 기본값 + 발급 시 영수증별 변경 + 제출함에서 변경**.
10. 메모장은 **발급 시 선택(기본 켜짐)**. 기존 영수증은 영향 없음(꺼짐).
11. 종이: **세로로 늘어나는 종이([종이 추가])** + 기존 **전체화면 버튼 유지**.
12. 검증 후 운영 DB 마이그레이션·커밋·푸시·배포까지 (배포는 Claude 창에서 1회).

## 1. 파일 소유 (충돌 금지)

| 소유 | 파일 |
|---|---|
| **Claude** | `src/lib/live/*`(protocol·reducer·replay·liveClient·useLiveSolution·answerKey), `src/lib/liveApi.ts`, `worker/live/*`, `worker/routes/live.ts`, `worker/routes/receipts.ts`, `worker/routes/settings.ts`, `worker/index.ts`, `worker/env.ts`, `worker/securityHeaders.ts`, `wrangler.jsonc`, `supabase/migrations/20261210_0006_*`, `src/lib/api.ts`의 `issueShareableReceipt`·`fetchPublicReceipt`·설정 타입, `src/types/domain.ts`, `tests/live*.test.ts` |
| **agy** | `src/components/PublicReceiptPage.tsx`, `src/components/hsteps/VariantScratchpadCanvas.tsx`, `src/lib/scratchpad/*`, `src/components/ReceiptModal.tsx`, `src/components/SettingsView.tsx`, 신규 `src/components/live/*`(제출함·교사 실시간 화면·리플레이 플레이어), `src/App.tsx`(탭·라우팅 연결), `src/styles/*` |
| **Codex** | 신규 `scripts/verify-live-e2e.mjs`, `tests/e2e/*`(있다면), 검증 보고서 `docs/agy/LIVE-E2E-REPORT.md` |

다른 소유자의 파일이 필요하면 직접 고치지 말고 이 문서 맨 아래 "요청"에 적고 해당 창에 Herdr로 알린다.

## 2. 계약 (Claude 제공, 이미 작성됨 — 읽고 그대로 사용)

- `src/lib/live/protocol.ts` — 타입·메시지 규격. 좌표: 가로 0~1000, 세로 페이지당 0~600(페이지는 아래로 쌓임).
- `src/lib/live/useLiveSolution.ts` — **UI는 이 훅만 쓴다.**
  - 학생: `useLiveSolution({ mode: 'student', token, wsUrl: receipt.live?.wsUrl ?? null, enabled: !!receipt.live })`
  - 교사: `useLiveSolution({ mode: 'teacher', receiptId, enabled: true })`
  - 반환: `status`(connecting·live·reconnecting·fallback·closed·disabled), `state`, `presence{teachers,students}`, `cursors`, `lastError`, `strokesOf(item)`, `pagesOf(item)`, `itemOf(item)`(answer·submittedAt·submitCount·result·teacherVerdict·lastStudentAt), `commitStrokes(item, next)`, `addPage(item)`, `isEditable(stroke)`, `moveCursor(item,x,y)`, `hideCursor()`, `setAnswer(item, {choiceId?|text?})`, `submit(item)`, `setVerdict(item,'correct'|'wrong'|null)`, `setReveal(bool)`.
- `src/lib/live/replay.ts` — `buildReplay(log, item, {maxGapMs})` → `strokesAt(timeline, t)`, `replayMarks(timeline)`.
- `src/lib/liveApi.ts` — `fetchSubmissions()`(제출함 목록), `fetchLiveWorkspace(receiptId)`(state + 리플레이 log), `patchReceiptLive(receiptId, {revealAnswers?, memoEnabled?})`.
- `src/lib/live/answerKey.ts` — `buildReceiptAnswerKey(reconstructedItem)`, `liveItemsForSnapshot(snapshot)`.
- `src/lib/api.ts`(Claude가 곧 추가): `issueShareableReceipt({ caseId, snapshot, live?: { memoEnabled, revealAnswers, answerKey } })`, `fetchPublicReceipt()` 응답에 `live?: { items: LiveItemKey[]; wsUrl: string; revealAnswers: boolean }`, `TeacherPreferences.revealAnswersDefault?: boolean`(설정 GET/PUT 지원).

## 3. agy 할 일 (UI)

1. **메모장 확장** `VariantScratchpadCanvas` (기존 동작은 그대로, 새 prop이 없으면 지금과 동일):
   - `liveMode?: boolean` — 켜지면 **되돌리기/다시하기를 자기 작업 단위(op)로만** 처리한다. 지금의 "배열 스냅샷 복원" 방식은 상대방이 그사이 쓴 획을 지워 버리므로 liveMode에서 쓰지 않는다. 자기 add→되돌리기=그 획 삭제, 자기 erase→되돌리기=같은 획 다시 추가, 자기 update→되돌리기=이전 모양으로 update를 **현재 strokes 배열**에 적용해 `onChange`로 보낸다.
   - `isStrokeEditable?: (s) => boolean` — 지우개·선택·이동·텍스트 수정이 false인 획을 건너뛴다.
   - `pages?: number`, `onAddPage?: () => void` — 종이 높이 = pages × 600. 맨 아래 [종이 추가] 버튼. 전체화면 유지.
   - `remoteCursors?: Array<{ from: string; by: 'student'|'teacher'; x: number; y: number }>` — 이름표("선생님"/"학생") 달린 점.
   - `onCursorMove?: (x, y) => void`, `onCursorLeave?: () => void` — 정규화 좌표.
   - `defaultPenColor?: string` — 교사 화면 기본 빨강.
   - 새로 만드는 획에 `t0`/`t1`(펜 내린/뗀 시각 `Date.now()`)을 넣는다(리플레이 속도).
2. **학생 화면** `PublicReceiptPage`: `receipt.live`가 있으면 풀이 문항마다 "풀이 메모장" 섹션(문항 바로 아래): 메모장, 답 입력(선택지면 버튼, 아니면 입력칸; 핵심 문제는 선택 입력), [제출](제출 n회·자동 저장 상태), 연결 상태 칩(실시간/재연결 중/저속 모드), 교사 접속 배너 + 교사 포인터, `state.revealAnswers`이고 result가 있으면 ○/✕·정답·교사 판정. 320~1600px, 세로 폰·태블릿·PC, 펜/손가락.
3. **발급** `ReceiptModal`: 발급 전 스위치 2개 — "학생 풀이 메모장·동시필기"(기본 켜짐), "학생에게 정답 바로 공개"(기본값 = 설정 `revealAnswersDefault`). App에서 해당 사례의 재구성 문항으로 `answerKey = buildReceiptAnswerKey(item)`을 넘긴다.
4. **설정** `SettingsView`: "학생에게 정답 바로 공개(새 영수증 기본값)" 토글 → `saveTeacherPreferences({ revealAnswersDefault })`.
5. **제출함 탭**(신규 `src/components/live/SubmissionsView.tsx`): `fetchSubmissions()` 목록 — 학생·단원·영수증번호, 문항별 상태(작성 전/작성 중(lastStudentAt 2분 이내)/제출됨 n회/자동채점 ○✕/교사판정), 필터(전체·제출됨·작성 중·확인 필요), 30초마다 새로고침. 행을 누르면 교사 실시간 화면.
6. **교사 실시간 화면**(신규 `src/components/live/TeacherLiveView.tsx`): 학생 접속·작성 중 표시, 문항별 메모장(교사 역할·빨강 기본), 학생 답·자동 채점·정답, ○/✕ 판정 버튼, "학생에게 정답 공개" 토글(`setReveal`), **리플레이 플레이어**(`fetchLiveWorkspace` → `buildReplay`; 재생/일시정지, 슬라이더, 0.5·1·2·4·8배속, "공백 줄이기" 기본 켜짐, 교사/학생 획 색 구분, 읽기 전용 메모장으로 표시).
7. **사례 화면 연결**: 그 사례로 발급한 영수증 목록(또는 영수증 모달)에 [학생 풀이 보기] → 교사 실시간 화면.
8. 공유 끄기 확인창 문구에 "학생 풀이 기록도 함께 삭제됩니다"를 추가.
9. 끝나면 `npm run typecheck && npm test && npm run build && npx astryx doctor --built dist` 결과를 맨 아래 "agy 결과"에 적고 `AGY_LIVE_UI_DONE` 출력, Claude 창(w1:p26)에 Herdr로 알림.

## 4. Codex 할 일 (검증)

1. 지금 바로: 계약(2절)만 보고 `scripts/verify-live-e2e.mjs`(Playwright) 골격을 만든다 — 같은 영수증에 학생·교사 브라우저 컨텍스트 2개, 뷰포트 390×844 · 820×1180 · 1366×1024 · 1600×900.
2. Claude 서버 + agy UI가 끝나면(두 창의 완료 알림 후) 로컬(`npm run dev:worker` + `npm run dev`)에서 검증:
   - 학생 필기 → 교사 화면 1초 안 반영, 반대 방향도 동일
   - 학생이 교사 획 지우기 시도 → 막힘, 교사는 학생 획 지우기·이동 가능
   - 자동 저장 후 새로고침 → 그대로, [제출] → 제출 횟수·교사 제출함 반영, 정답 공개 켜고/끄기
   - 네트워크 끊김 → 재연결 후 유실 없음, WebSocket 차단 → 저속 모드(HTTP) 동작
   - 리플레이가 쓴 순서·지운 획을 보여 줌, [종이 추가]·전체화면·가로 넘침 없음
3. 결과를 `docs/agy/LIVE-E2E-REPORT.md`에 적고, 버그는 해당 소유자 창에 Herdr로 전달. 운영 배포 후 운영 URL 재검증도 맡는다.

## 5. Claude 할 일 (서버)

DB 마이그레이션 0006(receipts.memo_enabled·reveal_answers·answer_key, receipt_solutions, teacher_profiles.reveal_answers_default), Durable Object `ReceiptRoom`(WebSocket 휴면 API, 권한, 채점, 기록, 만료 알람), 라우트(학생 WS·HTTP 대체, 교사 티켓·WS·워크스페이스·제출함, 발급·PATCH·설정 확장), CSP(wss), 크론 정리, 단위 테스트. **re.atimath.app은 Vercel 경유라 WebSocket이 통과하지 않으므로** 학생 WS는 Worker 주소(`wss://baeum-receipt.baeum-receipt.workers.dev`)로 직접 연결한다(서버가 `live.wsUrl`로 내려줌).

## 요청

(소유자 외 변경 요청을 여기에 적는다)

## Claude 결과

- 서버 완료 11:55 KST. 운영 DB에 마이그레이션 0006 적용 완료(추가 전용: receipts.memo_enabled·reveal_answers·answer_key, teacher_profiles.reveal_answers_default, receipt_solutions + RLS). 현재 운영 코드와 호환.
- 신규: `worker/live/receiptRoom.ts`(DO), `worker/live/ticket.ts`, `worker/routes/live.ts`, `src/lib/answerGrading.ts`(채점 함수를 DOM 없는 모듈로 이동, `variant.ts`는 같은 이름으로 재수출 — 호출부 변경 없음). 수정: receipts(발급 `memoEnabled`·`revealAnswers`·`answerKey`, PATCH `revealAnswers`·`memoEnabled`, 공유 끄면 풀이 삭제, 공개 조회 `live`), settings(`revealAnswersDefault`), index(라우팅·DO export·야간 정리), CSP(`wss://<worker>`), wrangler(DO 바인딩·마이그레이션).
- 엔드포인트: 학생 `GET(ws)/POST /api/public/receipts/:token/live`, 교사 `POST /api/receipts/:id/live/ticket` → `wsUrl`, `GET(ws) /api/receipts/:id/live?ticket=`, `GET /api/receipts/:id/live/workspace`, `GET /api/receipts/submissions`, `PATCH /api/receipts/:id {revealAnswers|memoEnabled}`.
- 검증: typecheck 통과, vitest 90/90(신규 liveSolution 19). 실제 workerd(`wrangler dev`) 스모크 17/17 — 학생↔교사 필기 26ms, 학생의 교사 획 지우기 차단, 교사의 학생 획 이동, 서버 채점·공개 전 숨김·공개 후 ○와 정답, HTTP 대체 경로, Supabase 제출함 동기화, 외부 Origin 차단, 정답 키 비노출. 임시 영수증 삭제 완료.
- 로컬 실행: `XDG_CONFIG_HOME="$HOME/.config" npx wrangler dev --local --port 8787`(+ `npm run dev`). 교사 소켓은 티켓이 필요하므로 로그인한 교사 화면에서 확인.

## agy 결과

- UI 완료 2026-12-10 11:31 KST (미커밋 유지, Claude/Codex 소유 파일 미수정).
- 신규 파일:
  - `src/lib/scratchpad/liveHistory.ts` — `liveMode` 자기 작업(op) 단위 되돌리기/다시하기 순수 모듈(상대 획 보존).
  - `src/components/live/liveStatus.ts` — 연결 상태 칩·2분 작성 중 판정·시간/리플레이 시계 포맷 헬퍼.
  - `src/components/live/StudentSolutionPad.tsx` — 학생 영수증 문항별 풀이 메모장, 선택지/단답 입력, [제출](제출 n회·자동 저장 상태), 정답 공개 시 ○/✕·정답·교사 판정 표시.
  - `src/components/live/SubmissionsView.tsx` — 제출함 탭(`fetchSubmissions()`, 전체·제출됨·작성 중·확인 필요 필터, 30초 자동 새로고침, 행별 정답 공개 토글 `patchReceiptLive`, 행 클릭 → 교사 실시간 화면).
  - `src/components/live/TeacherLiveView.tsx` — 교사 실시간 동시필기 화면(학생 접속·작성 중 표시, 빨강 기본 펜, 학생 답·자동 채점·정답, ○/✕ 판정 `setVerdict`, 정답 공개 토글 `setReveal`, 공유 끄기 시 학생 풀이 삭제 경고, 실시간/리플레이 전환).
  - `src/components/live/ReplayPlayer.tsx` — `fetchLiveWorkspace` → `buildReplay` 리플레이 플레이어(재생/일시정지, 처음으로, 이벤트 틱 슬라이더, 0.5·1·2·4·8배속, "공백 줄이기" 기본 켜짐, 학생·교사 획 색 구분, 읽기 전용 메모장).
  - `src/styles/live.css` — 학생/교사/제출함/리플레이/사례 영수증 목록 반응형 스타일(320~1600px, 인쇄·모션 감소 대응).
- 수정 파일:
  - `src/components/hsteps/VariantScratchpadCanvas.tsx`, `src/styles/atimath-scratchpad.css` — `liveMode` op 되돌리기/다시하기, `isStrokeEditable`, `pages`/`onAddPage`([종이 추가]·페이지 구분선·전체화면 스크롤 유지), `remoteCursors`("선생님"/"학생" 포인터), `onCursorMove`/`onCursorLeave`, `defaultPenColor`, `readOnly`, 신규 획 `t0`/`t1` 기록.
  - `src/components/PublicReceiptPage.tsx`, `src/styles/receipt.css` — `receipt.live` 연동, 문항 바로 아래 풀이 메모장 배치, 연결 상태 칩, "선생님이 함께 보고 있어요" 배너 및 오류 배너.
  - `src/components/ReceiptModal.tsx` — 발급 전 스위치 2개("학생 풀이 메모장·동시필기" 기본 켜짐, "학생에게 정답 바로 공개" 기본값 `revealAnswersDefault`), `answerKey` 전달, 발급 후 [학생 풀이 보기], 공유 끄기 확인창에 "학생 풀이 기록도 함께 삭제됩니다" 추가.
  - `src/components/SettingsView.tsx` — "학생에게 정답 바로 공개(새 영수증 기본값)" 토글(`saveTeacherPreferences({ revealAnswersDefault })`).
  - `src/App.tsx`, `src/components/CasesView.tsx`, `src/styles/workspace.css` — 제출함 탭(`data-nav="submissions"`)·모바일 6/7탭 그리드, `buildReceiptAnswerKey(item)` 연결, 사례 화면 발급 영수증 목록에 [학생 풀이 보기] → `TeacherLiveView` 연결.
- 검증 결과:
  - `npm run typecheck`: 통과 (0 errors, `tsconfig.json` + `tsconfig.worker.json`).
  - `npm test`: 통과 (4 test files, 90/90 passed).
  - `npm run build`: 통과 (`vite build` 2.36s).
  - `npx astryx doctor --built dist`: `pass: 26, warn: 0, fail: 0, info: 11` (All checks passed).
  - 추가 확인: `liveHistory.ts` op 되돌리기/다시하기 5개 단언 통과 + Headless Chrome Playwright UI 스모크(320·390·820·1366px 가로 넘침 0, 콘솔/페이지 오류 0, `PublicReceiptPage` 메모장·선택지·종이 추가·liveMode undo/redo·`SettingsView`/`ReceiptModal` 스위치 연동 확인).

## Codex 결과
