# 영수증 ati 버튼과 ATIMATH 탐구 연동 E2E 계획

2026-12-10에 Claude가 UI 통합과 운영 DB 마이그레이션 0010 적용을 확인하고 `ATI_LINK_READY`를 보냈다. 실행 결과는 `docs/agy/LIVE-E2E-REPORT.md`의 ATIMATH 로컬 E2E 항목에 있다.

## 실행 환경

- 모의 서버 단독 검사는 저장소 루트에서 `node --test tests/e2e/mock-atimath.contract.mjs`로 실행한다. Node 내장 테스트 러너가 임의의 루프백 포트에서 양방향 서명을 확인한다. 시험 벡터는 연동 규격 3절에 있다.
- 통합 실행기는 `scripts/mock-atimath.mjs`의 `startMockAtimath({ secret, googleEmail, linkKey, receiptOrigin })`를 호출한다. `secret`은 실행마다 32바이트를 무작위 생성해 base64url로 변환한다. `linkKey`는 `atk1_`와 별도로 생성한 43자를 합친다. `receiptOrigin`은 로컬 학생 프런트엔드 주소다. CLI로 별도 실행할 때는 `ATI_MOCK_SECRET`, `ATI_MOCK_TEACHER_KEY`, `ATI_MOCK_GOOGLE_EMAIL`, `ATI_MOCK_RECEIPT_ORIGIN`을 환경으로 전달하고 `node scripts/mock-atimath.mjs`를 실행한다. 표준 출력에는 로컬 엔드포인트 한 줄이 나온다.
- 끈 Worker에는 연동 플래그를 생략한다. 켠 Worker에만 `ATI_LINK_ENABLED=1`, 시험용 `ATI_BAEUM_LINK_SECRET`, `ATI_LINK_ENDPOINT=mock.endpoint`를 주입한다. `wrangler.jsonc`의 `APP_ENV` 기본값은 `production`이므로 로컬 실행에서 Wrangler 인자 `--var APP_ENV:dev`로 덮어쓴다. 시험 설정은 실행 프로세스에 전달한다. 설정 후 모의 서버에서 서명된 첫 `baeumLinkStatus` 수신을 확인한다.
- 교사는 임시 QA 로그인 컨텍스트, 학생은 인증 저장소가 빈 별도 컨텍스트를 쓴다. 같은 사례에 S·E 핵심 문제와 R 재구성 문항을 발급하고, 다른 사례를 대조군으로 둔다. 화면 E2E에서는 Google 신원이 없는 QA 교사의 `NEEDS_KEY` 응답부터 시작해 연동 키와 동의를 확인한다. Google 자동 연결은 `tests/atiServer.test.ts`의 단위 테스트 결과로 기록한다.
- 브라우저의 ATIMATH 페이지 주소는 계약의 `https://atimath.app`를 쓴다. 학생과 교사의 **각 컨텍스트**에 아래 라우팅을 먼저 설치한다. 새 탭의 첫 요청도 로컬 모의 서버가 답한다. 영수증·교사 API와 WebSocket은 로컬 Worker로 직접 보낸다.

```js
await context.route('https://atimath.app/**', async route => {
  const { pathname, search } = new URL(route.request().url());
  if (!pathname.startsWith('/mini/')) return route.abort();
  const response = await context.request.get(mock.origin + pathname + search);
  try {
    await route.fulfill({ response });
  } finally {
    await response.dispose();
  }
});
```

## 판정할 시나리오

