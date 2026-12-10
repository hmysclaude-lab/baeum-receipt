# 작업서 — 영수증 「ati」 버튼 · ATIMATH 탐구 연동 화면 (Claude · agy A · agy B · Codex 병렬)

작성: Claude Code(w1:p26) · 2026-12-10. 기준 커밋 `6ec3978`(운영 Worker a8930664) 위 작업 트리. 중간 확인 없이 끝까지 진행한다. **커밋하지 않는다**(통합·커밋·배포는 Claude 창에서 1회).

두 앱 사이 규격은 `docs/integration/ATI-BAEUM-LINK-v1.md`(ATIMATH 쪽과 합의본)이다. ATIMATH 쪽 구현은 별도 창(Herdr `w17:p1`, 폴더 `aa/atimath-baeum-link-20261210`)이 한다. **이 기능은 운영에서 꺼진 채 배포된다**(스위치 `ATI_LINK_ENABLED`). 꺼져 있을 때 지금 화면과 한 픽셀도 달라지면 안 된다.

## 0. 확정 요구사항 (사용자 grill 결과)

1. 학생 영수증의 **「ati」 버튼**으로 ATIMATH에 들어가 그 영수증 문항을 탐구 슬라이드처럼 푼다(같은 화면에서 ATIMATH로 이동, 끼워 넣기 아님).
2. **기본으로 푸는 곳은 ATIMATH**: 연동을 켠 영수증의 학생 화면은 **ati가 주 버튼**이고, 배움잇다 메모장은 「여기서 간단히 풀기」로 **접어 둔다**(펼치면 지금 메모장 그대로, ATIMATH에서 쓴 필기도 거기 보인다).
3. ATIMATH에서 **제출하면 영수증 제출**이다(단계 탭·제출함에 그대로 반영). 필기는 ATIMATH에서 쓰는 동안 약 10초마다·제출·나갈 때 배움잇다 메모장으로 온다.
4. 교사는 제출함에서 **영수증으로 간단히** 보고(지금 화면), **「탐구에서 보기」**로 ATIMATH 대시보드의 그 학생·그 슬라이드로 간다.
5. 교사 계정 연결: **같은 구글 계정이면 자동**, 아니면 **ATIMATH에서 발급한 연동 키**를 설정에 붙여넣는다. 켤 때 ATIMATH가 정한 **보호자 동의 확인 문구**에 체크한다.
6. 영수증 발급 때 **「ATIMATH 탐구로 풀기」 스위치**(기본값은 설정에서). 켜면 풀이 메모장도 함께 켜진다.
7. 개인정보 처리방침 화면은 **고치지 않는다**(사용자 지시: 나중에 통합 개정).

## 1. 파일 소유

| 소유 | 파일 |
|---|---|
| **Claude (w1:p26)** — 서버·계약 | `worker/*`, `src/lib/atiApi.ts`, `src/lib/api.ts`, `src/lib/liveApi.ts`, `src/lib/live/*`, `src/types/domain.ts`, `supabase/migrations/*0010*`, `tests/ati*.test.ts`, `tests/helpers/*`, `docs/integration/*` |
| **agy A (w1:p27)** — 학생 영수증 | `src/components/PublicReceiptPage.tsx`, `src/components/live/StudentSolutionPad.tsx`, 신규 `src/components/AtiButton.tsx`, `src/styles/student-receipt.css`, `src/styles/receipt.css` |
| **agy B (w1:p23)** — 교사 화면 | `src/components/SettingsView.tsx`, 신규 `src/components/AtiSettingsCard.tsx`, `src/components/ReceiptModal.tsx`, `src/components/live/SubmissionsView.tsx`·`CaseSolutionsView.tsx`·`TeacherLiveView.tsx`, `src/styles/live.css`, `src/styles/mobile-shell.css`, 필요 시 `src/App.tsx` |
| **Codex (w1:p28)** — 검증 | `scripts/verify-live-e2e.mjs`, `tests/e2e/*`, 신규 `scripts/mock-atimath.mjs`(필요 시), `docs/agy/LIVE-E2E-REPORT.md` |

`AtiButton.tsx`(ati 표시 + 글자)는 agy A가 만들고, agy B는 「탐구에서 보기」에 그 컴포넌트를 가져다 쓴다(agy A가 먼저 만들어 두고 Herdr로 알린다. 그 전에는 임시 버튼으로 진행). 다른 소유자 파일이 필요하면 고치지 말고 "요청"에 적는다.

