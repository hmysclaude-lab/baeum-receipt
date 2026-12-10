# 작업서 — 문항별 풀이 노트 · 영수증 단계 탭 · 학생 영수증 모바일 UX (Claude · agy A · agy B · Codex 병렬)

작성: Claude Code(w1:p26) · 2026-12-10. 기준 커밋 `59735d6`(운영 Worker 91aaab08). 중간 확인 없이 끝까지 진행한다. **커밋하지 않는다**(통합·커밋·배포는 Claude 창에서 1회).

## 0. 확정 요구사항 (사용자 grill 결과)

1. **문항당 노트 1개**: 같은 학생 사례(case)의 영수증들은 같은 문항이면 같은 연습장을 쓴다. 핵심 문제 노트 1개를 S·E·F 영수증이 함께 쓰고, R 재구성 문항은 문항마다 노트 1개. 어느 링크로 들어와도 이어서 쓴다. (사례에 연결되지 않은 영수증은 지금처럼 영수증별)
2. **E·F 영수증 연습장은 발급할 때 교사가 고른다**("핵심 문제 다시 풀기 연습장" 스위치). 켜면 그 영수증에 핵심 문제 본문과 노트가 들어간다.
3. **학생은 영수증 화면의 단계 탭**에서 같은 학생의 다른 단계 영수증(S·E·F·R, 공유 중·미만료만)으로 오가고, 탭마다 진행 상태(작성 전·작성 중·제출됨)를 본다. 로그인 없음.
4. **교사는 사례 화면의 "학생 풀이"**(단계 탭/타임라인으로 그 학생의 모든 영수증 풀이)와 **제출함 학생별 묶기**로 본다. 실시간 동시필기·리플레이는 그대로.
5. **보관**: 노트를 보여 주는 영수증 중 하나라도 공유 중이면 유지, 모두 꺼지거나 만료되면 삭제. 영수증 하나를 끄면 그 링크에서만 안 보인다.
6. **학생 영수증 모바일 개선**: 단계 탭·진행 표시, **펜 전용 모드**(Apple Pencil·S펜: 펜은 필기, 손가락은 스크롤·확대 — 손바닥 오인 방지), **답·제출 하단 고정 바**(키보드에 가리지 않음, 저장 상태 표시), **문제·연습장 오가기**(문제 접어서 위에 고정/눌러서 펼치기, 연습장 크게).
7. 기준 기기: 폰 6종(iPhone SE 375×667·15 393×852·15 Pro Max 430×932·Galaxy S24 360×780·S24 Ultra 384×824·Z Fold 접힘 344×882/펼침 673×841) + **태블릿 3종(iPad 10세대 820×1180·iPad Pro 11 834×1194·Galaxy Tab S9 800×1280)**, 세로·가로.
8. 이미 발급된 영수증은 그대로(영수증별 연습장), **새 발급부터** 적용.

## 1. 파일 소유

| 소유 | 파일 |
|---|---|
| **Claude (w1:p26)** — 서버·계약 | `worker/*`, `src/lib/live/*`, `src/lib/liveApi.ts`, `src/lib/api.ts`(fetchPublicReceipt·issueShareableReceipt 타입), `src/types/domain.ts`, `supabase/migrations/*0008*`, `tests/liveSolution.test.ts`·신규 `tests/caseNotes.test.ts` |
| **agy A (w1:p27)** — 학생 화면 | `src/components/PublicReceiptPage.tsx`, `src/components/live/StudentSolutionPad.tsx`, `src/components/hsteps/VariantScratchpadCanvas.tsx`(펜 전용 모드), `src/lib/scratchpad/*`, `src/styles/receipt.css`, `src/styles/atimath-scratchpad.css`, 신규 `src/styles/student-receipt.css`(필요 시, `PublicReceiptPage`에서 import) |
| **agy B (w1:p23)** — 교사 화면 | `src/App.tsx`, `src/components/ReceiptModal.tsx`, `src/components/CasesView.tsx`, `src/components/live/SubmissionsView.tsx`·`TeacherLiveView.tsx`·`ReplayPlayer.tsx`, 신규 `src/components/live/CaseSolutionsView.tsx`, `src/styles/live.css`, `src/styles/mobile-shell.css` |
| **Codex (w1:p28)** — 검증 | `scripts/verify-live-e2e.mjs`, `tests/e2e/*`, `docs/agy/LIVE-E2E-REPORT.md` |

