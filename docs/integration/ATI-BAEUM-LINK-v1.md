# 배움잇다 ↔ ATIMATH 탐구 연동 규격 v1

작성: Claude Code(배움잇다 w1:p26) · 2026-12-10. 상태: **합의본** — ATIMATH 쪽 검토(`ATIMATH-CONTRACT-REVIEW.md`, 필수 12·제안 9)와 배움잇다 답(획 id 교집합, 범위 규칙, open 뒤 확인 저장, 서술형 답)을 반영했다. 두 저장소가 같은 내용으로 가진다(배움잇다 `docs/integration/`, ATIMATH `docs/independent/baeum-link/`). 바꿀 때는 양쪽 창이 합의하고 두 사본을 함께 고친다.

- **배움잇다**(BR): 질문 영수증. Cloudflare Worker `https://baeum-receipt.baeum-receipt.workers.dev`(학생 주소 `https://re.atimath.app`는 이 Worker로 가는 Vercel 재작성), Supabase `ulalbgywprzdsiqmffvj`.
- **ATIMATH**(AM): ATI 수학 Mini+ `https://atimath.app`, Supabase Edge Function `mini-classroom`, Supabase `loondnftpwyqaqtndkfc`.

## 1. 사용자 결정 (2026-12-10, 바꾸지 않는다)

1. 학생 영수증의 **「ati」 버튼**으로 ATIMATH에 들어가 영수증 문항을 **탐구 슬라이드처럼 보고 푼다.** ATIMATH는 다른 사이트 안에 끼워 넣을 수 없으므로 이동한다.
2. **학생 사례당 탐구 1개**: 같은 학생·같은 문제의 영수증(S·E·F·R)이 ATIMATH 수업(run) 하나를 함께 쓴다. 핵심 문제 슬라이드 1개 + 재구성 문항마다 슬라이드 1개. 각 영수증의 ati 버튼은 그 영수증 문항의 슬라이드로 바로 간다. (사례에 연결되지 않은 영수증은 영수증 1장 = 수업 1개)
3. **교사 계정 연결은 두 방식 모두**: 두 앱에 같은 구글 계정이면 자동, 그리고 ATIMATH에서 발급한 **연동 키**를 배움잇다 설정에 붙여넣는 방식.
4. **ATIMATH에서 제출하면 영수증 제출**이다: 배움잇다 영수증·제출함에 제출 여부, 학생이 낸 답, 배움잇다 정답으로 채점한 결과(학생 공개는 배움잇다 기존 설정)를 표시하고, 교사는 「탐구에서 보기」로 그 학생·그 슬라이드의 ATIMATH 대시보드로 간다. **정답은 ATIMATH로 넘기지 않는다**(문제만).
5. **필기는 옮길 때 주고받는다**: ATIMATH 슬라이드의 풀이 노트를 열면 배움잇다 메모장 필기가 그대로 있고, ATIMATH에서 쓰는 동안 자동 저장(약 10초)·제출·나갈 때 그 필기가 배움잇다 메모장(교사 화면·다시보기 포함)으로 온다. 학생이 ATIMATH를 열어 둔 동안 배움잇다 쪽에서 쓴 필기는 풀이 노트를 다시 열 때 보인다. 기본으로 푸는 곳은 ATIMATH다.
6. ATIMATH의 학생 별칭은 **배움잇다의 번호·별칭**(교사가 사례에 적은 값, 실명 금지)을 넘긴다. 학생은 이름 입력 없이 들어간다.
7. 영수증 이미지(QR) 인식 가져오기는 이번 범위가 아니다.
8. 배포는 진행한다. **개인정보 처리방침은 지금 고치지 않고, 필요한 개정 내용을 각 저장소에 로컬로만 기록해 두었다가 나중에 한 번에 개정한다**(사용자 지시). 운영 스위치를 켜는 시점은 사용자가 정한다.

## 2. 큰 그림

```
교사(배움잇다)  ── 설정: ATIMATH 연동 켜기(계정 확인·보호자 동의 확인) ─────────────▶ AM: baeumLinkStatus
교사(배움잇다)  ── 영수증 발급(「ATIMATH 탐구로 풀기」 켬) ── BR: 링크 만들기/슬라이드 추가 ─▶ AM: baeumLinkUpsert
학생(영수증)    ── ati 버튼 ── BR: POST /api/public/receipts/:token/ati/open ─▶ { url }
학생            ── url ──▶ AM: /mini/baeum/<runId>#t=…&s=…&c=…  (이름 입력 없이 그 슬라이드로)
AM 서버         ── 풀이 노트 열 때(open → 반영 → 확인 save)·자동 저장·제출·나갈 때 ── 필기 ─▶ BR: …/notes/:noteKey/ink
AM 서버         ── 제출(아웃박스 + 재시도) ──────────────────────▶ BR: …/submissions
교사(배움잇다)  ── 제출함 「탐구에서 보기」 ──▶ AM: /mini/runs/<runId>/dashboard?view=student&…
BR              ── 마지막 영수증이 꺼지거나 만료 ──────────────────▶ AM: baeumLinkClose
```