## 2. 계약 (Claude 제공 — 서버·타입 완료, 테스트 60개)

### 2-1. 학생 영수증

- `fetchPublicReceipt()` 응답에 `ati?: { status: 'ready' | 'pending'; items: Array<'problem' | 'reconstructed'> }`. **없으면 ati에 관한 것을 아무것도 그리지 않는다.** `pending`은 버튼을 처음 누를 때 ATIMATH 슬라이드를 만든다는 뜻(몇 초 더 걸림)이고 버튼은 똑같이 보여 준다.
- `openAtiForReceipt(token, item)`(`src/lib/atiApi.ts`) → ATIMATH 주소(문자열). `window.location.assign(url)`로 **같은 창에서** 이동한다. 주소 `#` 뒤에 학생 입장 토큰이 있으니 **로그·화면·저장소에 남기지 않는다**(`console.log`, `title`, `aria-label`, `localStorage` 금지. 링크 `<a href>`로 미리 그려 두지도 않는다).
  - 실패는 `AtiApiError`(`message`는 학생에게 보여 줄 문장, `status` 503이면 "잠시 뒤 다시", 그 밖은 "선생님께 알려 주세요"). 실패하면 버튼을 다시 누를 수 있게 하고 「여기서 간단히 풀기」를 펼쳐 준다.
- 제출 상태·필기는 지금 실시간 훅(`useLiveSolution`)과 단계 탭(`siblings`)에 그대로 들어온다. ATIMATH에서 온 필기 op는 `from: 'atimath'`로 오고 다른 사람 필기와 똑같이 그리면 된다.

### 2-2. 교사 설정 (`src/lib/atiApi.ts`)

```ts
fetchAtiSettings(): Promise<AtiSettings>        // available:false면 카드를 그리지 않는다
checkAtiLink(key?): Promise<AtiCheck>           // { linked, mode:'google'|'key', account:{displayName}, consent:{required, version, text} }
saveAtiSettings({ enabled?, defaultOn?, key?: string | null, consentVersion? }): Promise<AtiSettings>
class AtiApiError { message; status; code?; consent? }
```

- `AtiSettings`: `{ available, enabled, defaultOn, hasKey, keyMask, canUseGoogle, accountLabel, checkedAt, consentVersion, consentAt }`.
- `code`: `NEEDS_KEY`(구글 계정이 아님 → 연동 키 입력 안내) · `CONSENT_REQUIRED`(`error.consent.text`를 **그대로** 보여 주고 체크 받은 뒤 `consentVersion: error.consent.version`으로 다시 저장) · `BAEUM_NO_TEACHER`(ATIMATH에 그 계정·키의 교사가 없음) · `BAEUM_TEACHER_NOT_READY`(`message`가 ATIMATH가 쓴 "교사가 할 일" 문장 — 그대로 표시) · 그 밖 `status` 503(잠시 뒤 다시).
- 연동 키 형식 `atk1_` + 43자. 저장된 키는 다시 내려오지 않고 `keyMask`(`atk1_••••abcd`)만 온다. 입력칸은 `type="password"`, 자동완성 끔, 붙여넣기 가능.
- 보호자 동의 문구의 주인은 ATIMATH다. **문구를 바꾸거나 요약하지 않는다.**

### 2-3. 발급·제출함

- 발급: `issueShareableReceipt({ ..., live: { memoEnabled, revealAnswers, answerKey, atiEnabled } })`. `atiEnabled`가 true면 서버가 메모장을 함께 켠다. 결과 `StoredReceipt.ati?: { status: 'ready' | 'failed'; reason?; message? }` — `failed`여도 영수증은 발급됐고, 학생이 ati 버튼을 누를 때 다시 시도한다. `reason`이 `consent`·`no_account`·`not_ready`면 "설정 › ATIMATH 연동을 확인해 주세요", `unavailable`이면 "잠시 뒤 학생이 누르면 다시 연결합니다".
- 제출함: `fetchSubmissions()` 항목의 `items[].atiUrl?: string` — 있으면 「탐구에서 보기」(새 탭, `rel="noopener noreferrer"`). ATIMATH 대시보드는 교사가 ATIMATH에 로그인해 있어야 열린다는 한 줄 안내를 처음 한 번 보여 준다.

## 3. agy A — 학생 영수증의 ati 버튼

