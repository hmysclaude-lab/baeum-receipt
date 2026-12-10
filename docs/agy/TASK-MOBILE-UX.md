# 작업서 — 아이폰·갤럭시 화면 UI/UX 개선 (agy A·B 두 세션 병렬, Astryx 규칙 준수)

작성: Claude Code(w1:p26) · 2026-12-10 12:00 KST. 중간 확인 없이 끝까지 진행한다. **커밋하지 않는다**(통합·커밋·배포는 Claude 창에서 1회).

## 0. 확정 요구사항 (사용자 grill 결과)

1. 대상 화면: **교사 H-STEPS 작업 화면**, **제출함·교사 실시간 화면**, **홈·로그인·설정·회원 관리**. (학생 영수증·학생 풀이 메모장은 이번 범위 아님 — 건드리지 않는다)
2. 기준 기기(세로): iPhone SE 375×667 · iPhone 15 393×852 · iPhone 15 Pro Max 430×932 · Galaxy S24 360×780 · Galaxy S24 Ultra 384×824 · Galaxy Z Fold 접힘 344×882. **Z Fold 펼침 673×841은 태블릿 배치**를 유지한다. 가로 모드는 깨지지만 않게.
3. 단계 이동은 **상단 가로 스크롤 탭 유지**(크기·간격·현재 단계 자동 스크롤만 다듬기).
4. 최우선 문제: **사진 촬영·자르기 흐름**, **가로 넘침·잘림·겹침**.
5. **폰(599px 이하)에서 팝업은 전체 화면 시트**: 상단 제목 + 닫기, 내용 스크롤, 하단 고정 주 버튼(안전 영역 여백 포함). 태블릿·PC는 지금처럼 가운데 창.
6. **홈 화면에 추가 지원**(PWA 설치형 실행): manifest, 아이콘(192·512·maskable·apple-touch 180), `theme-color`, `apple-mobile-web-app-*`, `display: standalone`, 노치·홈 바 안전 영역(`env(safe-area-inset-*)`). **서비스 워커·오프라인 캐시는 넣지 않는다.**
7. 공통 기준: 터치 영역 44px 이상, 본문 16px 이상(iOS 확대 방지 — 입력칸 font-size 16px), 320px 폭에서도 가로 스크롤 없음, 긴 단어·수식·URL 줄바꿈, 고정 요소가 키보드·홈 바에 가리지 않기.
8. **Astryx 규칙**(`AGENTS.md`): 컴포넌트 prop → 토큰(`var(--color-*|--spacing-*|--radius-*)`) 순서, 원시 hex·px 지양(미디어 쿼리 경계값은 예외), 새 `<div>` 레이아웃 대신 Astryx 컴포넌트. 끝나면 `npx astryx doctor --built dist` 통과.

## 1. 파일 소유 (충돌 금지)

| 소유 | 파일 |
|---|---|
| **agy A (w1:p27)** — 교사 작업·촬영 | `src/components/hsteps/*` (**`VariantScratchpadCanvas.tsx` 제외**), `src/components/ImageCropModal.tsx`, `src/components/EditableMathField.tsx`, `src/components/CurriculumModal.tsx`, **`src/styles/mobile-workspace.css`** |
| **agy B (w1:p23)** — 셸·팝업·홈·설정·회원·제출함 | `src/App.tsx`, `src/components/HomeView.tsx`, `SettingsView.tsx`, `CasesView.tsx`, `MemberApprovalPanel.tsx`, `ReceiptModal.tsx`, `BaeumLineageGraphModal.tsx`, `LineageMap.tsx`, `PublicPrivacyPage.tsx`, `src/components/live/SubmissionsView.tsx`·`TeacherLiveView.tsx`·`ReplayPlayer.tsx`, **`src/styles/mobile-shell.css`**, `src/styles/live.css`, `src/styles/lineage.css`, `index.html`, `public/manifest.webmanifest`(신규), `public/icons/app/*`(신규) |
| 수정 금지(둘 다) | `src/styles/workspace.css`·`tokens.css`·`receipt.css`·`atimath-scratchpad.css`, `src/components/PublicReceiptPage.tsx`, `src/components/live/StudentSolutionPad.tsx`, `src/components/hsteps/VariantScratchpadCanvas.tsx`, `src/lib/*`, `src/types/*`, `worker/*`, `tests/*` |