브라우저는 다른 출처의 API를 부르지 않는다. 두 서버끼리만 통신한다(양쪽 CSP·CORS 변경 없음, 링크 이동만).

## 3. 서버 간 인증과 전송

- 공용 비밀 `ATI_BAEUM_LINK_SECRET`(32바이트 이상 무작위, base64url)을 배움잇다 Worker 비밀과 ATIMATH Edge 비밀에 **같은 값**으로 둔다. 운영자가 한 번 만든다. 저장소·로그·응답·Herdr 메시지에 남기지 않는다.
- 모든 서버 간 요청은 아래 헤더를 붙인다.

```
Content-Type: application/json          (정확히 이 값 또는 "; charset=utf-8". ATIMATH는 다르면 415)
X-Ati-Link-Timestamp: <유닉스 초>
X-Ati-Link-Signature: v1=<hex( HMAC-SHA256( secret, base ) )>

base = "v1\n" + timestamp + "\n" + direction + "\n" + target + "\n" + sha256hex(rawBody)
direction = "baeum>atimath" | "atimath>baeum"
target    = BR→AM: "POST " + action           (예: "POST baeumLinkUpsert")
            AM→BR: METHOD + " " + pathname    (예: "POST /api/integrations/ati/v1/links/<linkId>/submissions", 쿼리 제외, 경로는 보낸 그대로의 퍼센트 인코딩)
```

- **서명한 바이트를 그대로 보낸다**(서명 뒤 다시 직렬화하지 않는다). 받는 쪽도 받은 원문 바이트로 검사한다.
- BR→AM 요청에는 `Authorization`·`X-Mini-Guest`·`Origin`·`apikey` 헤더를 **붙이지 않는다**(`mini-classroom`은 `verify_jwt` 꺼짐, 허용 목록 밖 `Origin`은 403).
- 받는 쪽: 시각 차이 300초 초과 거절, 서명은 상수 시간 비교, **사용자 인증보다 먼저** 검사. 실패는 `401`(ATIMATH 코드 `BAEUM_AUTH`), 이유를 본문에 자세히 쓰지 않는다.
- 재전송 대비: 변경 요청은 모두 멱등이다(`link.id`, `eventId`, 필기 `seq`).
- 본문은 양방향 모두 1 MiB 이하.
- 시험 벡터(비밀 `test-secret-do-not-use-0123456789abcdef`, timestamp `1796900000`) — 양쪽에서 일치 확인됨:
  - BR→AM 본문 `{"action":"baeumLinkStatus","teacher":{"mode":"google","email":"teacher@example.com"}}` → 본문 해시 `ecc8e1989bfbfa08e3e410e6d8b3fe4ccc24f2d5bd753d7f032c86d43c7e5da7`, 서명 `4942525dd4eb766bfe6ea6b3ef87b5bb9c21c48b8e5cdbcb7719e8ddd4e24fa6`
  - AM→BR `POST /api/integrations/ati/v1/links/11111111-2222-4333-8444-555555555555/submissions`, 본문 `{"eventId":"evt_1","noteKey":"problem","attempt":1,"submittedAt":"2026-12-10T10:00:00.000Z","answer":{"text":"3"}}` → 본문 해시 `39710cf1d1c75023656b57805ace5bab0bf167ffbecdddc05d43a6db9740766a`, 서명 `043efef56eece4f5960953b5dd11b74b65e9c50bb553f0e3f728dbfc82de0401`

### 응답과 오류

- ATIMATH(BR→AM): 성공 `200 { "data": … }`, 실패는 **HTTP 상태 + `{ "error": { "code", "message" } }`**. 배움잇다는 상태와 `code`로 판단한다. `429 RATE_LIMITED`(`Retry-After`)·`503 BUSY`·DB 일시 오류는 재시도, `413 TOO_LARGE`·`415 CONTENT_TYPE`은 재시도하지 않는다.
- 배움잇다(AM→BR): 6절 표.

### 교사 식별 (BR→AM 요청의 `teacher`)