1. **`AtiButton`**: ati 표시(초록 `#176b52` 둥근 사각형 안의 흰 소문자 `a`, 세리프체 — ATIMATH 화면의 표시와 같은 모양. 색은 CSS 변수 하나로) + 글자. 크기 `primary`(학생 주 버튼, 높이 52px 이상)·`compact`(교사 화면용). 로딩·비활성 상태 포함. `aria-label`은 "ATIMATH 탐구에서 풀기" 같은 풀어 쓴 말.
2. **연동 영수증 화면**(`receipt.ati`가 있을 때만): 문항마다
   - 문제 아래 **주 버튼 「ati에서 풀기」**(제출한 문항이면 「ati에서 이어서 보기」). 아래에 한 줄 "ATIMATH에서 쓴 풀이와 제출은 이 영수증에 자동으로 저장돼요."
   - 배움잇다 메모장은 **접힌 상태**로 「여기서 간단히 풀기」 줄만 보인다. 누르면 지금 메모장이 그대로 펼쳐진다(펼침 상태는 이 영수증·이 탭 동안 기억). 접혀 있어도 "필기 n획 · 제출됨" 같은 상태는 보인다. 접혀 있을 때는 하단 고정 답·제출 바를 숨긴다.
   - 누르면 버튼 비활성 + "ATIMATH를 여는 중…", `openAtiForReceipt` → `location.assign`. 8초 넘게 걸리면 "조금 더 걸리고 있어요"로 바꾼다. 실패 처리는 2-1.
3. **돌아왔을 때**: ATIMATH의 「영수증으로」 버튼이나 뒤로 가기로 돌아오면(`pageshow`, 특히 `persisted`) 영수증·단계 탭·필기를 새로 불러온다(실시간 연결이 끊겨 있으면 다시 연결).
4. `receipt.ati`가 없으면 지금 화면 그대로다. 스크린샷 비교로 확인한다.
5. 폰 6종 + Fold + 태블릿 3종 세로·가로, 터치 영역 44px 이상, 가로 넘침 0.

자체 검증은 API 응답을 가로채(Playwright route) `ati` 있음/없음, `pending`, 열기 성공(가짜 주소로 이동 확인)·503·409, 제출됨 상태를 만든다. 끝나면 "agy A 결과"에 적고 Claude(w1:p26)에 `AGY_ATI_STUDENT_DONE`.

## 4. agy B — 교사 화면

1. **설정 › ATIMATH 연동 카드**(`AtiSettingsCard`, `available`일 때만):
   - 꺼져 있을 때: 한 문단 설명(영수증 문항을 ATIMATH 탐구로도 풀 수 있고, 제출과 필기가 영수증에 저장된다) → 「연결 확인」 → `checkAtiLink()`.
     - 성공: "ATIMATH 계정: {displayName} · 구글 계정으로 연결 / 연동 키로 연결" + (`consent.required`면) ATIMATH 문구 그대로 + 체크박스 → 「연동 켜기」(`saveAtiSettings({ enabled: true, consentVersion })`).
     - `NEEDS_KEY`·`BAEUM_NO_TEACHER`: 연동 키 입력칸과 "ATIMATH 설정에서 '배움잇다 연동 키'를 발급해 붙여넣으세요" 안내 → 「키로 연결 확인」(`checkAtiLink(key)`) → 켤 때 `saveAtiSettings({ enabled: true, key, consentVersion? })`.
   - 켜져 있을 때: 상태 줄(계정 이름, 연결 방식, 확인한 날짜), 스위치 「새 영수증에 'ATIMATH 탐구로 풀기' 기본으로 켜기」(`defaultOn`), 연동 키 바꾸기·지우기(`keyMask` 표시), 「연동 끄기」(끄면 이미 발급한 영수증의 ati 버튼도 사라진다는 확인).
   - 오류는 2-2의 `code`대로. ATIMATH가 문구를 바꾸면(`CONSENT_REQUIRED`) 다시 확인 받는 흐름이 자연스럽게 이어져야 한다.
