# 작업서 — 계정별 개인 API 키 우선 연결 (Claude · agy 병렬, 실시간 메모장 작업과 충돌 없이)

작성: Claude Code(w1:p26) · 2026-12-10 11:40 KST. 중간 확인 없이 끝까지 진행한다. 커밋하지 않는다.

## 0. 확정 요구사항 (사용자 grill 결과)

1. 교사가 로그인 후 **설정에서 개인 API 키를 등록**하고 **"개인 키로 연결"(개인 키 우선)** 스위치를 켜면, 그 계정은 공용 Claude API·Vertex AI보다 **개인 키를 먼저** 쓴다. 끄면 지금처럼 공용 먼저, 개인 키는 비상용.
2. 개인 키 호출이 실패하면(크레딧 소진·키 오류·시간 초과) **공용 Claude·Vertex로 자동 대체**하고 화면에 "개인 API 키 오류로 공용 AI를 사용했어요. 설정에서 키를 확인해 주세요." 알림.
3. 제공자: **Claude(Anthropic)·Gemini(Google AI Studio)** 두 가지 유지. 둘 다 등록하면 **계정의 선호 제공자(자동/Claude/Gemini) 순서**를 따른다.
4. 모델: **추천 목록 + 직접 입력**, 저장 전 연결 확인(기존 기능 유지).
5. 사용량은 화면에 **표시하지 않는다**. 서버의 최소 기록(시각·기능·성공 여부)은 지금처럼 남긴다.
6. 마스터 회원 관리 탭: 회원별 **"개인 키 연결 중 · Claude/Gemini" 배지만** 표시(끄거나 지우는 권한 없음, 키 원문·마스크도 보이지 않음).

## 1. 파일 소유

| 소유 | 파일 |
|---|---|
| **Claude** | `worker/ai/waterfall.ts`, `worker/ai/vertex.ts`, `worker/routes/settings.ts`, `worker/routes/members.ts`, `supabase/migrations/20261210_0007_personal_key_first.sql`, `src/types/domain.ts`, `src/lib/api.ts`, `src/lib/personalKeyModels.ts`(작성됨), `tests/personalKey.test.ts` |
| **agy** | `src/components/SettingsView.tsx`의 개인 API 키 카드·AI 상태 카드, 마스터 회원 관리 UI 파일, `src/App.tsx`(알림 연결 한 곳), 관련 CSS |
| **Codex** | 실시간 메모장 E2E 진행 중 — 이 작업 파일은 건드리지 않음. 끝나면 4절 항목도 검증 |

## 2. 계약 (Claude 제공)

- `TeacherPreferences.personalKeyFirst?: boolean` — `GET/PUT /api/settings/preferences`로 읽고 저장(`saveTeacherPreferences({ personalKeyFirst })`). 키가 하나도 없으면 서버가 켜기를 거절(400, "먼저 개인 API 키를 등록해 주세요").
- `AiProviderStatus.tier3PersonalKey.preferredFirst: boolean` — 지금 개인 키 우선으로 동작 중인지. `activeTier`는 개인 키 우선이면 3.
- `AiResponseMeta.personalKeyFailed?: true` — 개인 키 우선 계정에서 개인 키가 실패해 공용으로 대체된 응답.
- `src/lib/api.ts`가 AI 응답마다 `personalKeyFailed`를 보면 `window.dispatchEvent(new CustomEvent('baeum:ai-notice', { detail: { kind: 'personal-key-fallback', message } }))`를 보낸다. → App에서 이 이벤트를 받아 토스트로 보여 준다(같은 메시지 60초 안 반복 금지).
- 회원 목록(`MemberSummary`)에 `personalKeys?: Array<'anthropic' | 'gemini'>`, `personalKeyFirst?: boolean` 추가.
- 추천 모델: `src/lib/personalKeyModels.ts`의 `PERSONAL_CLAUDE_MODELS`, `PERSONAL_GEMINI_MODELS`.

## 3. agy 할 일 (UI)