- `{ "mode": "google", "email": "<소문자 이메일>" }` — 배움잇다가 **구글 로그인으로 확인된** 계정일 때만 보낸다(매직링크만 쓴 계정은 보내지 않는다). ATIMATH는 `auth.identities`에서 provider `google`이고 이메일이 같은 교사를 찾는다. 이메일·비밀번호로만 가입한 ATIMATH 교사는 `BAEUM_NO_TEACHER`가 되므로 배움잇다가 연동 키를 안내한다.
- `{ "mode": "key", "key": "<연동 키>" }` — 교사가 ATIMATH에서 발급해 배움잇다 설정에 붙여넣은 키. 형식 `^atk1_[A-Za-z0-9_-]{43}$`. ATIMATH는 SHA-256만 저장하고 한 번만 보여 준다. **교사당 유효한 키 1개**(새로 발급하면 이전 키 폐기 → `BAEUM_NO_TEACHER`). 배움잇다는 개인 API 키와 같은 방식(AES-256-GCM)으로 암호화 저장하고 화면에 다시 보여 주지 않는다.
- 키가 있으면 키를 쓰고, 없으면 구글 이메일을 쓴다. 어느 쪽이든 ATIMATH는 그 교사가 수업을 열 수 있는 상태(승인·약관·학교 이용약정)인지 기존 규칙대로 확인한다. 빠지면 `BAEUM_TEACHER_NOT_READY`(`message`에 교사가 할 일 한 문장).

### 보호자 동의 확인

ATIMATH `createRun`이 요구하는 교사의 확인을 자동 수업에도 남긴다. 문구의 주인은 ATIMATH다(판 번호 `BAEUM_CONSENT_VERSION`, 처음 값 `"2026-12-10"`. "영수증마다 수업이 자동으로 열린다"는 점을 문구에 밝힌다).

- `baeumLinkStatus` 응답이 `consent: { required, version, text }`를 준다. 배움잇다 설정 화면은 **그 문구를 그대로** 체크박스 옆에 보여 주고, 교사가 체크한 시각을 저장한다.
- `baeumLinkUpsert`는 `consent: { confirmed: true, version, at }`를 보낸다. 판이 지금과 다르면 `BAEUM_CONSENT_STALE`, 없으면 `BAEUM_CONSENT_REQUIRED` → 배움잇다는 교사에게 다시 확인을 받는다.
- 연동 키 방식: 키를 발급할 때 ATIMATH 화면에서 같은 문구로 확인을 받고 그 판을 키와 함께 저장한다. 그 판이 지금 판이면 `required: false`이고 `baeumLinkUpsert`의 `consent`는 없어도 된다. 구글 방식은 늘 `required: true`.
- 나중에 처리방침을 통합 개정하면 ATIMATH가 판을 올리고, 두 앱 모두 다시 확인을 받게 된다.

## 4. BR → AM (Edge Function `mini-classroom`의 새 action)

요청: `POST https://loondnftpwyqaqtndkfc.supabase.co/functions/v1/mini-classroom` 본문 `{ "action": "...", ... }`, 3절 서명. ATIMATH 스위치(`MINI_BAEUM_LINK=on`)가 꺼져 있으면 모든 action이 `503 BAEUM_LINK_DISABLED`.

### 4-1. `baeumLinkStatus`

```jsonc
// 요청
{ "action": "baeumLinkStatus", "teacher": { "mode": "google", "email": "t@example.com" } }
// 응답
{ "data": { "linked": true, "teacher": { "displayName": "김○○" },
            "consent": { "required": true, "version": "2026-12-10", "text": "…ATIMATH가 정한 확인 문구…" } } }
```

오류 코드: `BAEUM_NO_TEACHER` · `BAEUM_TEACHER_NOT_READY` · `BAEUM_LINK_DISABLED` · `BAEUM_BAD_REQUEST`.

### 4-2. `baeumLinkUpsert` (멱등: `link.id`)

수업이 없으면 만들고, 있으면 **새 `noteKey` 슬라이드만 뒤에 추가**한다.

```jsonc
{
  "action": "baeumLinkUpsert",
  "teacher": { "mode": "key", "key": "atk1_…" },
  "consent": { "confirmed": true, "version": "2026-12-10", "at": "2026-12-10T09:00:00.000Z" },
  "link": {
    "id": "0b6f5f0e-6d1c-4c59-9d0a-3d7d6f0e9a11",       // 배움잇다가 만든 UUID. 사례(또는 영수증)마다 1개
    "title": "일차방정식의 활용",                        // 단원·문제 제목(학생 정보 없음), 120자 이하
    "student": { "alias": "7번", "number": "" },        // 교사가 적은 번호·별칭 1~40자, number 0~20자. 실명 금지 원칙 동일
    "studentToken": "<소문자 64자리 hex>",              // 배움잇다가 만든 학생 입장 토큰. 한 링크에서 바뀌지 않는다
    "expiresAt": "2027-01-09T09:00:00.000Z",            // 이 링크의 영수증 중 가장 늦은 만료(참고용. 닫기는 4-3으로 알림)
    "slides": [
      { "noteKey": "problem", "title": "핵심 문제",
        "blocks": [ { "kind": "text", "content": "방정식 $2x+3=11$ 을 풀어라." },
                    { "kind": "answer", "format": "text", "prompt": "답" } ] },
      { "noteKey": "variant:9f2c61d0a4b7e835", "title": "재구성 문항", "hint": "양변에서 같은 수를 빼 보세요.",
        "blocks": [ { "kind": "text", "content": "…$…$…" },
                    { "kind": "figure", "spec": { "schemaVersion": "ati-figure/1", "…": "…" }, "alt": "문제 그림" },
                    { "kind": "choices", "choices": [ { "id": "c1", "text": "$1:2$" }, { "id": "c2", "text": "$1:3$" } ] } ] }
    ]
  }
}
```