2. **영수증 발급(`ReceiptModal`)**: `fetchAtiSettings().enabled`이고 그 영수증에 풀 문항이 있을 때만 스위치 「ATIMATH 탐구로 풀기」(기본값 `defaultOn`). 켜면 풀이 메모장 스위치는 켜진 채 잠기고 "ATIMATH 연동에는 풀이 메모장이 필요합니다"를 보여 준다. 발급 뒤 `ati.status`를 한 줄로 알린다(2-3).
3. **제출함·사례 학생 풀이·교사 함께 필기 화면**: `atiUrl`이 있는 문항에 「탐구에서 보기」(`AtiButton` compact, 새 탭)와 작은 "ATIMATH" 표시. 없으면 지금 그대로.
4. 폰·태블릿에서 카드·스위치·버튼 넘침 0, 설정 카드가 꺼져 있는 운영 상태(`available: false`)에서 설정 화면이 지금과 같은지 스크린샷 비교.

자체 검증은 API를 가로채 각 상태를 만든다. 끝나면 "agy B 결과"에 적고 Claude(w1:p26)에 `AGY_ATI_TEACHER_DONE`.

## 5. Codex — 검증

두 완료 신호와 운영 DB 마이그레이션 0010 적용(사용자 승인 필요) 뒤 Claude가 `ATI_LINK_READY`를 보내면 시작한다.

1. **꺼진 상태 회귀**: 스위치 없이 띄운 로컬 Worker에서 학생 영수증·교사 설정·발급·제출함의 **화면이 지금 운영과 같고**, ATIMATH로 나가는 요청·ATI 화면·마이그레이션 0010의 열과 표 접근이 없다. 허용되는 차이는 하나다: 교사 화면이 연동 기능이 켜져 있는지 알아보려고 **배움잇다 자기 서버**에 보내는 `GET /api/settings/ati`(**교사 로그인 때 1건만** — 꺼져 있으면 설정에 들어가도 다시 묻지 않는다)이고, 답은 `{ "available": false }`뿐이다(인증 확인 외 DB 조회 없음 — `tests/atiWiring.test.ts`로 고정). 학생 화면은 이 요청도 보내지 않는다.
2. **켠 상태(가짜 ATIMATH)**: 규격대로 답하는 가짜 ATIMATH(`baeumLinkStatus`·`baeumLinkUpsert`·`baeumLinkClose`, 서명 검사 포함)를 로컬에 띄우고 로컬 Worker를 `ATI_LINK_ENABLED=1`·시험용 비밀·`ATI_LINK_ENDPOINT=http://127.0.0.1:<포트>/…`로 실행한다. 설정 연결(구글·키·동의), 발급 스위치, 학생 ati 버튼 → 가짜 ATIMATH 주소로 이동(`#t`·`#s`·`#c` 확인), 가짜 ATIMATH가 서명해 보낸 필기(`open`→확인 `save`→`save`)와 제출이 학생 영수증·단계 탭·교사 제출함·함께 필기 화면에 나타나는지, 「탐구에서 보기」 주소, 공유 끄기 → 링크 닫힘(410), 서명 틀린 요청 401.
3. **필기 보호**: `open` 응답을 버린 뒤(확인 `save` 없이) 빈 `save`를 보내도 배움잇다 필기가 남는지, 9쪽 아래 필기가 지워지지 않는지.
4. 화면: 폰 6종 + Fold + 태블릿 3종 세로·가로, Chrome·WebKit.

ATIMATH 실물과의 운영 합동 검증은 양쪽 배포·스위치 뒤 따로 한다. 결과는 `docs/agy/LIVE-E2E-REPORT.md` 맨 위에 적고 `CODEX_ATI_LINK_DONE`.

## 요청

(다른 소유자 파일이 필요하면 여기에)

## Claude 결과