| 항목 | 조작 | 통과 기준 |
| --- | --- | --- |
| 꺼진 상태 회귀 | 기준 배포와 후보 빌드에 같은 QA 영수증·설정값·뷰포트를 사용해 학생 영수증, 교사 설정·발급·제출함을 캡처한다. 애니메이션과 동적 시각은 동일하게 고정한다. | 대응 화면의 차이 0px, 기존 메모장·하단 제출 바 유지, ati UI·외부 요청·모의 서버 호출 0건. 교사 로그인 때 내부 `GET /api/settings/ati → {available:false}` 1건만 허용한다. 설정·다른 탭 이동, 유휴, 학생 화면에서는 추가 조회 0건이다. 0010 열·표 미접근은 Worker 라우트 테스트에서 확인한다. |
| 연결·동의 | QA 교사의 연결 확인에서 `NEEDS_KEY`를 확인한 뒤 키로 연결한다. 모의 서버에서 키 발급 시의 동의 판을 고정하고 현재 판을 바꾸어 두 화면을 비교한다. 없는 키, 준비 전 교사, 연동 중단 응답도 만든다. | 키 발급 때 동의한 판이 현재 판과 같으면 바로 연결된다. 판이 바뀌면 ATIMATH 문구가 그대로 표시되고 체크 후에 활성화된다. 키 마스크·암호 입력, 설정 기본값 저장·다시 열기. 각 오류의 복구 동작 확인. |
| 발급·슬라이드 | 기본 스위치를 바꾸어 S·E·R을 발급한다. 메모장 꺼짐에서 ati를 켜고, 문항 없는 영수증과 교사 미연결 상태도 비교한다. 같은 사례에 문항을 하나 더 발급한다. | ati 켬은 메모장도 켜고 잠근다. S·E는 같은 수업·슬라이드, R은 같은 수업의 다른 슬라이드, 다른 사례는 다른 수업. 기존 슬라이드 ID·내용 유지. `mock.runs`의 블록에 정답·해설·배점 없음. |
| 학생 입장·복귀 | ready와 pending에서 주 버튼을 누른다. 새 페이지 생성 여부와 같은 탭의 이동을 관찰한다. 503·동의 오류에서는 재시도하고, 성공 뒤 「영수증으로」와 브라우저 뒤로 가기를 각각 쓴다. | 초기 메모장·고정 바 접힘, 대기 중 중복 클릭 방지. 실패 시 안내·메모장 펼침·재시도. 입장 결과에서 토큰 해시 일치, 문항별 screenId와 돌아갈 6자리 코드 일치, 프래그먼트 즉시 제거. 돌아오면 최신 획·제출 상태·단계 탭 반영. 토큰을 HAR·콘솔·스크린샷 파일명·리포트에 남기지 않는다. |
| 필기와 제출 | 아래 순서로 학생과 교사 획을 보내고 배움잇다 학생·교사 화면을 함께 열어 둔다. 같은 제출을 한 번 더 보내고 이어서 새 시도를 제출한다. | 학생·교사 캔버스와 워크스페이스의 ID·작성자·좌표 일치, 상대편 WebSocket에 `from=atimath`. 제출함·단계 탭·다시보기에 반영. 재전송은 제출 횟수 유지, 새 시도는 1 증가. 배움잇다에서 채점하고 콜백 응답에는 채점 결과 없음. |
| 유실·범위·이력 | 서로 다른 QA 노트에서 정상 확인 저장, open 응답 폐기, `keepIds`, 9쪽 경계, 지난 seq를 각각 비교한다. | 아래 필기 대조군의 저장 ID·서버 이력과 일치. HTTP 성공 응답과 실제 저장 상태를 각각 기록한다. |
| 교사 탐구 화면·종료 | 제출함·사례 학생 풀이·함께 필기에서 「탐구에서 보기」를 연다. 공유를 하나씩 끄고, 마지막 공유 해제 뒤 동일 링크로 기존 콜백을 다시 보낸다. | 새 탭 대시보드의 수업·참가자·슬라이드 일치, `noopener noreferrer`, 로그인 안내. 다른 활성 영수증이 있는 동안 수업 유지. 마지막 해제 후 close, 기존 링크의 서명된 콜백 410, 학생 열기 404. 별도 QA 비밀로 서명한 정상 형식 요청은 401이고 획·제출 횟수 불변. |
| 모바일 | `tests/e2e/student-notes-plan.mjs`의 `studentNotesPlan().matrix`를 사용한다. 폰 6종·Fold 펼침·태블릿 3종 × 세로·가로 × Chrome·WebKit = 40개 조합이다. | 학생 주 버튼 높이 52px 이상, 터치 대상 44px 이상, 가로 넘침 0px. 접힘·펼침 시 하단 바, 설정 체크박스·발급 스위치·대시보드 링크의 실제 누름 위치, 처리되지 않은 페이지 오류를 조합별로 기록한다. |

학생 입장 때는 추가로 8초를 넘기는 지연 응답을 주어 대기 문구가 바뀌는지 본다. 클릭 전 DOM의 링크·제목·접근성 이름, 두 앱의 요청 URL·Referer 및 배움잇다 브라우저 저장소에 학생 토큰이 나타나면 실패다. 일치 여부만 메모리에 기록한다.

### 필기 교환의 대조군

`createAtiCallbacks({ workerOrigin, secret })`는 로컬 Worker에 서명된 HTTP 요청을 보내고 원래 응답을 돌려준다. 노트별 `seq`는 시나리오가 관리한다. 서명 방향은 `atimath>baeum`, 대상은 `POST <pathname>`이다. 재구성 문항 경로는 콜론을 `%3A`로 인코딩한 상태에서 서명한다.

1. **정상 왕복.** 학생이 배움잇다에서 A를 그린 뒤 `openAndConfirm(linkId, noteKey, { seq: 1, strokes: [] })`를 호출한다. open 응답에 A가 있고 seq 2의 확인 save에 A가 실렸는지 본다. `confirmed`에 새 학생 획 B와 교사 획 C를 더한 전체 배열을 seq 3의 `ink(..., { mode: 'save', ... })`로 보낸다. 이후 A만 뺀 전체 저장에서는 A만 지워져야 한다. 새로고침 후에도 B·C의 ID와 작성자가 유지되어야 한다.
2. **open 응답 유실.** 별도 노트에 A를 그리고 `ink`로 빈 open을 보낸 뒤 응답을 폐기한다. 확인 save 없이 더 높은 seq로 빈 save를 보내도 A가 남고 pending에 집계되어야 한다. 이 경로에서는 `openAndConfirm`을 부르지 않는다.
3. **범위·보존.** y=5400 경계 안의 획, 한 점이라도 y>5400인 획, 10쪽의 획을 배움잇다에 준비한다. open에는 교환 가능 획만 있다. 확인 후 빈 save를 해도 범위 밖 획들은 원래 페이지에 남는다. 이미 교환한 획을 `keepIds`에만 보낸 경우에도 그 획이 유지된다. 지난 save를 같은 seq로 보내면 409와 저장 상태·이력 불변을 확인한다.
4. **제출.** `mode:'submit'`인 필기를 먼저 보내고 `submit(linkId, payload)`를 호출한다. `eventId`는 `runId:participantId:screenId:attempt`로 만든다. 재전송은 같은 본문을 쓰고, 새 시도는 attempt와 eventId를 함께 바꾼다. 재구성 문항의 선택 답과 핵심 문제의 단답을 각각 확인한다.

검증 후 임시 링크를 닫고 QA 공유·연동 설정·키·계정 및 실행 중인 로컬 프로세스를 정리한다. 실제 실행 결과와 재현 절차는 `docs/agy/LIVE-E2E-REPORT.md` 맨 위에 기록하고 `CODEX_ATI_LINK_DONE`을 보낸다.