- `studentToken`: 정규식 `^[0-9a-f]{64}$`. ATIMATH가 저장하는 해시는 **그 64글자 문자열(UTF-8)의 SHA-256 hex**(32바이트 값의 해시가 아님). 시험 벡터: `0123456789abcdef`×4 → `a8ae6e6ee929abea3afcfc5258c8ccd6f85273e0d4626d26c7279f3250f77c8e`. 같은 `link.id`에 다른 토큰이 오면 `BAEUM_BAD_REQUEST`.
- `noteKey`: 배움잇다 노트 키. `problem`(핵심 문제) · `variant:<16자리 hex>`(재구성 문항, 같은 문항이면 같은 키) · 사례 없는 영수증은 `problem`/`reconstructed`. 정규식 `^[a-z]+(:[0-9a-f]{16})?$`.
- **이미 있는 `noteKey`의 내용은 고치지 않는다**(학생 작업이 없어도). ATIMATH 수업의 학습지는 만들 때 고정되고 뒤에 추가만 된다. 같은 `noteKey`에 다른 내용이 와도 무시하고 응답 `slides`에 지금 화면을 준다. (그래서 핵심 문제 글을 나중에 고쳐 발급해도 ATIMATH 슬라이드는 처음 글이다.)
- 블록:
  - `text` — 본문. 수식은 `$…$`·`$$…$$`(두 앱 표기 동일). 4,000자 이하. → ATIMATH 안내 글 `note`
  - `figure` — `ati-figure/1` 규격 객체(두 앱의 `figure/spec.ts`가 바이트까지 같은 파일). 배움잇다가 "그림이 정답을 드러내는지" 검사를 통과한 것만 보낸다. → 그림 `media`(`config.figure`, `alt`)
  - `choices` — 객관식 하나 고르기. 보기 2~10개, `id` 정규식 `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`. → `multiple-choice`(보기 id 유지, 정답 칸 비움). 배움잇다 보기가 이 규칙에 안 맞으면 보기 글을 본문에 넣고 `answer` `text`로 보낸다.
  - `answer` — `format: "text"`(단답 1줄 → `text-input`) · `"math"`(→ `math-input`) · `"essay"`(여러 줄 서술 → `text-input` 여러 줄). `prompt`는 질문 글(4,000자 이하).
  - **한 슬라이드의 응답 블록은 `choices` 또는 `answer` 중 하나뿐.** 정답·해설·배점은 없다(ATIMATH 채점 대상이 아니고 제출 잠금도 없다 — 다시 고쳐 제출 가능).
  - `hint`(1,000자 이하)는 슬라이드 끝의 접힌 안내 글(ATIMATH 재량).
- 한도(넘으면 `BAEUM_LIMIT`): 링크당 슬라이드 20개, 슬라이드당 블록 12개·그중 `figure` 2개, 위 글자 수, 본문 1 MiB. 배움잇다는 20개를 넘는 사례의 새 문항에는 ati 버튼을 띄우지 않는다.
- ATIMATH가 만드는 것: 교사 소유 학습지(슬라이드 = 탐구) + 그 교사의 수업 1개 + **미리 승인된 참가자 1명**(별칭 = `student.alias`, 토큰 해시 = 위 규칙). 승인 대기 없음(`requireApproval: false`), 코드 입장 잠금(`joinLocked: true`), 보호자 동의 확인 시각 기록. 수업 제목 권장 `질문 영수증 · <alias> · <title>`. 교사 「내 수업」에서 배움잇다에서 온 수업임을 알아볼 수 있게 한다(표시 방법은 ATIMATH 재량).
- 슬라이드의 풀이 노트(필기)는 항상 쓸 수 있어야 한다. **연동 수업의 풀이 노트만 5:3 고정 쪽**으로 그린다(7절).

```jsonc
// 응답
{ "data": {
    "linkId": "0b6f5f0e-…", "runId": "…", "activityId": "…", "participantId": "…",
    "entryUrl": "https://atimath.app/mini/baeum/<runId>",
    "dashboardUrl": "https://atimath.app/mini/runs/<runId>/dashboard",
    "slides": { "problem": { "screenId": "…", "index": 0, "created": true,
                             "dashboardUrl": "https://atimath.app/mini/runs/<runId>/dashboard?view=student&screen=<screenId>&student=<participantId>" },
                "variant:9f2c61d0a4b7e835": { "screenId": "…", "index": 1, "created": true, "dashboardUrl": "…" } } } }
```