- 서버: `worker/ati/*`(서명·필기 3방향 병합·슬라이드 변환·링크 관리·암호화 저장·ATIMATH 호출), `worker/routes/ati.ts`(ATIMATH→배움잇다 서명 경로, 학생 `ati/open`, 교사 설정), 방의 `/ext/ink`·`/ext/submit`, 발급 `atiEnabled`, 공개 영수증 `ati`, 제출함 `atiUrl`, 공유 끄기·야간 정리 때 링크 닫기. 스위치가 꺼져 있으면 모든 경로 404이고 마이그레이션 0010의 열·표를 한 번도 읽지 않는다(테스트로 고정).
- 타입·브라우저 API: `src/lib/atiApi.ts`, `src/lib/api.ts`(`ati`, `IssueReceiptLiveOptions.atiEnabled`, `IssuedAtiStatus`), `src/lib/liveApi.ts`(`atiUrl`), `src/types/domain.ts`(`StoredReceipt.ati`).
- 테스트: `tests/atiLink.test.ts`(25) · `tests/atiServer.test.ts`(29) · `tests/atiWiring.test.ts`(6). typecheck 0 · vitest 219/219.
- 마이그레이션 `supabase/migrations/20261210_0010_ati_link.sql`: 사용자 승인 뒤 운영 DB에 **적용·확인 완료**(2026-12-10. 열 1·표 2·인덱스 4·트리거 2, RLS 켜짐·정책 0, 기존 영수증 12장 모두 `ati_enabled=false`).
- Codex 실제 workerd 재현(연동 차단): `worker/ati/client.ts`의 fetch `redirect: 'error'`를 workerd가 받지 않아 요청 전 예외 → `redirect: 'manual'` + 3xx 명시 거부(`ATI_REDIRECTED`)로 수정, 테스트 추가(vitest 220/220), Codex 실호출 재검증 통과.
- 꺼진 상태의 허용 차이를 "교사 로그인 때 `GET /api/settings/ati` 1건 → `available:false`"로 확정(agy B가 설정 진입 시 중복 요청 제거).

## agy A 결과

- **신규·수정 파일(1절 agy A 소유 범위 엄수, 커밋 미실행)**:
  - `src/components/AtiButton.tsx`(신규, 선행 생성 후 `w1:p23` agy B 알림 완료): `--ati-brand: #176b52` 초록 둥근 사각형 + 흰 세리프 소문자 `a` 마크(`AtiMark`)와 글자, `primary`(학생 주 버튼, 최소 높이 54px) · `compact`(교사 화면용, 최소 높이 44px, `href`/`target="_blank"` 시 `rel="noopener noreferrer"` 자동 적용) 크기, 로딩 스피너·비활성 상태, 풀어 쓴 `aria-label` 지원. 공용 스타일을 전역 `src/styles/receipt.css`에 배치해 학생·교사 화면 모두 동일 렌더링.
  - `src/components/PublicReceiptPage.tsx`: `fetchPublicReceipt().ati`를 수신해 `ati`가 활성화된 문항에만 `atiToken`/`atiStatus`를 전달(`ati`가 없으면 기존 DOM·문구·요청과 100% 동일). ATIMATH에서 뒤로 가기(`pageshow`, 특히 `persisted`) 또는 복귀 시 영수증·단계 탭을 무깜박임 재조회하고 `useLiveSolution` 연결을 안전하게 재수립(`liveReconnecting` 커밋 뒤 재연결)해 최신 필기·제출 상태를 반영.
  - `src/components/live/StudentSolutionPad.tsx`: `atiToken`·`atiStatus`가 있을 때만 문항별 주 버튼 **「ati에서 풀기」**(제출 이력 있으면 **「ati에서 이어서 보기」**) + 한 줄 안내("ATIMATH에서 쓴 풀이와 제출은 이 영수증에 자동으로 저장돼요.")를 배치하고, 배움잇다 메모장은 **「여기서 간단히 풀기」** 접이식 줄로 기본 접힘(접혀 있어도 `작성 전` / `필기 n획` / `필기 n획 · 제출됨` 상태와 정답 공개 결과 카드 표시, 하단 고정 답·제출 바 숨김; 펼침 상태는 `sessionStorage`에 이 영수증·이 탭 단위로 기억). 누르면 비활성 + `ATIMATH를 여는 중…`, 8초 경과 시 `조금 더 걸리고 있어요`, 성공 시 `openAtiForReceipt` → `window.location.assign(url)`로 같은 창 이동(학생 토큰 포함 주소는 로그·DOM·속성·저장소에 일절 기록하지 않고 `<a href>` 미생성). `AtiApiError` 실패 시 버튼 복구 + 상태별 안내(`503` "잠시 뒤 다시", 그 밖 "선생님께 알려 주") + 「여기서 간단히 풀기」 자동 펼침. `pageshow` 시 버튼 로딩 상태 초기화.
  - `src/styles/student-receipt.css`·`src/styles/receipt.css`: `.sr-ati-card`·`.sr-simple-pad-toggle`·`.ati-btn`·`.ati-mark` 스타일(터치 44px+, 주 버튼 54px, 인쇄 시 숨김).