- 공용 팝업 클래스(`.modal-bg`, `.modal-box`, `.modal-head`, `.modal-body`, `.modal-foot`)의 **폰 전체 화면 규칙은 B가 `mobile-shell.css`에** 만든다. A는 자르기 창 내부 배치만 `mobile-workspace.css`에서 다룬다.
- `mobile-workspace.css`·`mobile-shell.css`는 `main.tsx`에서 마지막에 불러온다(이미 연결됨). 단, 컴포넌트가 직접 불러오는 CSS(`live.css` 등)는 그보다 늦게 로드되므로 **제출함·교사 실시간 화면의 폰 규칙은 B가 `live.css` 안 `@media`에** 둔다.
- 다른 소유자 파일이 꼭 필요하면 고치지 말고 이 문서 "요청"에 적고 Claude(w1:p26)에 Herdr로 알린다.

## 2. agy A 할 일 — 교사 H-STEPS 작업 화면 + 촬영·자르기

1. **촬영·자르기**: 폰에서 [문제 촬영]은 후면 카메라 바로 열기(`capture="environment"` 유지), 자르기 창은 전체 화면 — 이미지 영역이 남는 높이를 모두 쓰고, 하단 고정 바에 [90도 회전]·[전체 사용]·[이 부분 사용](주 버튼). 핀치 확대·드래그가 페이지 스크롤과 싸우지 않게(`touch-action`), 큰 사진(12MP)도 끊기지 않게.
2. **단계 탭**: 상단 가로 스크롤 유지, 현재 단계가 화면 안으로 자동 스크롤, 탭 높이 44px+, 아이콘·글자 잘림 없음.
3. **각 단계 패널**(S·E·P·S·T): 가로 넘침 제거(표·코드·수식·긴 URL), 카드 여백 정리, 버튼 줄은 폰에서 줄바꿈 또는 전체 폭, AI 진행 배너·오류 배너가 잘리지 않게, 질문 카드의 ○△✕ 버튼 터치 44px.
4. 기준 기기 6종 + 폴드 펼침에서 스크린샷으로 직접 확인(Playwright 등). 결과를 "agy A 결과"에 기록, `AGY_MOBILE_A_DONE` 출력, w1:p26에 Herdr 알림.

## 3. agy B 할 일 — 셸·팝업·홈/로그인/설정/회원·제출함/교사 실시간

1. **공용 팝업 폰 전체 화면**(위 0-5). 영수증 발급(`ReceiptModal`), 단원 선택, 계통도, 교사 실시간 화면 등 모든 `.modal-*`에 적용.
2. **앱 셸**: 상단 바·탭·토스트가 노치/다이내믹 아일랜드·홈 바와 겹치지 않게(safe-area), 가로 넘침 제거.
3. **홈·로그인**: 첫 화면 히어로·버튼 폰 배치, 구글 로그인 버튼 전체 폭, 앱 내 브라우저 안내 배너 잘림 없음.
4. **설정**: AI 상태 카드·개인 API 키 카드(방금 추가된 "개인 키로 연결" 포함)·보관 기간·링크 설정이 폰에서 한 열, 입력칸 16px.
5. **회원 관리(마스터)**: 회원 행이 폰에서 카드형 목록으로, 배지(승인 상태·개인 키) 줄바꿈.
6. **제출함·교사 실시간 화면**: 목록 행 카드형, 필터 가로 스크롤, 실시간 화면 전체 화면 + 메모장이 폭에 맞게, 리플레이 컨트롤 하단 고정.
7. **홈 화면 추가(PWA)**: `public/manifest.webmanifest`(name "배움잇다", short_name "배움잇다", start_url "/", scope "/", display "standalone", theme/background color는 테마 토큰 값), `public/icons/app/` 아이콘(기존 `public/icon.svg`와 H-STEPS 클레이 스타일 기반 192·512·maskable 512·apple-touch-icon 180), `index.html`에 manifest·apple-touch-icon·`apple-mobile-web-app-capable`·status-bar-style·title 메타. 서비스 워커 없음. (CSP·라우팅은 확장자 있는 정적 파일이라 그대로 통과 — Claude가 운영에서 확인)
8. 기준 기기 6종 + 폴드 펼침 스크린샷 확인. 결과를 "agy B 결과"에 기록, `AGY_MOBILE_B_DONE` 출력, w1:p26에 Herdr 알림.