오류 코드: 4-1의 것 + `BAEUM_CONSENT_REQUIRED` · `BAEUM_CONSENT_STALE` · `BAEUM_LINK_CLOSED`(닫힌 링크에 다시 요청 — 배움잇다는 새 `link.id`로 다시 만든다) · `BAEUM_LIMIT`.

### 4-3. `baeumLinkClose`

배움잇다에서 그 링크의 마지막 영수증이 꺼지거나 만료됐을 때. `{ "action": "baeumLinkClose", "linkId": "…", "reason": "expired" | "revoked" }` → `{ "data": { "closed": true } }`. ATIMATH는 수업을 닫는다(`controls.closed = true`, 학생이 더 쓰지 못함, `leave` 필기는 보내지 않는다). 기록 보관·삭제는 ATIMATH 수업의 기존 규칙을 따른다. 이미 닫혔으면 그대로 성공.

### 4-4. 수업이 끝나거나 바뀐 링크 (2026-12-10 보강)

수업은 배움잇다가 모르는 사이에 ATIMATH에서 끝날 수 있다(교사가 닫음, 교사의 학교 연결·약정 종료로 닫힘, 학교 보관·학년도 말 파기로 삭제). 그래서:

- **배움잇다는 학생이 ati 버튼을 누를 때마다 `baeumLinkUpsert`로 한 번 확인한다**(3초 제한, 슬라이드 전체를 그대로 보냄). 제때 답이 없거나 이 수업과 무관한 거절(`BUSY`·`RATE_LIMITED`·`BAEUM_CONSENT_STALE`·`BAEUM_TEACHER_NOT_READY` 등)이면 가지고 있던 주소를 그대로 준다.
- **닫힌 수업**(사용자 결정 2026-12-10: 「다시 열면 이어서」): 교사가 ATIMATH에서 수업을 닫았으면 ATIMATH는 링크를 그대로 두고 `409 BAEUM_RUN_CLOSED`로 답한다(새 슬라이드가 있어도 더하지 않는다). 배움잇다는 새 링크를 만들지 않고 학생에게 "선생님이 수업을 닫았어요. 다시 열면 이어서 할 수 있어요"를 보여 준다. 교사가 다시 열면 같은 요청이 200이 되고 같은 수업(같은 `runId`)으로 이어지며, 닫힌 동안 더하지 못한 슬라이드도 이때 더한다. 수업이 없어졌는데 링크만 남은 드문 경우에는 링크를 닫고 `409 BAEUM_LINK_CLOSED`로 답한다(배움잇다는 새 `link.id`로 다시 만든다).
- **지워진 수업**: 수업과 함께 링크가 지워졌으면 ATIMATH는 같은 `link.id`로 새 수업을 만들어 200으로 답한다. 배움잇다는 응답의 `runId`·`participantId`·`entryUrl`·`dashboardUrl`·`slides`로 가진 값을 모두 바꾼다(이전 수업의 `screenId`를 남기지 않는다).
- **다시 쓸 수 없는 링크**: `409 BAEUM_BAD_REQUEST`(다른 교사의 링크, 다른 `studentToken`)는 몇 번을 보내도 같다. 배움잇다는 `baeumLinkClose(revoked)`로 그 수업을 닫고 새 `link.id`로 다시 만든다. `400 BAEUM_BAD_REQUEST`(형식 오류)는 여기에 해당하지 않는다.
- **새 수업의 필기**: 새 수업은(새 링크든 같은 링크든) 빈 풀이 노트와 1부터 다시 세는 `seq`로 시작한다. 배움잇다는 6-1의 '주고받은 획'과 마지막 `seq`를 **수업마다**(`linkId`+`runId`) 따로 기억한다. 그래서 새 수업의 첫 `open`은 배움잇다 노트에서 아무것도 지우지 않고, 응답으로 학생의 이전 필기를 받아 이어서 쓴다.

결정(사용자, 2026-12-10): 교사가 ATIMATH에서 닫은 수업은 "다시 열면 이어서". 위 「닫힌 수업」이 그 동작이다.

## 5. 학생 입장 (AM 새 화면)

- 배움잇다가 학생에게 주는 주소: `entryUrl + "#t=" + studentToken + "&s=" + screenId + "&c=" + receiptCode`
  - `#` 뒤는 서버·로그·Referer에 남지 않는다. ATIMATH 화면은 읽은 즉시 주소에서 지운다(`history.replaceState`).
  - `t`: 학생 입장 토큰(= 그 수업의 손님 토큰). ATIMATH는 이름 입력 없이 미리 만들어 둔 참가자로 들어가게 하고, 같은 기기에서 다음부터는 저장된 토큰으로 이어서 한다.
  - `s`: 처음 보여 줄 슬라이드(응답 `slides[*].screenId`). 없거나 모르는 값이면 첫 슬라이드.
  - `c`: 돌아갈 영수증의 6자리 코드. 정규식 `^[2-9A-HJ-NP-Z]{6}$`(대소문자 무시)에 맞을 때만 「영수증으로」 버튼을 `https://re.atimath.app/<c>`로 보여 준다(주소를 통째로 받지 않으므로 임의 사이트로 보내는 데 쓸 수 없다).
