# 작업서 — 수능형 문항 · 숫자만 바꾸기 · 사진 문제 보존 (Claude · agy A · agy B)

> **변경(23:45)**: agy A·B 세션이 시작 직후 사용 한도에 걸려(파일 변경 없음) **3·4절도 Claude가 직접 진행**한다. 한도가 풀린 뒤 이 작업서로 다시 시작하지 말 것.

작성: Claude Code(w1:p26) · 2026-12-10. 기준: `main` 4d0935a 위 작업 트리(커밋 전 Claude 변경 포함). 중간 확인 없이 끝까지 진행한다. **커밋하지 않는다**(통합·검증·커밋·배포는 Claude 창에서 한 번에). 다른 소유자의 파일이 필요하면 고치지 말고 끝 보고의 "요청"에 적는다.

## 0. 확정 요구사항 (사용자 grill 결과)

1. **사진 문제가 뒷단계에서 사라지는 버그**: S(또는 E)에 넣은 사진을 AI가 읽으면, 읽은 문제(글·그림)를 **바로 사례에 저장해 모든 단계가 쓴다**. 「AI가 읽음 · 확인 전」 표시와 함께 **교사가 언제든 고칠 수 있다**. 서버에 보관된 사진(보관 기간 안)은 **사례를 다시 열면 되살아난다**. 문제 사진이 없으면 **E의 풀이 사진에서 원본 문제도 읽는다**.
   - 원인(참고): 사진은 브라우저 메모리에만 있었고(사례 전환·홈·새로고침 때 지워짐), 서버 사본을 다시 읽는 길이 없었고, AI가 사진에서 읽은 문제는 사례에 저장되지 않았다(요약만 표시). 뒷단계는 글로 적힌 문제만 찾았다.
2. **수능형 문항(모든 화면)**: 동형문제는 ATIMATH 동형문제처럼 **지문(발문·조건/보기)과 그림이 한 문항으로** 담긴다. 모양은 **시험지처럼** — 명조 계열 글꼴, 흑백 그림, 번호와 [배점], (가)(나) 조건 상자·<보기> 상자, ①~⑤. 교사 문항 재구성 화면, 학생 영수증·메모장, 발급 창·인쇄, ATIMATH 슬라이드까지 같은 모양.
3. **답 형식**: AI는 **5지선다(①~⑤ 정확히 5개)와 단답형**으로 만든다. 서술형은 교사가 고를 때만.
4. **숫자만 바꾸기**: 문항 재구성의 **네 번째 종류**(맨 앞). 문장·상황은 그대로, 숫자만 바꾸고 **그 숫자에 맞는 도형·그래프를 다시 그린다**. 자동 그림이 검사를 통과하지 못하면 AI가 한 번 더 그리고(자동), 그래도 안 되면 **ATIMATH 그림 편집 기능**(이식 완료)으로 교사가 그린다 — 원본 그림에서 시작해 「수치 바꾸기」로 점·식·글자를 함께 고친다.
5. 개인정보 처리방침 화면은 고치지 않는다. 검증은 Claude가 직접 한다(Codex 한도). 배포는 세 가지를 한꺼번에.

## 1. 파일 소유