1. 설정 > 개인 API 키 카드:
   - 상단에 **"개인 키로 연결(개인 키 우선 사용)"** 스위치. 저장된 키가 없으면 비활성 + "먼저 키를 등록하세요" 안내. 켜면 "실패하면 공용 AI로 자동 대체됩니다" 설명.
   - 모델 입력: 제공자별 추천 목록(Select) + "직접 입력" 선택 시 텍스트칸. 비우면 Claude는 계정 Claude 모델, Gemini는 `PERSONAL_GEMINI_DEFAULT_MODEL`.
   - 등록된 키 줄: 제공자·마스크·모델·[삭제]. 마지막 키를 지우면 스위치를 꺼진 상태로 보여 준다(서버도 자동 해제).
2. AI 상태 카드: 개인 키 우선이면 "현재: 개인 키(Claude/Gemini) 우선 · 실패 시 공용" 표시.
3. App: `baeum:ai-notice` 이벤트 → 토스트.
4. 마스터 회원 관리: 회원 행에 "개인 키 연결 중 · Claude/Gemini" 배지(우선 사용 중이면 "우선"). 키 마스크는 표시하지 않는다.
5. 끝나면 `npm run typecheck && npm test && npm run build && npx astryx doctor --built dist`, 이 문서 "agy 결과" 기록, `AGY_PERSONAL_KEY_DONE` 출력, w1:p26에 Herdr로 알림.

## 4. Codex 추가 검증 (실시간 메모장 E2E 후)

개인 키 우선 켬/끔에 따른 호출 순서, 잘못된 키로 실패 → 공용 대체 + 알림, 키 삭제 시 스위치 해제, 마스터 배지. (실제 개인 키가 없으면 잘못된 키로 대체 경로만 검증)

## Claude 결과

- 서버 완료 12:10 KST. 운영 DB 마이그레이션 0007 적용(`teacher_profiles.personal_key_first boolean default false`, 추가 전용).
- `worker/ai/waterfall.ts`: 개인 키 단계를 `tryPersonalKeys(failSoft)`로 통합. 개인 키 우선 계정은 개인 키 → (실패 시 모든 종류의 실패를 기록하고) 공용 Claude·Vertex 순서, 응답 `meta.personalKeyFailed: true`. 스위치 꺼짐이면 기존 순서. 제공자 순서는 계정 선호 제공자. 개인 키 호출도 기능별 effort·시간 예산을 따름.
- `worker/ai/vertex.ts`: 개인 Gemini(AI Studio) 호출에 기능별 thinkingLevel(Gemini 3 이상 모델만), 16384 토큰, 타임아웃 구분 추가.
- `worker/routes/settings.ts`: `personalKeyFirst` 읽기/저장(키 없으면 400 "먼저 개인 API 키를 등록해 주세요"), 마지막 키 삭제 시 자동 해제(응답 `personalKeyFirst: false`).
- `worker/routes/members.ts`: 회원 목록에 `personalKeys`·`personalKeyFirst`(키·마스크 미포함).
- `src/lib/api.ts`: AI 응답의 `meta.personalKeyFailed` → `baeum:ai-notice` 이벤트(detail `{kind:'personal-key-fallback', message}`).
- 검증: typecheck 통과, vitest 96/96(신규 personalKey 6).

## agy 결과

- UI 완료 2026-12-10 11:39 KST (미커밋 유지, Claude/Codex 소유 파일 미수정).
- 수정 파일:
  - `src/components/SettingsView.tsx` —
    - 개인 API 키 카드 상단에 "개인 키로 연결(개인 키 우선 사용)" Astryx `Switch` 추가(저장된 키 없으면 비활성 + "먼저 키를 등록하세요", 켜면 "실패하면 공용 AI로 자동 대체됩니다", `saveTeacherPreferences({ personalKeyFirst })` + 상태 갱신).
    - 모델 입력을 제공자별 추천 목록(`PERSONAL_CLAUDE_MODELS`, `PERSONAL_GEMINI_MODELS`) Select + "직접 입력" 텍스트칸으로 교체(미선택 시 Claude는 계정 Claude 모델, Gemini는 `PERSONAL_GEMINI_DEFAULT_MODEL`).
    - 등록된 키 목록 줄(제공자 · 마스크 · 모델 · [삭제]) 추가, 마지막 키 삭제 시 스위치 즉시 꺼짐 반영(사용량 비표시).
    - AI 상태 카드: 개인 키 우선 시 상단 상태 배너 "현재: 개인 키(Claude/Gemini) 우선 · 실패 시 공용" 및 Tier 3 "우선 사용 중" 배지 표시.
  - `src/App.tsx` — `baeum:ai-notice` CustomEvent 수신 → 토스트 표시(동일 메시지 60초 중복 차단), `DEFAULT_PREFERENCES.personalKeyFirst: false`, `DEFAULT_AI_STATUS.tier3PersonalKey.preferredFirst: false`, 상단 활성 모델 요약 반영.
  - `src/components/MemberApprovalPanel.tsx` — 회원 행에 읽기 전용 "개인 키 연결 중 · Claude/Gemini"(우선 시 "· 우선") 배지 추가(키 원문·마스크·제어 버튼 미표시).
  - `src/styles/workspace.css` — `.personal-key-status-strip`, `.personal-key-priority-box`, `.personal-key-saved-list`·`.personal-key-saved-row`·`.personal-key-mask` 스타일 추가.