- 토큰이 틀리거나 수업이 닫혔으면 이름 입력 화면으로 보내지 말고 "영수증의 ati 버튼으로 다시 들어오세요"를 보여 준다.
- 배움잇다는 이 주소를 **영수증 링크를 가진 사람에게만**(`POST /api/public/receipts/:token/ati/open`) 준다. 영수증 링크와 같은 수준의 비밀이다(1 링크 = 1 학생).

## 6. AM → BR

기준 주소 `https://baeum-receipt.baeum-receipt.workers.dev`(ATIMATH 설정값 `BAEUM_API_ORIGIN`. 요청 본문으로 주소를 받지 않는다). 3절 서명. 응답은 JSON.

| 배움잇다 응답 | 뜻 | ATIMATH 동작 |
|---|---|---|
| `200` | 받음(같은 `eventId` 재전송은 `{ "duplicate": true }`) | 완료 |
| `400` | 형식 오류 | 재시도하지 않음 |
| `401` | 서명 실패·시각 차이 | 재시도(비밀·시계 확인) |
| `404` | 모르는 링크·노트 | 재시도하지 않음 |
| `409` | 필기 `seq`가 지난 것 | 그 요청은 버림 |
| `410` | 링크가 닫힘(영수증이 모두 꺼지거나 만료) | 그 링크의 동기화를 멈춤 |
| `413` | 1 MiB 초과·획 한도 초과 | 재시도하지 않음 |
| `429` · `5xx` · 시간 초과 | 일시 장애 | 재시도 |

### 6-1. 필기 맞추기 `POST /api/integrations/ati/v1/links/:linkId/notes/:noteKey/ink`

`:noteKey`는 퍼센트 인코딩(`variant%3A9f2c…`). ATIMATH는 그 슬라이드 **풀이 노트 층(`notes`)에서 주고받을 수 있는 필기 전체**를 보낸다(학생 + 교사 필기, 7절 조건에 맞는 획만).

```jsonc
// 요청
{ "mode": "open" | "save" | "submit" | "leave",
  "seq": 42,                    // ATIMATH가 링크·노트마다 DB에서 하나씩 늘리는 수. open도 싣는다
  "strokes": [ /* ExStroke[] — 7절 */ ],
  "keepIds": [ "…" ] }          // 배움잇다에서 받았지만 ATIMATH가 담지 못해 들고 있지 않은 획 id(지운 것이 아님). 없으면 생략
// 응답
{ "rev": 17,                    // 배움잇다 노트의 변경 번호
  "pending": 0,                 // 배움잇다에만 있고 ATIMATH가 아직 보내 온 적 없는 획 수
  "strokes": [ /* mode가 "open"일 때만: 합친 뒤 배움잇다의 주고받을 수 있는 필기 전체 */ ] }
```

배움잇다가 합치는 규칙(획 id 기준). 배움잇다는 **"ATIMATH가 가진 획" 목록을 ATIMATH가 보낸 본문에서만 배운다**(`open` 응답으로 준 획을 받은 것으로 치지 않는다 — 응답이 3초 제한으로 버려질 수 있으므로).

1. 본문에 있고 배움잇다에 없는 획 → 추가(작성자는 본문의 `author`). 단, 전에 주고받았고 ATIMATH에서 그대로인데 배움잇다에서 지운 획은 다시 살리지 않는다.
2. 양쪽에 있고 내용이 다른 획 → ATIMATH만 바꿨으면 ATIMATH 것으로, 배움잇다만 바꿨으면 배움잇다 것 유지(다음 `open` 때 ATIMATH로 감), 둘 다 바꿨으면 ATIMATH 것(기본은 ATIMATH). 좌표 차이 0.2 이하이고 모양이 같으면 같은 획으로 본다.
3. ATIMATH가 전에 보내 온 획인데 이번 본문에도 `keepIds`에도 없는 획 → ATIMATH에서 지웠거나 범위 밖으로 옮긴 것 → 배움잇다에서 지움(범위 안으로 돌아오면 새 획으로 다시 추가된다).
4. 배움잇다에만 있고 ATIMATH가 보내 온 적 없는 획 → 그대로 둠(`pending`에 셈). **이런 획은 어떤 경우에도 ATIMATH 요청으로 지워지지 않는다.**
5. `open`이 아닌데 `seq`가 지난번보다 작거나 같으면 `409`(본문 무시). `open`은 늘 받고, 마지막 `seq`를 `max(지난값, 이번값)`으로 갱신한다.

`mode`별 ATIMATH 동작:

- `open` — 브라우저가 풀이 노트를 **열 때마다**(닫힘→열림): ① 자기 필기 대기열 저장 → ② Edge action(`baeumNoteOpen`)이 필기판을 읽어 `open`을 보내고(3초 제한), 응답을 **보낸 획 목록 기준 3자 비교**로 반영(응답에만 있으면 추가, 둘 다 있는데 다르면 교체, 보낸 것에만 있으면 삭제. 그 사이 학생이 새로 그린 획·이미지·범위 밖 획은 그대로) → ③ **곧바로 `save` 한 번**(반영된 전체 필기 — 이 확인 저장에 실린 획부터 "주고받은 획"이 되어, 뒤에 ATIMATH에서 지우면 배움잇다에서도 지워진다) → ④ 필기판 읽기를 깨운다. 배움잇다가 3초 안에 답하지 않으면 지금 필기로 그냥 연다.
- `save` — 필기가 바뀐 뒤 약 10초 동안 더 바뀌지 않으면. 응답의 `strokes`는 없고, 열려 있는 화면을 바꾸지 않는다.
- `submit` — 제출 직전에 한 번(6-2보다 먼저, 실패해도 제출을 막지 않는다). `leave` — 화면을 떠날 때(링크가 닫힌 뒤에는 보내지 않는다).
- `save`·`leave` 실패는 다음 `save`가 전체를 다시 보내므로 따로 쌓아 두지 않는다. 이미 제출해 고정한 사본(`mini_run_work_ink`)은 바꾸지 않는다.

### 6-2. 제출 `POST /api/integrations/ati/v1/links/:linkId/submissions`

학생이 슬라이드를 제출할 때마다(다시 고쳐 또 제출하면 `attempt`가 늘어난 새 사건).

```jsonc
{ "eventId": "<runId>:<participantId>:<screenId>:<attempt>",   // 같은 제출은 같은 값(멱등). 1~128자, [A-Za-z0-9:_-]
  "noteKey": "problem",
  "attempt": 1,                                    // 그 학생·슬라이드의 제출 횟수(ATIMATH 제출 장부)
  "submittedAt": "2026-12-10T10:00:00.000Z",
  "answer": { "text": "3", "format": "text" } }   // format: "text" | "math"(LaTeX 원문) | "essay". 객관식은 { "choiceId": "c2" }. 비웠으면 null
```

응답 `{ "ok": true, "submitCount": 1 }`. 배움잇다는 자기 정답으로 채점해 제출함·영수증에 표시한다. **채점 결과는 ATIMATH로 돌려주지 않는다.** ATIMATH는 아웃박스에 넣고 바로 한 번 보낸 뒤, 실패하면 기존 매분 예약으로 1·2·4·8…분(최대 1시간 간격) 간격으로 24시간까지 다시 보낸다.

## 7. 주고받는 필기 `ExStroke`

배움잇다 메모장 단위로 적는다. ATIMATH가 자기 형식(`src/canvas/types.ts`의 `Stroke`)과 서로 바꾼다.

```ts
interface ExStroke {
  id: string;                      // ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ — 두 앱에서 같은 획은 같은 id
  tool: 'pen' | 'highlighter' | 'line' | 'rect' | 'diamond' | 'ellipse' | 'arrow' | 'text';
  color: string;                   // '#rgb' ~ '#rrggbbaa' 또는 rgb()/rgba()
  width: number;                   // 0 초과 120 이하. 종이 가로를 1000으로 본 굵기
  points: Array<{ x: number; y: number }>;   // 1~4000개. 소수 첫째 자리
  text?: string;                   // tool 'text'일 때 필수, 500자 이하
  fontSize?: number;               // tool 'text', 8~120(같은 단위), 기본 27
  author: 'student' | 'teacher';
  t0?: number; t1?: number;        // 획을 시작·끝낸 시각(유닉스 ms). 배움잇다가 보낼 때만 붙는다
}
```