다른 소유자 파일이 필요하면 고치지 말고 "요청"에 적고 해당 창에 Herdr로 알린다.

## 2. 계약 (Claude 제공 — 화면 쪽 훅·메시지 규격은 바뀌지 않음)

- 실시간 훅 `useLiveSolution`과 메시지 규격은 **그대로**다. 영수증 화면의 문항 칸 키는 계속 `problem`·`reconstructed`이고, 서버가 그 칸을 "학생 사례의 문항 노트"에 연결한다. 그래서 S 영수증과 E 영수증을 동시에 열어도 같은 핵심 문제 노트가 실시간으로 같이 바뀐다.
- `fetchPublicReceipt()` 응답에 추가:
  - `siblings?: Array<{ token: string; url: string; stage: 'scan'|'express'|'feedback'|'reflect'; serialNo: string; issuedAt: string; current: boolean; hasPad: boolean; status: 'none'|'writing'|'submitted' }>` — 같은 사례의 공유 중·미만료 영수증 **전체**(현재 영수증 항상 포함, 단계 순 S→E→F→R, 같은 단계는 발급순). 안전 상한 200장: 넘으면 최신 200장 + 현재 영수증. 사례 연결이 없으면 생략.
  - `live.shared?: boolean` — 이 영수증의 노트가 사례 노트(다른 단계와 공유)인지.
- 발급: `issueShareableReceipt({ ..., live: { memoEnabled, revealAnswers, answerKey } })` 그대로. **E·F에서 연습장을 켜면 화면 쪽이 스냅샷에 `problemText`(핵심 문제 본문)를 넣어 보낸다** — 서버는 `problemText`가 있는 영수증에 `problem` 칸을 만든다.
- 교사: `fetchSubmissions()` 항목의 `caseId`로 학생별 묶기(없으면 `studentLabel`). 새 필드 `shared: boolean`(사례 노트 여부). 교사 실시간 화면은 영수증 단위 그대로 열되, 같은 사례의 다른 영수증과 노트가 공유됨.

## 3. agy A — 학생 영수증 화면

1. **단계 탭**: `siblings`가 있으면 영수증 위에 고정 탭(S·E·F·R 아이콘·이름 + 상태 점: 작성 전/작성 중/제출됨). 누르면 그 영수증 URL로 이동(같은 창). 현재 탭 강조, 폰에서 가로 스크롤.
2. **문제·연습장 오가기**: 연습장을 쓰는 동안 문제 본문을 접힌 머리말로 위에 고정(눌러서 펼침), 연습장은 남은 높이를 최대한 사용, 기존 전체 화면 유지.
3. **답·제출 하단 고정 바**: 답 입력(선택지/단답)·[제출]·저장 상태("자동 저장됨 · 제출 n회")를 화면 아래 고정. iOS·안드로이드 키보드가 올라와도 입력칸·버튼이 보이게(visualViewport), safe-area.
4. **펜 전용 모드**(`VariantScratchpadCanvas`): `penOnly?: boolean` + 자동 감지(첫 `pointerType === 'pen'` 입력 시 켬, 툴바 토글로 끄고 켬, 기기별 기억). 켜지면 펜만 그리고, 손가락 한 개는 페이지/종이 스크롤, 두 손가락은 확대·이동. 꺼지면 지금과 동일.
5. 폰 6종 + 태블릿 3종 세로·가로 스크린샷 검증, 터치 44px·입력 16px·가로 넘침 0. `docs/agy/TASK-STUDENT-NOTES.md` "agy A 결과" 기록, `AGY_STUDENT_A_DONE` 출력, w1:p26에 Herdr 알림.