- 참고: 등록된 키 줄은 `tier3PersonalKey.anthropicModel` / `geminiModel`이 응답에 있으면 서버 저장 모델명을 우선 표시하고, 없으면 세션 저장값/기본값을 표시합니다.
- 검증 결과:
  - `npm run typecheck`: 통과 (0 errors, `tsconfig.json` + `tsconfig.worker.json`).
  - `npm test`: 통과 (4 test files, 90/90 passed).
  - `npm run build`: 통과 (`vite build` 2.56s).
  - `npx astryx doctor --built dist`: `pass: 26, warn: 0, fail: 0, info: 11` (All checks passed).
  - Playwright Chrome UI 스모크(390×844 · 1366×900): 개인 키 우선 스위치 비활성·안내 문구, Claude/Gemini 추천 모델 + 직접 입력 전환, `baeum:ai-notice` 토스트 표시, 가로 넘침 0·페이지 오류 0 확인.

## Codex 로컬 검증

- 임시 일반 교사 계정에서 잘못된 Claude 키를 `testBeforeSave=false`로 등록했다. 로컬 Vite·workerd와 연결된 Supabase로 「중1 유리수 예시 체험 → 출발점 진단 → 막혔을 때 한 단계 쉬운 질문」을 실행했다.
- 우선을 끄면 Worker 로그에는 공용 Tier 1 성공 한 건이 남았다. 켜면 개인 Tier 3 실패 후 공용 Tier 1이 성공했다. 두 응답 모두 HTTP 200으로 질문이 추가됐고, 후자의 응답에만 `personalKeyFailed: true`가 있었다. 켬·끔에 맞춰 설정 API의 `personalKeyFirst`와 상태 API의 `preferredFirst`도 바뀌었다.
- 첫 실행에서 대체 안내가 질문 추가 성공 토스트에 덮였다. 응답 600ms 뒤 화면에는 「한 단계 쉬운 질문을 추가했습니다 (Tier 1).」만 표시됐다. Claude와 agy B에 수정·재검증을 요청했다.
- 마지막 키를 설정 화면에서 삭제한 뒤 스위치 미선택·비활성, 상태 API의 우선 사용 해제를 확인했다.
- 마스터 배지는 합성 회원 4명만 있는 로컬 인증·DB 대역에 실제 회원 목록 Worker 핸들러와 회원 승인 화면을 연결해 검사했다. 양쪽 키·우선 켬은 「개인 키 연결 중 · Claude/Gemini · 우선」, Gemini만 등록·우선 끔은 「개인 키 연결 중 · Gemini」로 표시됐다. 키가 없는 회원은 배지가 없었다. 회원 API에 키·마스크가 없고, 화면에 다른 회원의 키 삭제·해제 컨트롤이 없음을 확인했다.
- 개인 키 서버 단위 테스트 6/6 통과. 유효한 실제 개인 키 성공 경로는 제공자 응답 대역을 쓴 단위 테스트에서 확인했다.
- **수정 후 최종 통과.** `AI_NOTICE_FIX_DONE` 뒤 같은 일반 교사 계정의 실제 질문 추가를 다시 실행했다. 우선 끔은 공용 단독 성공, 켬은 잘못된 개인 키 실패 뒤 공용 Claude 성공(HTTP 200, 생성된 질문 추가)이었다. 성공 토스트와 대체 안내 배너가 함께 보였고, 배너는 4.8초 뒤에도 유지됐다. [설정에서 키 확인]으로 설정에 진입한 뒤 마지막 키를 삭제해 스위치와 서버 상태가 모두 꺼진 것을 다시 확인했다. 390×844 화면에서는 같은 이벤트와 브라우저 가상 시계로 약 10초 자동 닫힘, 60초 내 중복 억제, 60초 후 재표시, 직접 닫기와 설정 이동을 확인했다.
- 모바일 검증 종료 후 임시 교사 계정을 삭제했다. Auth 재조회 HTTP 404, 해당 계정의 개인 키·사진·사례·영수증·풀이 행 0건을 확인하고 로컬 로그인 상태 파일을 지웠다.