## 4. 공통 검증 (각자)

`npm run typecheck && npm test && npm run build && npx astryx doctor --built dist` 모두 통과. 두 세션이 동시에 `npm run build`를 돌리면 `dist`가 겹치므로 **빌드 확인은 `npx vite build --outDir /tmp/<세션명>-dist`로** 하고 doctor도 그 폴더로 실행한다.

## 요청

## agy A 결과

- **수정 파일(1절 소유 범위 엄수, 커밋 미실행)**:
  - `src/components/ImageCropModal.tsx`: 12MP+ 대용량 사진 처리 개선(`createImageBitmap` + `imageOrientation: 'from-image'` 우선 디코드, 1800px 프리뷰 다운스케일, `URL.createObjectURL` 폴백, 캔버스 메모리 즉시 해제), 모달 오픈 중 배경 스크롤 잠금, `ready()`/`90도 회전` 시 컨테이너 비율 맞춤 + 88~90% 크롭박스 정렬, `ResizeObserver` 실크기 변화 대응, Astryx `VStack`·`Button` 및 시맨틱 클래스(`.crop-modal-*`) 전환.
  - `src/components/hsteps/WorkspaceFlow.tsx`: `.hsteps-workspace` 루트 스코프 추가, `currentStage` 변경 시 `.stage-stepper`에서 활성 탭(`[aria-current="step"]`)을 가로 중앙으로 자동 스크롤(`prefers-reduced-motion` 존중), 단원 바/계열 보기 인라인 스타일 제거.
  - `src/components/hsteps/ScanPanel.tsx`·`ExpressPanel.tsx`·`FeedbackPanel.tsx`·`ReflectPanel.tsx`·`VariantAuthorEditor.tsx`: 후면 카메라 `capture="environment"` 유지, 촬영·선택 2열 액션바(`.photo-capture-actions`), 오류 `Banner` 버튼을 `collapsible={false}` 하단 영역(`children` + Astryx `HStack`)으로 배치해 좁은 화면 잘림 제거, 피드백 전략 행(`.strategy-row`) 폰 전체 폭 구조, 성찰 동형문항 탭 자동 스크롤 및 `SegmentedControl layout="fill"`, 저작 편집기 모바일 세로 스택.
  - `src/components/EditableMathField.tsx`: 인라인 `fontSize: 13.5` 제거(iOS Safari 자동 확대 방지, 폰에서 `monospace` 포함 전 입력 16px 보장), Astryx `HStack`/`VStack` 및 토큰 클래스화.
  - `src/components/CurriculumModal.tsx`: 폰 진입 시 강제 `autoFocus`로 키보드가 단원 목록을 가리는 문제 방지(`(pointer: fine)`에서만 자동 포커스), Astryx `VStack` 및 시맨틱 클래스화.
  - `src/styles/mobile-workspace.css`: 원시 hex·px 배제(미디어 쿼리 경계값 예외) + Astryx 토큰(`var(--spacing-*)`, `var(--radius-*)`, `var(--font-size-*)`, `var(--color-*)`) 기반 `@media (max-width: 599px)` 폰 규칙 및 `@media (max-height: 500px) and (orientation: landscape)` 가로 모드 안전 규칙 작성(Z Fold 펼침 673px 태블릿 배치 유지).
- **공통 검증 통과**:
  - `npm run typecheck`: 통과
  - `npm test`: 5개 파일 98/98 통과
  - `npx vite build --outDir /tmp/agy-a-dist --emptyOutDir`: 통과
  - `npx astryx doctor --built /tmp/agy-a-dist`: `pass: 26, warn: 0, fail: 0`