| 소유 | 파일 |
|---|---|
| **Claude (w1:p26)** — 서버·계약·공용 부품 | `worker/*`, `src/types/domain.ts`, `src/lib/*`(api·coreProblem·variant·figure/*), `src/hooks/useCaseStore.ts`, `src/App.tsx`, `src/main.tsx`, `src/components/exam/*`, `src/components/figure/*`, `src/styles/exam-item.css`, `tests/*` |
| **agy B (w1:p23)** — 교사 화면 | `src/components/hsteps/ReflectPanel.tsx`, `VariantAuthorEditor.tsx`, `ScanPanel.tsx`, `ExpressPanel.tsx`, `WorkspaceFlow.tsx`, `src/components/ReceiptModal.tsx`(ReceiptPaperContent 포함), `src/styles/workspace.css`, `src/styles/receipt.css`, `src/styles/mobile-workspace.css` |
| **agy A (w1:p27)** — 학생 화면 | `src/components/live/StudentSolutionPad.tsx`, `src/components/PublicReceiptPage.tsx`, `src/styles/student-receipt.css`, `src/styles/live.css` |

`ReceiptPaperContent`(ReceiptModal.tsx)는 학생 페이지도 쓴다: **영수증 종이 안의 문항 모양은 agy B**, 메모장(StudentSolutionPad)의 문제 머리·선택지는 agy A.

## 2. 계약 (Claude 제공 — 이미 작업 트리에 있음, 테스트 통과)

### 2-1. 타입 (`src/types/domain.ts`)
- `VariantDifficulty = 'numbers' | 'same' | 'similar' | 'harder'`. `DIFF_META.numbers` = 「숫자만 바꾸기」, `DIFF_OPTIONS`는 numbers가 맨 앞(`src/lib/variant.ts`).
- `ExamBox { kind: 'conditions' | 'statements'; items: string[] }` — 표시는 (가)(나)… 또는 <보기> ㄱ.ㄴ.ㄷ.(표시 글자는 렌더러가 붙임, items에는 내용만). `ExamPoints = 2 | 3 | 4`.
- `ReconstructedItem`에 `box?`, `points?`, `figurePresentation?`(그림 편집 결과의 글자 위치), `figureRepair?: { errors: string[]; failed?: unknown } | null`(그림이 검사를 통과 못 했고 자동 재시도도 실패 — 교사 조치 필요).
- `ScanState`·`ExpressState`에 `problemFigure?`, `problemFigurePresentation?`, `problemFigureText?`, `problemOrigin?: 'teacher' | 'ai'`, `problemConfirmed?`.
- `ReflectState`에 `originalFigure?`, `originalFigurePresentation?`, `originalFigureText?`.
- `ScanResult`·`ExpressResult`에 `sourceProblem?: ReadProblemResult | null`(`{ text, figure, figureText, figureNote? }` — AI가 사진에서 읽은 문제, 그림은 서버 검사 통과본).
- `ReceiptSnapshot`에 `problemFigure?`, `problemFigurePresentation?`, `problemFigureText?`; `reconstructedItem`에 `box?`, `points?`, `figurePresentation?`.
- `RESPONSE_KIND_LABELS`: 5지선다 / 단답형(수·식) / 단답형(낱말) / 서술형, auto = 「자동(5지선다·단답형)」. `defaultPoints(difficulty)`.

### 2-2. 핵심 문제 (`src/lib/coreProblem.ts`) — 단계마다 `a || b || c` 쓰던 것을 모두 이것으로
- `resolveCoreProblem(case, 'scan' | 'express' | 'reflect')` → `{ text, figure, figurePresentation?, figureText, source, origin, confirmed }`.
- `applyReadProblem(case, 'scan' | 'express', result.sourceProblem)` — 분석 결과를 저장하는 **같은 `onUpdateCase` 안에서** 호출(교사가 쓴 것은 바꾸지 않음).
- `withTeacherProblemText(case, slot, text)` — 교사가 문제 글을 고칠 때(배지 사라짐). `withProblemConfirmed(case, slot)` — 「확인」. `withProblemFigure(case, slot, figure | null, presentation?)`.
- `copyScanProblemToExpress(case)` — 「Scan 핵심 문제 가져오기」(그림 포함). `pullOriginalIntoReflect(case)` — R의 「처음 문제 가져오기」(그림 포함). `hasCoreProblem(core)`.
- `photoForProblem(core, scanPhoto, expressPhoto)` — AI에 사진을 보낼지(글이 없거나, 그림을 글로만 가진 경우).

### 2-3. 문항 부품 (`src/components/exam/ExamItem.tsx`, 스타일 `src/styles/exam-item.css` 로드됨)
```tsx
<ExamItem number?={3} points?={3} stem={…} box?={…} figure?={…} figurePresentation?={…} figureText?={…}
          choices?={…} choiceMode="print" | "none" compact? label="재구성 문항">{answerArea}</ExamItem>
<ExamChoices choices={…} selectedId={…} onSelect={id => …} correctId? wrongId? disabled? label="답 고르기" />
```
- `choiceMode="none"`이면 선택지를 그리지 않고 `children`(대화형 `ExamChoices`·답 입력)을 문항 틀 안에 둔다. 선택지 배치(한 줄 5개 / 3+2 / 한 줄씩)와 ①~⑤ 표시는 부품이 정한다. `choiceMark(i)`도 내보낸다.
- 글꼴·색은 CSS 변수(`--exam-*`)로만 바꾼다. 문항 안쪽 모양을 화면마다 따로 만들지 않는다.

### 2-4. 그림 편집 (`src/components/figure/FigureEditDialog.tsx` — ATIMATH 이식 + 「수치 바꾸기」)
```tsx
<FigureEditDialog figure={spec} presentation={presentation} name="재구성 문항 그림"
  onApply={({ figure, presentation }) => …} onClose={() => …} />
```
- 열 때 `figure`는 검사를 통과한 그림이어야 한다. 그림이 없거나 실패한 문항은 **원본 그림**(`resolveCoreProblem(case,'reflect').figure`)으로 열고 「수치 바꾸기」로 새 숫자에 맞춘다.
- 적용 결과 `figure`는 다시 `checkedFigure()`(coreProblem.ts)로 확인해 저장한다. 문항에 넣을 때는 `figureRevealsAnswer(spec, item)`(src/lib/figure/variantFigureGuard.ts)가 문자열을 돌려주면 경고 배너를 띄운다(적용은 교사 판단).

### 2-5. API (`src/lib/api.ts`)
- `callScanAi`·`callExpressAi` 결과에 `sourceProblem`. `callReconstructAi`에 `originalFigure?`, `originalFigureText?`(원본 그림을 따라 그리도록) — 반환 문항에 `box`·`points`가 오고, 그림이 실패한 문항은 **자동으로 한 번 다시 그린 뒤** 돌아온다(그래도 실패면 `figureRepair`).
- `callRedrawFigureAi({ caseId, unitLabel, item, originalFigure })` → `{ figure | null, note }` — 「그림 다시 그리기」 버튼용.
- 사진: 사례를 열면 `useCaseStore`가 서버 보관 사진을 되살린다(`scanPhoto`·`expressPhoto`가 다시 채워짐). 화면이 할 일은 없다. 보관 기간이 지났으면 사례에서 `photoId`가 지워지고 안내가 한 번 뜬다.

## 3. agy B — 교사 화면

1. **ScanPanel·ExpressPanel — 읽은 문제 보존**
   - AI 분석 결과를 저장하는 `onUpdateCase`에서 `applyReadProblem(next, 'scan' | 'express', result.sourceProblem)`을 같이 적용한다. 결과 안내에 `sourceProblem.figureNote`가 있으면 「그림은 글로만 남겼어요: …」 한 줄.
   - 문제 칸: 글 입력은 그대로 두고, 그 아래 **문항 모양 미리보기**(`ExamItem`: stem=문제 글, figure·figureText). `problemOrigin==='ai' && !problemConfirmed`면 배지 「AI가 읽음 · 확인 전」 + 「확인」 버튼(`withProblemConfirmed`). 글을 고치면 `withTeacherProblemText`.
   - 그림: 있으면 「그림 편집」(FigureEditDialog → `withProblemFigure`)·「그림 빼기」(`withProblemFigure(…, null)`).
   - ExpressPanel 「Scan 핵심 문제 가져오기」 → `copyScanProblemToExpress`(없으면 기존 안내). E의 AI 호출 문제는 `resolveCoreProblem(case,'express').text`.
2. **ReflectPanel — 문항 재구성**
   - 난이도 선택은 `DIFF_OPTIONS`(숫자만 바꾸기 포함 4개). 「AI 동형문제 미리 만들기」 묶음도 **숫자만 → 같은 난이도 → 유사 변형 → 조금 어렵게** 4칸(437·612행의 고정 배열 교체).
   - 답 형식 선택 라벨은 `RESPONSE_KIND_LABELS`(기본 자동 = 5지선다·단답형).
   - 원본 문제: `pullOriginal` → `pullOriginalIntoReflect`. 생성 호출은 `const core = resolveCoreProblem(studentCase,'reflect')`로 `originalProblem: core.text`, `originalFigure: core.figure`, `originalFigureText: core.figureText`, `image: photoForProblem(core, fallbackPhoto, null)`. 원본 칸 아래 원본도 `ExamItem`으로 보이고 「그림 편집」(→ `originalFigure`).
   - **활성 문항 카드(풀이 모드)를 `ExamItem`으로**: number = 목록 순번, points = `item.points ?? defaultPoints(item.difficulty)`, stem/box/figure/figurePresentation/figureText, `choiceMode="none"` + children에 객관식은 `ExamChoices`(선택·정답/오답 표시를 지금 attempt 상태로), 단답·서술은 지금 입력칸. 「자동 검증된 수학 도형·그래프」 같은 별도 캡션은 없앤다(문항의 일부).
   - 그림 조치: 그림이 있으면 「그림 편집」. 그림이 없고 `figureRepair`가 있으면 경고 배너(「그림이 검사를 통과하지 못했어요」 + errors 첫 줄) + 「그림 다시 그리기」(`callRedrawFigureAi`, 진행 표시, 성공 시 figure 저장·`figureRepair:null`) + 「원본 그림으로 그리기」(원본 그림이 있을 때: 편집기를 원본으로 열어 적용하면 문항 그림으로 저장). 문항 그림 적용 시 `figureRevealsAnswer` 경고.
3. **VariantAuthorEditor**: `box`(없음 / 조건 (가)(나) / <보기> ㄱㄴㄷ, 항목 1~5개 추가·삭제), `points`(2·3·4점), 객관식 새 문항은 보기 5칸, 「그림 편집」.
4. **ReceiptModal / ReceiptPaperContent**(발급 창·인쇄·학생 영수증 종이): 핵심 문제(`problemText`+`problemFigure`·`problemFigurePresentation`·`problemFigureText`)와 재구성 문항(`ExamItem`, points·box·figurePresentation; 메모장이 없을 때만 선택지 인쇄)을 문항 모양으로. E·F 영수증의 핵심 문제도 `resolveCoreProblem`. 인쇄에서 문항이 쪽 사이로 잘리지 않게(`break-inside: avoid`는 부품에 있음).
5. 폰(360px)·태블릿에서 가로 넘침 0. 기존 `data-*`·aria 이름은 유지(검증 스크립트가 씀).

끝나면 `npm run typecheck`·`npx vitest run` 통과 확인 후 Herdr로 Claude(w1:p26)에 **`AGY_EXAM_TEACHER_DONE`**(바꾼 파일·화면 요약·요청) 보내기.

## 4. agy A — 학생 화면

1. **StudentSolutionPad**: 접히는 문제 머리를 `ExamItem compact choiceMode="none"`으로(stem·box·figure+presentation·figureText), 선택지는 `ExamChoices`(지금 라디오 동작·`aria`·선택 저장 그대로). 새 props: `problemBox?`, `problemPoints?`, `problemFigurePresentation?`.
2. **PublicReceiptPage**: `item==='problem'`이면 `snapshot.problemFigure`·`problemFigurePresentation`·`problemFigureText`, `'reconstructed'`면 `reconstructedItem.box`·`points`·`figurePresentation`·`figure`를 메모장에 넘긴다.
3. 폰(360px)에서 문항 머리·선택지 넘침 0, 메모장 도크 높이 계산이 문항 높이 변화에 맞는지 확인.

끝나면 `npm run typecheck`·`npx vitest run` 확인 후 Herdr로 Claude(w1:p26)에 **`AGY_EXAM_STUDENT_DONE`** 보내기.

## 5. Claude가 이어서 하는 것 (참고)
- 서버: `GET /api/photos/:id`(소유 교사·보관 기간 안만), S·E 프롬프트의 `sourceProblem`(그림 검사·실패 사유), 재구성 프롬프트(수능형·5지선다/단답형·숫자만 바꾸기·원본 그림 따라 그리기)와 검사, `POST /api/ai/redraw-figure`, 영수증 서버 검사(새 필드), ATIMATH 슬라이드(조건·보기 상자 글, 핵심 문제 그림).
- 통합 후 실제 브라우저 검증·커밋·배포.