## 4. agy B — 교사 화면

1. **발급(E·F)**: `ReceiptModal`에 E·F 단계일 때 "핵심 문제 다시 풀기 연습장" 스위치(기본 켜짐). 켜면 스냅샷에 `problemText`(App의 사례 핵심 문제)를 넣고 `live.memoEnabled=true`로 발급. S·R은 지금처럼 "학생 풀이 메모장" 스위치.
2. **사례 화면 "학생 풀이"**(신규 `CaseSolutionsView`): 사례 카드/상세에서 열면 그 학생의 영수증들을 단계 탭(S·E·F·R)으로 보여 주고, 탭마다 `TeacherLiveView`(실시간 동시필기·리플레이·채점·정답 공개)를 띄운다. 노트가 공유되는 탭에는 "S·E 영수증과 같은 노트" 표시.
3. **제출함 학생별 묶기**: `caseId`(없으면 학생 이름)로 접이식 그룹, 그룹 머리에 학생·단원·최근 활동·확인 필요 수, 펼치면 단계별 영수증 행.
4. 폰 6종 + 태블릿 3종 확인. "agy B 결과" 기록, `AGY_STUDENT_B_DONE` 출력, w1:p26에 Herdr 알림.

## 5. Codex — 검증

1. 지금: 계약만 보고 E2E 시나리오 준비 — 같은 사례로 S·E(연습장 켬)·R 영수증 3장 발급 → 학생이 S에서 쓴 핵심 문제 풀이가 E 탭에서 그대로·실시간, R은 별도 노트, 단계 탭 상태, S 공유 끄면 E에서는 노트 유지·S 링크만 막힘, 모두 끄면 노트 삭제, 교사 사례 "학생 풀이"·제출함 묶기, 펜 전용 모드(펜/터치 포인터 구분), 하단 고정 바와 키보드.
2. Claude 서버 완료 + `AGY_STUDENT_A_DONE`·`AGY_STUDENT_B_DONE` 후 로컬 실행 검증(폰 6종 + 태블릿 3종, Chrome + WebKit), 운영 배포 후 운영 재검증(**re.atimath.app WebKit 포함**). 기록 `docs/agy/LIVE-E2E-REPORT.md`, 완료 시 `CODEX_STUDENT_NOTES_DONE`.

## 요청

## Claude 결과

- 서버 코드 완료(미커밋). `worker/live/receiptRoom.ts`를 사례 단위 방으로 재구성: 방 하나 = 학생 사례(`case:<caseId>`), 노트 = 문항(`problem`, `variant:<hash>`), 영수증은 칸→노트 연결만 가짐. 브라우저 쪽 훅·메시지 규격은 그대로(칸 이름 `problem`/`reconstructed`). 0008 이전 영수증은 영수증별 방 그대로, 예전 저장 형식은 처음 열 때 새 형식으로 자동 이전.
- 보관: 노트를 보여 주는 영수증이 하나라도 공유 중이면 유지, 마지막 영수증이 꺼지거나 만료되면 그 노트 삭제, 방이 비면 전부 삭제.
- QA 수정(Codex 재현 2건): ① 사례 영수증은 **발급 시점에 방에 등록**(`/register`)하고, 방은 노트를 지우기 직전 DB에서 그 사례의 공유 중·미만료 영수증을 다시 읽어 등록(해제·만료 경로 모두). DB를 못 읽으면 노트를 지우지 않고 `gc` 표시 후 5분 뒤 알람에서 재시도. 열지 않은 E도 S 해제 후 노트 유지. ② 단계 탭이 `created_at.asc&limit=20`으로 잘리던 문제 → 최신순 상한 200 + 현재 영수증 항상 포함. 회귀 테스트 `tests/caseNotes.test.ts` (vitest 108/108).
- QA 수정(Codex 재현 3): 행 삭제(23503) 처리 중 도입한 영수증의 요약 행이 안 쓰이던 문제 → 노트별 변경 번호(`dirtyGen`)로 플러시 중 바뀐 노트(새 획·새로 합류한 영수증)는 dirty 유지, 다음 플러시에서 등록된 모든 영수증 행을 씀. 플러시 도중 빠진 영수증의 행은 다시 쓰지 않음. 회귀 테스트 추가(수정 전 코드에서 실패 확인), vitest 109/109.
- `GET /api/public/receipts/:token`에 `siblings`(같은 사례의 공유 중 영수증, S→E→F→R, 칸 보유·상태)와 `live.shared` 추가. 제출함 항목에 `shared`. 발급 시 사례가 있으면 `live_scope='case'`.
- 마이그레이션 `20261210_0008_case_notes.sql`(receipts.live_scope 열 + 부분 인덱스, 추가 전용) — **운영 DB 적용은 사용자 승인 대기**. 적용 전에는 새 코드가 이 열을 읽어 영수증 조회가 실패하므로, 로컬 E2E·배포는 적용 후 진행.
- 검증: worker typecheck 통과, vitest live 19 + 신규 caseNotes 4 = 23 통과.