- **Playwright 실렌더링 & 스크린샷 확인 (9개 뷰포트, 오류 0건, 가로 넘침 0px)**:
  - 최소 폭 `320×568` (장문 Display LaTeX + 비분할 URL 스트레스 포함): `docOverflow=0`, `wsOverflow=0`, 입력 16px.
  - 기준 폰 6종 (`344×882` Z Fold 접힘, `360×780` S24, `375×667` iPhone SE, `384×824` S24 Ultra, `393×852` iPhone 15, `430×932` iPhone 15 Pro Max): 전 단계(S·E·P·S 풀이/저작) 가로 넘침 0px, 상단 가로 스크롤 탭 높이 53px + 활성 탭 자동 스크롤 확인, 질문 카드 ○△✕ 44×44px, 입력칸(전사 `monospace` 포함) 16px, 오류 배너 잘림 없음.
  - 12MP(4032×3024) 사진 촬영→자르기 전체 화면 검증: 오픈 ~462~474ms, 이미지 영역 남는 높이 최대 활용(`344×882` 679px, `375×667` 464px, `393×852` 649px), `touch-action: none`·배경 스크롤 잠금, 하단 `[90도 회전]`·`[전체 사용]`·`[이 부분 사용]` 각 44px(가로 모드 45px), 90도 회전 및 적용 썸네일 반영 확인.
  - `673×841` Galaxy Z Fold 펼침: 좌측 레일 + 5열 스텝퍼 + 중앙 팝업 태블릿 배치 유지, 넘침 0px.
  - `852×393` 가로 모드: 자르기 창 100dvh(스테이지 279px, 하단 1행 3버튼 45px, 크롭박스 88% 중앙 정렬), 넘침 0px.

## agy B 결과

- **수정·추가 파일(1절 agy B 소유 범위 엄수, 커밋 미실행)**:
  - `src/styles/mobile-shell.css`: `@media (max-width: 599px)` 폰 전용 규칙 및 `@media (max-width: 359px)` 초소형 폭·가로 모드 좌측 레일 스크롤 규칙 구현(Z Fold 펼침 673px 태블릿 배치 유지). 노치/다이내믹 아일랜드·홈 바 `env(safe-area-inset-*)` 적용, 본문·모든 입력칸 16px(iOS 확대 방지), 터치 타겟 44px+, KaTeX 수식 가로 스크롤·긴 URL 줄바꿈, 공용 팝업(`.modal-bg`/`.modal-box`/`.modal-head`/`.modal-body`/`:where(.modal-foot)`), Astryx `<Dialog>` 열린 상태(`.astryx-dialog[open][data-variant="fullscreen"]`), 계정 팝오버(`.topbar.is-account-open` + `.account-popover` 전체 화면 시트), 배너 줄바꿈, 설정 1열 카드·전폭 버튼, 회원 승인 카드형 목록·배지 줄바꿈, 사례 기록/개인정보 처리방침 모바일 정렬, `aiNotice` 전용 배너(데스크톱 toast 위 / 폰 safe-area 아래 상단).
  - `src/App.tsx`: `useMediaQuery('(max-width: 599px)')`로 Astryx `<Dialog variant={isPhone ? 'fullscreen' : 'standard'}>` 분기, 미로그인 앱 내장 브라우저 경고 `<Banner>` 표시, 계정 시트 모바일 닫기 버튼·`.topbar.is-account-open` 스택킹 보강, `HomeView`에 로그인 액션 전달, **`baeum:ai-notice`를 일반 `toast`와 분리된 `aiNotice` 상태·전용 Astryx `<Banner>`로 분리**(자동 닫힘 10초, `[설정에서 키 확인]`·`[닫기]`, 60초 중복 차단 유지, `role="status"`·`aria-live="polite"`, 일반 토스트와 동시 표시).
  - `src/components/HomeView.tsx`: 미로그인 전폭 Google 로그인 CTA 스트립(`.home-login-strip`), `.home-action-row`·`.home-recent-head` 반응형 구조.
  - `src/components/SettingsView.tsx`: 3단 AI 카드 그리드(`.settings-tier-grid`/`.settings-tier-card`), `SegmentedControl layout="fill"` + 스크롤 래퍼, 반응형 폼·매직링크·계정·마스터 행 클래스화, **개인 키 우선 스위치 저장 의도(`preferences.personalKeyFirst`)와 1번 AI 상태 카드 실제 동작(`tier3PersonalKey.preferredFirst`) 분리**.
  - `src/components/MemberApprovalPanel.tsx`: 필터 가로 스크롤 래퍼(`.member-filter-scroll`)와 카드형 목록 래퍼(`.member-list-wrap`) 적용.
  - `src/components/ReceiptModal.tsx`·`src/components/BaeumLineageGraphModal.tsx`·`src/components/LineageMap.tsx`·`src/components/CasesView.tsx`·`src/components/PublicPrivacyPage.tsx`: 폰 전체 화면 시트·푸터 스택(`ReceiptModal`), 599px 폰 전체 화면 / 673px 태블릿 중앙 모달 분기(`BaeumLineageGraphModal`), 계통도 컨트롤 가로 스크롤(`LineageMap`·`src/styles/lineage.css`), 사례·개인정보 헤더/액션 반응형 정리.
  - `src/components/live/SubmissionsView.tsx`·`src/components/live/TeacherLiveView.tsx`·`src/styles/live.css`: 제출함 카드형 목록 + 가로 스크롤 필터(말줄임 제거) + 16px 검색, 교사 실시간 화면 폰 전체 화면 시트(`100vw×100dvh`, safe-area 상·하단, 배경 스크롤 잠금, 메모장 폭 맞춤, 44px 판정 버튼), 리플레이 컨트롤 하단 sticky 고정(`z-index: 30`, safe-area-bottom, 44px 배속/스크러버, 읽기 전용 리플레이 캔버스 팔레트 토글 숨김).
  - `public/manifest.webmanifest`·`public/icons/app/{icon-192,icon-512,icon-maskable-512,apple-touch-icon-180}.png`·`index.html`: 홈 화면 추가(PWA 설치형 실행, `display: "standalone"`, `theme_color`/`background_color: "#eff1f4"`, H-STEPS 클레이 스타일 아이콘 4종, `manifest`·`apple-touch-icon`·`apple-mobile-web-app-capable`·`status-bar-style`·`title` 메타 추가; **서비스 워커·오프라인 캐시 미추가**).