- **id**: 두 앱 규칙의 교집합(`:` 없음, 64자 이하, 첫 글자 영숫자). 지금 ATIMATH가 만드는 `pen-xxxxxxx-yyyyyyy`와 배움잇다의 `st_…`가 모두 맞는다. 이 규칙에 안 맞는 id의 획은 주고받지 않고 자기 쪽에만 둔다.
- **도구 대응**: ATIMATH `rectangle` ↔ `rect`, 나머지는 같은 이름. `points`는 펜·형광펜은 지나간 점들, 도형·화살표는 [시작, 끝] 두 점, 글자는 [왼쪽 위, 오른쪽 아래] 상자. ATIMATH의 `image`·`hand`·`select`·`eraser`는 주고받지 않는다.
- **좌표**: 연동 수업의 ATIMATH 풀이 노트는 5:3 고정 쪽(바탕 1000×600, 위쪽 정렬). 변환은 `x = 1000·x_AM`, `y = 600·y_AM`, `fontSize = 600·fontSize_AM`(ATIMATH 기본 0.045 ↔ 배움잇다 기본 27), `width = width_AM × 1000/600`. 배움잇다 1쪽 = ATIMATH 쪽, 2쪽부터는 그 아래(`y_AM > 1`).
- **범위**: **모든 점이 `x` 0~1000, `y` 0~5400(9쪽) 안에 있는 획만** 양쪽 모두 보낸다. 벗어난 획은 자기 쪽에만 둔다(배움잇다는 10쪽 아래 필기를, ATIMATH는 쪽 옆·위 필기를 보내지 않는다). 주고받던 획을 범위 밖으로 옮기면 상대 쪽에서는 지워지고, 돌아오면 새 획으로 추가된다.
- **보내지 않는 획**(자기 쪽에만 남김): 위 id·범위에 안 맞는 획, `image`, 점 4,000개 초과, 글자 500자 초과, 색이 `#hex`·`rgb()`/`rgba()`가 아닌 획.
- **시각**: ATIMATH 점 시각은 유닉스 ms가 아니므로 ATIMATH는 `t0`/`t1`을 보내지 않는다. 배움잇다는 받은 순서대로 "지금 직전"에 넣는다(다시보기에서는 저장 묶음 단위로 나타난다). 배움잇다가 보낸 획은 ATIMATH가 순서만 지켜 넣는다.
- **형광펜**: 굵기 10 미만은 옛 형광펜이다(배움잇다가 4.2배 굵고 더 옅게 그린다). ATIMATH는 비슷하게 그리되 **값은 바꾸지 않고 돌려준다.**
- **고치지 않은 획은 받은 값 그대로 돌려준다**(권장: 받은 ExStroke 원본을 획에 붙여 두었다가 그대로 내보내기). 변환을 왕복하며 생기는 작은 오차가 "고친 획"으로 보이지 않게 하기 위해서다. 배움잇다도 좌표 0.2 이하 차이는 같은 획으로 본다.
- 한도: 노트 하나에 획 4,000개·점 80,000개, 요청 본문 1 MiB. 넘으면 `413`.
- 교사 필기: ATIMATH 교사 필기는 `author: "teacher"`로 보내고, 배움잇다에서 온 `teacher` 획은 ATIMATH 교사 필기로 넣는다. 학생은 양쪽 어디서도 교사 필기를 지우지 못한다(각 앱의 기존 규칙).

## 8. 배움잇다가 화면에 주는 것 (참고 — 배움잇다 내부 계약)

- 공개 영수증 응답에 `ati?: { status: 'ready' | 'pending' | 'closed'; items: Array<'problem' | 'reconstructed'> }`.
- `POST /api/public/receipts/:token/ati/open` 본문 `{ item?: 'problem' | 'reconstructed' }` → `{ url }`(5절 주소). 링크가 아직 없으면 이때 만든다.
- 교사: 제출함 항목에 `ati?: { dashboardUrl }`, 발급 요청에 `atiEnabled`, 설정 `GET/PUT /api/settings/ati`.

## 9. 설정값

| 어디 | 이름 | 뜻 |
|---|---|---|
| 둘 다 | `ATI_BAEUM_LINK_SECRET` | 3절 공용 비밀 |
| 배움잇다 | `ATI_LINK_ENABLED` | `"1"`일 때만 기능이 보인다(기본 꺼짐) |
| 배움잇다 | `ATI_LINK_ENDPOINT` | `https://loondnftpwyqaqtndkfc.supabase.co/functions/v1/mini-classroom` |
| ATIMATH | `MINI_BAEUM_LINK` | `on`일 때만 켜짐(기본 꺼짐) |
| ATIMATH | `BAEUM_API_ORIGIN` | `https://baeum-receipt.baeum-receipt.workers.dev` |
| ATIMATH | `BAEUM_RECEIPT_ORIGIN` | `https://re.atimath.app`(「영수증으로」 버튼) |
| ATIMATH | `BAEUM_CONSENT_VERSION` | 보호자 동의 확인 문구의 판(처음 `2026-12-10`) |

## 10. 합의 기록

- 2026-12-10 초안(배움잇다) → ATIMATH 검토 `ATIMATH-CONTRACT-REVIEW.md`: 필수 M1~M12, 제안 S1~S9, 10절 답.
- 배움잇다 답: M1~M8·M10~M12·S1~S9 수용. **M9는 교집합 규칙**(배움잇다 저장 키 `s:<note>:<id>`가 마지막 `:`로 나뉘므로 `:` 불가). 범위 밖으로 옮긴 획은 상대 쪽에서 지워지는 것으로 확정, 범위 규칙은 양쪽 대칭. **`open` 반영 뒤 확인 `save` 추가**(배움잇다 필기가 응답 유실로 지워지지 않게). `answer.format`에 `essay` 추가.