- **검증 결과**:
  - `npm run typecheck`: 통과(`tsc -p tsconfig.json && tsc -p tsconfig.worker.json`)
  - `npm test`: **13개 파일 219/219 통과**
  - `npx vite build --outDir /tmp/agy-a-ati-dist --emptyOutDir` + `npx astryx doctor --built /tmp/agy-a-ati-dist`: **pass 26, warn 0, fail 0** (Core props 1605건)
  - **Playwright 실브라우저 & 스크린샷 검증**:
    - `receipt.ati` 없음(운영 꺼짐 상태): ATI 요소·요청 0건, 기존 영수증·메모장·하단 바 스크린샷 동일 확인.
    - `ready`/`pending`/제출됨 상태: 주 버튼 `ati에서 풀기`(54px, `#176b52`, `a`) / `ati에서 이어서 보기`, 접힘 시 `작성 전`·`필기 3획 · 제출됨`·정답 결과 카드 표시 및 하단 바 숨김, 펼침 시 메모장·하단 바 표시 및 `sessionStorage` 영수증·탭 단위 기억 확인.
    - 열기·오류·복귀·보안: `503`("잠시 뒤 다시")·`409`("선생님께 알려 주") 오류 시 버튼 재활성 + 메모장 자동 펼침, `pageshow(persisted: true)` 시 영수증·단계 탭 재조회 및 실시간 재연결 반영, 8초 경과 `조금 더 걸리고 있어요` 전환, 성공 시 같은 창 이동(`pages === 1`) 및 콘솔·DOM·`localStorage`/`sessionStorage` 토큰 비노출 확인.
    - 기기 매트릭스: 폰 6종(Z Fold 접힘·펼침 포함) + 태블릿 3종 세로·가로 **Chrome 20/20 + WebKit 2/2**(접힘·펼침 모두 가로 넘침 0px, 주 버튼 ≥ 52px, 터치 ≥ 44px, 입력 ≥ 16px, 콘솔 오류 0건) 전수 통과 및 스크린샷 육안 확인.

## agy B 결과

- **신규·수정 파일(1절 agy B 소유 범위 엄수, 커밋 미실행)**:
  - `src/components/AtiSettingsCard.tsx`(신규): `fetchAtiSettings().available`이 `true`일 때만 표시되는 **「ATIMATH 연동」** 설정 카드(`AtiMark` 사용).
    - 꺼짐 상태: 한 문단 설명 → 「연결 확인」(`checkAtiLink()`) → 성공 시 `"ATIMATH 계정: {displayName} · 구글 계정으로 연결 / 연동 키로 연결"` + `consent.required`일 때 **ATIMATH 제공 보호자 동의 문구를 원문 그대로** `CheckboxInput` 옆에 표시(체크 전 「연동 켜기」 비활성) → `saveAtiSettings({ enabled: true, key?, consentVersion? })`.
    - `NEEDS_KEY`·`BAEUM_NO_TEACHER` 시 연동 키 입력 폼(`type="password"`, `autoComplete="off"`, `spellCheck={false}`, 붙여넣기 허용)과 `"ATIMATH 설정에서 '배움잇다 연동 키'를 발급해 붙여넣으세요."` 안내 자동 표시 → 「키로 연결 확인」(`checkAtiLink(key)`) → 키 포함 연동 켜기.
    - 켜짐 상태: 상태 줄(계정 이름·연결 방식·확인 시각 + 「연결 다시 확인」), 스위치 「새 영수증에 'ATIMATH 탐구로 풀기' 기본으로 켜기」(`defaultOn`), 연동 키 마스크(`keyMask`) 표시·바꾸기·지우기 확인, 「연동 끄기」(이미 발급한 영수증의 ati 버튼도 사라진다는 인라인 확인 배너).
    - `CONSENT_REQUIRED`(문구 판 변경 시 새 원문 재동의 후 원래 저장 요청 재시도), `BAEUM_TEACHER_NOT_READY`(ATIMATH 원문 그대로 표시), `503`/네트워크 오류("잠시 뒤 다시") 전 코드 처리.
  - `src/components/SettingsView.tsx` · `src/App.tsx`: 승인 교사 세션에서만 `fetchAtiSettings()`를 조회·동기화(`available: false`이면 `AtiSettingsCard` 미렌더로 기존 설정 화면과 100% 동일). 로그아웃 시 상태 초기화, `ReceiptModal`과 `SettingsView` 간 최신 설정 공유 및 `openTeacherLive` 시 요약 보강.
  - `src/components/ReceiptModal.tsx`: `atiSettings.enabled`이고 영수증에 풀 문항이 있을 때만 **「ATIMATH 탐구로 풀기」** 스위치(기본값 `defaultOn`) 표시. 켜면 풀이 메모장(E·P 단계 핵심 문제 연습장 포함) 스위치를 켜진 채 잠그고 `"ATIMATH 연동에는 풀이 메모장이 필요합니다."` 표시. 발급 시 `atiEnabled: true` 전달, 발급 뒤 `stored.ati.status`를 한 줄로 안내(`ready`, `failed` + `consent`/`no_account`/`not_ready` → `"설정 › ATIMATH 연동을 확인해 주세요"` + 설정 열기, `unavailable` → `"잠시 뒤 학생이 누르면 다시 연결합니다"`).
  - `src/components/live/SubmissionsView.tsx` · `CaseSolutionsView.tsx` · `TeacherLiveView.tsx`: agy A의 `<AtiButton size="compact" />` 직접 연결. `items[].atiUrl`이 있는 문항에만 작은 `"ATIMATH"` 표시(`AtiTag`)와 **「탐구에서 보기」** 새 탭 링크(`target="_blank"`, `rel="noopener noreferrer"`, 제출함에서 `<button>` 중첩 방지) 표시, 최초 1회 ATIMATH 교사 로그인 필요 한 줄 안내(`localStorage` 기억·닫기/클릭 시 해제). `atiUrl`이 없으면 기존 DOM과 100% 동일.
  - `src/styles/live.css` · `src/styles/mobile-shell.css`: `AtiSettingsCard`·발급 상태 줄·`AtiTag`·1회 안내·반응형 교사 버튼 스타일(폰 터치 44px+, 입력 16px, 가로 넘침 0px).