- **공통 검증 통과**:
  - `npm run typecheck`: 통과
  - `npm test`: 5개 파일 98/98 통과
  - `npx vite build --outDir /tmp/agy-b-dist --emptyOutDir`: 통과
  - `npx astryx doctor --built /tmp/agy-b-dist`: `pass: 26, warn: 0, fail: 0`
- **Playwright 실브라우저 & 스크린샷 검증 (9개 뷰포트 + 모달/우선수정 검증)**:
  - **PWA 점검**: `/manifest.webmanifest` HTTP 200(`name/short_name: "배움잇다"`, `display: "standalone"`, `start_url: "/"`), 아이콘 4종 PNG 시그니처·HTTP 200 확인, `index.html` 메타 4종 확인, 등록된 Service Worker 0건 확인.
  - **9개 뷰포트 전수 DOM·시각 점검**(iPhone SE `375×667`, iPhone 15 `393×852`, iPhone 15 Pro Max `430×932`, Galaxy S24 `360×780`, Galaxy S24 Ultra `384×824`, Galaxy Z Fold 접힘 `344×882`, Galaxy Z Fold 펼침 `673×841`, 최소 폭 `320×568`, 가로 모드 `852×393`): 홈(미로그인 인앱 브라우저 KakaoTalk 배너 + 로그인 마스터 7탭), 설정, 회원 승인(카드 + 개인 키 배지 줄바꿈), 제출함, 교사 실시간 동시필기, 풀이 리플레이, 사례 기록, 교육과정 계통도, 개인정보 처리방침에서 **가로 넘침 0건, 16px 미만 입력칸 0건, 44px 미만 버튼 0건, 배너 잘림 0건**.
  - **팝업/시트 실측**: 폰(`344×882`, `375×667`, `393×852`)에서 계정 시트·계통도 모달·질문 영수증 모달 모두 전체 화면(`100vw×100dvh`, 넘침 0px, 하단 탭 가림 없음); Galaxy Z Fold 펼침(`673×841`)에서 좌측 84px 태블릿 레일 및 중앙 모달(계정 `328×510` 드롭다운, 계통도 `641×809`, 영수증 `580×757`) 유지 확인.
  - **병행 우선수정 검증**: `aiNotice` 전용 배너 + 일반 `toast` 동시 비겹침 표시(데스크톱 `1280×800` & 폰 `360×800`), 닫힌 `<dialog>` 포인터 가로채기 해소(`display: none`, 360px 스위치 실탭 통과), `SettingsView` 개인 키 스위치(`preferences.personalKeyFirst=true`, `preferredFirst=false`) ON 표시·클릭 시 `{personalKeyFirst:false}` 전송 및 상태 카드 `'대기 중'` 분리 확인. (Codex `w1:p28` 실호출 검증 `AI_NOTICE_FIX_VERIFIED` 통과)