## agy A 결과

- **수정·추가 파일(1절 agy A 소유 범위 엄수, 커밋 미실행)**:
  - `src/components/PublicReceiptPage.tsx`: `fetchPublicReceipt()`의 `siblings`와 `live.shared`를 안전하게 수신(필드 생략 시에도 무오류 동작). `siblings`가 있으면 영수증 상단에 고정 단계 탭(`S·E·F·R` `HStepsIcon` + 단계명 + 같은 단계 복수 발급 시 순번 + 상태 점 `작성 전/작성 중/제출됨`, 현재 탭은 `useLiveSolution` 상태와 실시간 동기화)을 렌더링하고, 같은 창 이동·현재 탭 강조(`aria-current="page"`)·가로 스크롤 시 활성 탭 자동 가운데 정렬을 적용. `ResizeObserver`로 단계 탭 높이(`--sr-sticky-top`)와 단일 패드 하단 바 높이(`--sr-dock-height`)를 동기화.
  - `src/components/live/StudentSolutionPad.tsx`: 연습장 상단에 접이식 고정 문제 머리말(`.sr-problem-dock`, 기본 접힘 1줄 미리보기 44px · 눌러서 본문·도형·실마리 펼치기/접기, 획 유지)과 사례 공유 노트 배지(`다른 단계와 이어 쓰는 노트`) 추가. 기기 세로·가로 크기에 맞춰 연습장 기본 높이를 확장(폰 세로 360~480px, 태블릿 460~620px, 폰 가로 240~340px)하고 기존 전체 화면 유지. 답 입력(단답 16px / 선택지 44px+)·`[제출]`/`[다시 제출 (n회)]`·저장 상태(`자동 저장됨 · 제출 n회`)를 하단 고정 바(단일 패드 `position: fixed`, 2패드 영수증 `position: sticky`로 E2E 2칸 충돌 방지)에 배치하고 `window.visualViewport`와 `env(safe-area-inset-*)`로 가상 키보드 위 자동 상승 구현.
  - `src/components/hsteps/VariantScratchpadCanvas.tsx`·`src/lib/scratchpad/atimathShortcuts.ts`·`src/styles/atimath-scratchpad.css`: **펜 전용 모드**(`penOnly?: boolean`, `onPenOnlyChange`) 추가. 기기별 `localStorage`(`InkMemory.penOnly`) 저장, 미설정 기기에서 첫 `pointerType === 'pen'` 입력 시 자동 켜짐, 상단 툴바 토글 버튼(`[data-pen-only-toggle="true"]`) 제공 및 동일 페이지 다중 패드 동기화. 켜짐 상태에서 1손가락 터치는 100% 배율일 때 `touch-action: pan-y`로 자연 스크롤(획 0)·확대(>100%) 시 1손가락 이동, 2손가락 핀치로 확대·이동, iPadOS Safari `touchType === 'stylus'` non-passive 처리로 Apple Pencil 필기·손바닥 오인 방지. 꺼짐 시 기존처럼 손가락 필기 복원. 툴바·종이 추가 버튼 44px+ 및 캔버스 텍스트 입력 16px+ 보장.
  - 신규 `src/styles/student-receipt.css`·`src/styles/receipt.css`: 단계 탭·접힌 문제 머리말·하단 답·제출 고정 바 반응형 레이아웃, KaTeX 가로 넘침 방지, 인쇄 시 고정 바 숨김.