- **검증 결과**:
  - `npm run typecheck`: 통과(`tsc -p tsconfig.json && tsc -p tsconfig.worker.json`)
  - `npm test`: **13개 파일 219/219 통과**
  - `npx vite build --outDir /tmp/agy-b-ati-dist --emptyOutDir` + `npx astryx doctor --built /tmp/agy-b-ati-dist`: **pass 26, warn 0, fail 0** (Core props 1605건)
  - `npm run build && node scripts/verify-e2e-csp.mjs`: 통과(`cspViolations: 0, pageErrors: 0, consoleErrors: 0`, live `workerd`)
  - **Playwright 실브라우저 & 스크린샷 육안 검증**:
    - 운영 꺼짐 회귀(`available: false`): 설정·발급·제출함·사례 풀이·함께 필기 ATI UI 0건, 비-GET ATI 요청 0건, `POST /api/receipts`에 `atiEnabled` 미전송, 데스크톱·360px 폰 설정 스크린샷 기존과 동일 확인.
    - 설정 카드 전 상태: 구글 연결 확인 → 원문 보호자 동의 체크 → 저장 중 `CONSENT_REQUIRED` 새 판 원문 재동의 → 켜짐 상태(`accountLabel`·연결 방식·확인 시각) → `defaultOn` 토글 → 「연동 끄기」 확인 → `NEEDS_KEY`·비밀번호 입력칸(`type="password"`, `autocomplete="off"`)·키 확인·`keyMask` 표시·원문 키 비노출·키 지우기 → `BAEUM_TEACHER_NOT_READY`·`503`·`BAEUM_NO_TEACHER` 전수 통과.
    - 발급 모달: `defaultOn` 기본 켜짐·메모장 잠금/해제/재잠금·`ready`·`failed(consent/unavailable)` 한 줄 안내·풀 문항 없는 영수증 스위치 숨김 통과.
    - 제출함·사례 학생 풀이·교사 함께 필기: `atiUrl` 있는 문항에만 `ATIMATH` 표시·`<AtiButton size="compact">`(`target="_blank"`, `rel="noopener noreferrer"`, `<button>` 비중첩)·1회 안내 표시 및 닫기 유지 통과.
    - 14개 뷰포트 매트릭스(`320×568`·폰 6종·Z Fold 펼침 `673×841`·iPad 10 / iPad Pro 11 / Tab S9 세로·가로): 전 화면 가로 넘침 0px, 컴팩트 `AtiButton` 높이 44px, 오류 0건, 스크린샷 육안 확인(320px `.ati-status-info` 세로 `flex-basis` 여백 발견·수정 후 재검증) 완료.

## Codex 결과