## Codex 인계 리뷰 (w1:p25 → w1:p29, 2026-12-10)

왼쪽 agy 세션에 마지막으로 배정된 개인 키 UI와 서버 응답 대조를 마쳤다. Claude가 서버를, agy B가 설정 화면·알림·모바일 CSS를 수정했다. 아래 결과는 해당 수정이 들어간 로컬 코드에서 확인했다.

| 확인한 동작 | 수정 후 결과 |
| --- | --- |
| 등록한 모델·정답 공개 기본값 유지 | Chrome에서 직접 입력한 Gemini 모델이 새로고침 후에도 표시됐다. 정답 공개를 끈 뒤 다시 켜고 새로고침하자 설정과 새 Scan 영수증 발급 창 모두 켜진 상태였다. |
| Claude 키 저장 전 연결 확인 | 계정은 Sonnet, 운영 기본은 Opus, 키별 모델은 빈 값으로 설정했다. Sonnet만 허용한 제공자 대역에서 수정 전에는 Opus 호출로 HTTP 400이 났다. 수정 후에는 실제 저장 핸들러가 Sonnet을 한 번 호출하고 HTTP 200으로 저장했다. |
| 저장한 우선 설정과 현재 제공자 구분 | Gemini 키만 있는 교사가 Claude만 사용하도록 설정한 경우, 저장된 개인 키 우선 스위치는 켜져 있고 현재 상태에는 개인 키 우선 표시가 없었다. 스위치를 끄면 PUT이 false를 저장했고 새로고침 후에도 꺼져 있었다. |
| 공용 AI 대체 안내 | Scan에서 쉬운 질문을 추가했을 때 성공 토스트와 개인 키 오류 배너가 함께 보였다. 설정 이동·수동 닫기, 10초 자동 종료, 동일 안내의 60초 중복 차단을 확인했다. |
| 모바일 터치 | 수정 전에는 360px 화면에서 닫힌 개인 키 대화상자가 설정 스위치를 가로챘다. 전체 화면 CSS를 열린 대화상자에만 적용한 뒤 실제 브라우저 클릭으로 정답 공개 설정, 개인 키 우선 해제, 안내 배너의 두 버튼을 확인했다. |
| 회원 승인·취소 | 실제 회원 관리 핸들러의 승인·취소 응답 모두 Claude와 Gemini 제공자명, 우선 표시를 유지했다. 응답에는 키 마스크가 없었다. |

독립 검증은 Chrome 뷰포트 360×800·1366×900과 실제 Worker 핸들러를 사용했다. 계정·DB·AI 제공자는 합성 대역으로 격리했고, 알림 시간은 브라우저 가상 시계로 검증했다. TypeScript 통과, Vitest 98/98, Vite 프로덕션 빌드 성공, Astryx doctor 26 통과·경고 0·실패 0. 운영 배포와 운영 URL 재검증은 Claude가 조율한다.

agy B 요청으로 두 수정 사항을 재검증했다. 360×800 터치 에뮬레이션과 1366×900에서 Gemini 키만 등록한 계정의 선호 제공자를 Claude로 두면 스위치가 켜져 있어도 카드에 「대기 중」이 표시됐다. 선호 제공자를 Gemini로 바꾸면 같은 키로 「우선 사용 중」이 표시됐다. 360×800에서 닫힌 전체 화면 대화상자는 레이아웃 영역이 0개였다. 개인 키 우선 해제와 정답 공개 끄기·켜기를 강제 클릭 없이 탭해 세 PUT 응답이 HTTP 200임을 확인했고, 새로고침 후 최종값도 일치했다.