## Codex 결과

- 2026-12-10 로컬 Vite·workerd에 연결해 Chrome 터치 뷰포트에서 교사 시나리오를 실행했다. 일반 교사와 비로그인 브라우저를 분리했고, 회원 관리 화면은 합성 마스터와 회원 4명을 쓰는 로컬 데이터 대역으로 확인했다.

| 화면 | 뷰포트 | 결과 |
|---|---|---|
| iPhone SE · 15 · 15 Pro Max | 375×667 · 393×852 · 430×932 | 각 9/9 |
| Galaxy S24 · S24 Ultra · Z Fold 접힘 | 360×780 · 384×824 · 344×882 | 각 9/9 |
| Z Fold 펼침 | 673×841 | 9/9, 태블릿 배치 |
| 추가 최소 폭 · 가로 모드 | 320×680 · 852×393 | 각 9/9 |

- 9개 시나리오는 홈·로그인 버튼, 설정, 기록 목록, H-STEPS 편집 단계, 단원 선택, 촬영·자르기, 영수증 미리보기, 계통도, 제출함에서 실시간 풀이와 리플레이로 이동하는 동작이다. Chrome 총 81/81, 393×852 WebKit에서도 9/9였다. 문서 가로 넘침과 처리되지 않은 페이지 오류가 없었다. 폰에서 설정 입력은 16px 이상, 단계 탭과 ○△✕ 선택 영역은 44px 이상이었다.
- 촬영 버튼은 후면 카메라 입력을 열었다. 파일 선택기에 4000×3000 테스트 JPEG를 넣어 회전과 적용 후 썸네일을 확인했다. 전체 화면 시트에서 하단 촬영 편집 버튼이 화면 안에 있었다. 제출함은 실제 테스트 영수증과 필기 1획을 사용해 교사 실시간 연결, 리플레이 재생, 폰의 하단 고정 컨트롤을 확인했다.
- 마스터 회원 배지는 기준 7개 크기에서 모두 읽을 수 있었고 가로 넘침이 없었다. PWA manifest의 이름·시작 경로·standalone, 192/512px PNG, maskable 512px, Apple 180px 아이콘을 브라우저에서 디코드했다. 테스트 브라우저의 등록된 서비스 워커는 0개였다.
- 최초 검사에서 673×841·852×393·1366×900의 사진을 90° 회전한 뒤 [전체 사용]을 누르면 1200×1022가 출력되며 원본의 네 모서리가 모두 잘렸다. 네 모서리에 서로 다른 색이 있는 4000×3000 JPEG로 재현해 Claude·agy A에 전달했다.
- 검증 범위는 로컬 브라우저와 업로드 파일이다. 물리 카메라 촬영, 실제 홈 화면 설치, 외부 Google 로그인 동의 화면은 별도 현장 확인 항목이다.
- **회전 수정 후 최종 통과.** [전체 사용]의 출력 JPEG를 읽어 크기와 네 모서리의 색·위치를 검사했다. 0°·180°는 1600×1200, 90°·270°는 1200×1600이었다. Chrome은 위 9개 뷰포트와 1366×900 데스크톱에서 **40/40**, WebKit은 iPhone 3개 크기에서 **12/12**였다.
- 최종 로컬 게이트는 typecheck 통과, Vitest 100/100, Vite 격리 빌드 통과, Astryx doctor 26 통과·경고 0·실패 0이었다. 임시 교사의 공유 링크를 닫아 공개 API 404를 확인했고, 계정 삭제 뒤 해당 교사의 영수증·풀이·사진·사례·개인 키 행이 0건이었다.