- **공통 검증 통과**:
  - `npm run typecheck`: 통과(`tsc -p tsconfig.json && tsc -p tsconfig.worker.json`)
  - `npm test`: 7개 파일 104/104 통과
  - `npx vite build --outDir /tmp/agy-a-student-dist --emptyOutDir`: 통과
  - `npx astryx doctor --built /tmp/agy-a-student-dist`: `pass: 26, warn: 0, fail: 0` (Core props 1402건 통과)
- **Playwright 실브라우저 & 스크린샷 검증 (29개 뷰포트 + 기능 4종 전수 통과)**:
  - **Chrome 26개 뷰포트**: 폰 6종(iPhone SE `375×667`, 15 `393×852`, 15 Pro Max `430×932`, Galaxy S24 `360×780`, S24 Ultra `384×824`, Z Fold 접힘 `344×882`/펼침 `673×841`) + 태블릿 3종(iPad 10세대 `820×1180`, iPad Pro 11 `834×1194`, Galaxy Tab S9 `800×1280`) **세로·가로 전부**, 초소형 `320×568`, 선택지형 R 영수증 5개 뷰포트.
  - **WebKit 3개 뷰포트**: iPhone 15 `393×852`, iPhone SE 선택지 `375×667`, iPad 10세대 `820×1180`.
  - **레이아웃·기능 전수 통과**: 29/29 가로 넘침 0px, 주요 터치 44px+, 입력 16px+, 캔버스 중앙 비가림; 단계 탭 5개(동일 단계 1·2 번호)·같은 창 이동·실시간 상태 전환(`none`→`writing`→`submitted`); 펜 전용 모드(첫 `pen` 자동 켜짐·1손가락 터치 획 0·2손가락 핀치 확대·새로고침 유지·타 컨텍스트 격리·토글 끄면 손가락 필기 복원); `visualViewport` 가상 키보드(340px) 시 입력칸·제출 버튼 가시 영역 내 클릭·제출; `siblings`/`shared` 미존재 하위 호환, 2패드 영수증, 전체 화면 전환 확인.

## agy B 결과

- **수정·추가 파일(1절 agy B 소유 범위 엄수, 커밋 미실행)**:
  - `src/components/ReceiptModal.tsx`·`src/App.tsx`: E(`express`)·P/F(`feedback`) 단계 영수증 발급 시 **"핵심 문제 다시 풀기 연습장"** 스위치(사례 핵심 문제 존재 시 기본 켜짐)를 표시하고, 켜면 `effectiveSnapshot.problemText`에 사례 핵심 문제(`activeCase`의 `express`/`scan`/`reflect.originalProblem` 순 우선)를 실어 미리보기에도 즉시 반영하며 `live.memoEnabled=true`로 발급. 끄면 핵심 문제 없이 읽기전용으로 발급. S·R은 기존 "학생 풀이 메모장·동시필기" 스위치 유지. 사례 공유 노트 공유 끄기 확인 문구에 다른 영수증 공유 유지 시 노트 보존 규칙 반영.
  - 신규 `src/components/live/CaseSolutionsView.tsx` + `src/components/live/TeacherLiveView.tsx`·`src/components/CasesView.tsx`·`src/App.tsx`: 사례 카드에 **`학생 풀이 (N)`** 버튼과 영수증 스트립(`단계 탭으로 보기`)을 추가해 `CaseSolutionsView`를 열도록 연결. Astryx `TabList(role="tablist")`·`Tab`으로 학생의 공유 영수증을 `S → E → P(F) → R` 단계순(같은 단계는 발급순) 탭으로 표시하고 각 탭에 임베드 `TeacherLiveView`(실시간 동시필기·리플레이·채점·정답 공개·공유 끄기)를 렌더링. 서버 `shared: true`인 핵심 문제 노트 공유 탭에는 **`S·E 영수증과 같은 노트`** 등 동적 공유 노트 배지를 표시하고, R 재구성 문항 탭은 `재구성 문항 개별 노트`로 분리 표시. 공유 끄기 시 남은 형제 탭으로 자연 전환. `TeacherLiveView`의 모드 세그먼트는 폰 `fill` / 태블릿·PC `hug`로 잘림 제거.
  - `src/components/live/SubmissionsView.tsx`: `caseId`(없으면 학생 이름, 둘 다 없으면 개별 영수증)로 Astryx `Collapsible` 접이식 학생 그룹 묶기 구현. 그룹 머리에 학생·단원·단계 칩(`S·E·R`)·최근 활동 시각·영수증 장수·`작성 중`·`확인 필요 N` 배지 표시, 상단 `모두 접기/모두 펼치기` 제공, 펼치면 `단계 탭으로 모아보기` 버튼과 단계순 영수증 행(공유 노트 배지·정답 공개 스위치·학생 풀이 보기) 표시.
  - `src/styles/live.css`·`src/styles/mobile-shell.css`: Astryx 토큰(`--spacing-*`, `--radius-*`, `--color-*`) 기반으로 공유 노트 배지(`.shared-note-pill`), 제출함 접이식 그룹(`.submission-group-*`), 사례 `CaseSolutionsView` 폰 전체 화면 시트(`100vw×100dvh`, safe-area 상·하단, 44px+ 탭)·태블릿/PC 배치 및 사례 카드 4버튼 줄바꿈 스타일 반영.
- **공통 검증 통과**:
  - `npm run typecheck`: 통과(`tsc -p tsconfig.json && tsc -p tsconfig.worker.json`)
  - `npm test`: 7개 파일 104/104 통과(`caseNotes.test.ts` 포함)
  - `npx vite build --outDir /tmp/agy-b-dist --emptyOutDir`: 통과
  - `npx astryx doctor --built /tmp/agy-b-dist`: `pass: 26, warn: 0, fail: 0` (Core props 1402건 통과)
- **Playwright 실브라우저 & 스크린샷 검증 (총 13개 뷰포트)**:
  - **폰 6종 + Z Fold 펼침**: `344×882`(Z Fold 접힘), `360×780`(S24), `375×667`(iPhone SE), `384×824`(S24 Ultra), `393×852`(iPhone 15), `430×932`(iPhone 15 Pro Max), `673×841`(Z Fold 펼침).
  - **태블릿 3종 세로·가로**: iPad 10세대(`820×1180`, `1180×820`), iPad Pro 11(`834×1194`, `1194×834`), Galaxy Tab S9(`800×1280`, `1280×800`).
  - **검증 항목 전수 통과**: 전 13개 뷰포트 콘솔 오류 0건 · 가로 넘침 0px · agy B 화면 44px 미만 버튼 0건 · 16px 미만 입력칸 0건; E·F 영수증 "핵심 문제 다시 풀기 연습장" 기본 ON/미리보기 토글 및 `POST /api/receipts` 페이로드(`snapshot.problemText` 포함 + `memoEnabled: true`) 확인; `CaseSolutionsView` S·E 탭 `"S·E 영수증과 같은 노트"` 표시 및 R 탭 개별 노트 분리 확인; 제출함 `caseId`/학생명 접이식 그룹 접기·펼치기 동작 확인.

## Codex 결과
