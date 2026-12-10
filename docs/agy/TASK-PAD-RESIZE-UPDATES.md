# 작업서 — 메모장 선택 크기 조절 · 업데이트 내역 페이지 (Claude · agy A · agy B · Codex 병렬)

작성: Claude Code(w1:p26) · 2026-12-10. 기준 커밋 `d69dc71`(운영 Worker c8651059). 중간 확인 없이 끝까지 진행한다. **커밋하지 않는다**(통합·커밋·배포는 Claude 창에서 1회).

ATIMATH 탐구 연동(영수증의 「ati」 버튼)은 별도 작업서 `TASK-ATI-LINK.md`로 뒤따라 온다. 이번 작업서 범위가 아니다.

## 0. 확정 요구사항 (사용자 grill 결과)

1. **메모장에서 범위로 선택한 요소의 크기를 키우고 줄인다.** 지금은 선택 상자 모서리에 손잡이가 그려지기만 하고 끌어도 크기가 바뀌지 않는다.
   - **모서리 손잡이 끌기**: 반대쪽 꼭짓점 고정, 기본은 가로·세로 비율 유지, **Shift를 누른 채 끌면 가로·세로 따로**. 마우스·펜·손가락 모두.
   - **두 손가락 핀치**: 선택 상자 **안**에서 두 손가락을 벌리고 오므리면 선택한 것만 확대·축소(두 손가락을 같이 움직이면 따라 이동). 상자 **밖**에서는 지금처럼 화면 확대.
   - **펜 굵기는 크기와 함께 변한다**(형광펜 굵기·글자 크기 포함).
   - 확대·축소 버튼, 올가미 선택은 이번 범위가 아니다(사용자가 고르지 않음).
2. **업데이트 내역 페이지**: ATIMATH `/mini/updates`처럼 최신순 버전 카드(새 기능·개선·오류 수정 분류). **교사 메뉴 + 로그인 없이 열리는 공개 주소 `/updates`** 둘 다. 기록은 **오늘(이번 업데이트)부터** 쌓는다(과거 소급 없음).

## 1. 파일 소유

| 소유 | 파일 |
|---|---|
| **Claude (w1:p26)** — 계산·데이터·서버 | 신규 `src/lib/scratchpad/selectionTransform.ts`(완료), 신규 `src/lib/releaseNotes.ts`(완료), `worker/*`(`/updates` 허용 완료), `tests/selectionTransform.test.ts`·`tests/releaseNotes.test.ts`(완료), `src/lib/live/*` |
| **agy A (w1:p27)** — 메모장 | `src/components/hsteps/VariantScratchpadCanvas.tsx`, `src/components/live/StudentSolutionPad.tsx`, `src/lib/scratchpad/atimathShortcuts.ts`, `src/styles/atimath-scratchpad.css` |
| **agy B (w1:p23)** — 업데이트 내역 | 신규 `src/components/UpdatesPage.tsx`, 신규 `src/styles/updates.css`, `src/App.tsx`(경로 `/updates`·메뉴 항목), `src/components/HomeView.tsx`(링크), `src/styles/mobile-shell.css`(필요 시) |
| **Codex (w1:p28)** — 검증 | `scripts/verify-live-e2e.mjs`, `tests/e2e/*`, `docs/agy/LIVE-E2E-REPORT.md` |

다른 소유자 파일이 필요하면 고치지 말고 맨 아래 "요청"에 적고 해당 창에 Herdr로 알린다. `PublicReceiptPage.tsx`·`ReceiptModal.tsx`는 뒤따르는 ATI 연동 작업이 건드리므로 이번에는 손대지 않는다.

## 2. 계약 (Claude 제공)

### 2-1. 크기 조절 계산 — `src/lib/scratchpad/selectionTransform.ts` (테스트 23개 통과)

메모장 정규화 좌표(쪽당 1000×600) 기준의 순수 함수다. 입력을 바꾸지 않고 새 획을 돌려준다. 서버 규칙은 바꿀 필요가 없다(이미 `update` op가 점·굵기·글자 크기 변경을 받는다. 굵기 0 초과 120 이하, 글자 8~120).

- `selectionBox(bounds, unitX, unitY, padPx = 8, minPx = 18)` — 화면에 그리는 점선 상자(정규화 단위). `unitX = sx * zoom`, `unitY = sy * zoom`. **`drawSelectionBox`와 손잡이 판정이 같은 상자를 쓰도록 이 함수로 통일한다.**
- `cornerAt(box, p, radiusX, radiusY)` → `'nw'|'ne'|'sw'|'se'|null` — 포인터 아래 손잡이. 반지름은 정규화 단위(`px / unitX`, `px / unitY`). 권장: 마우스·펜 13px, 손가락 22px.
- `cornerPoint(bounds, corner)`, `oppositeCorner(corner)`, `boundsCenter`, `pointInBounds`.
- `requiresUniformScale(strokes)` — 글자가 섞이면 true. 이때는 Shift를 눌러도 비율 고정.
- `scaleLimits(strokes, bounds, fixed, paper)` — 허용 배율 범위(종이 밖으로 못 나감, 긴 변 8 미만으로 못 줄임, 글자 크기 8~120). `paper = { width: NORM_W, height: totalNormH }`.
- `scaleFactorsFromDrag({ fixed, dragged, point, uniform, limits })` → `{ sx, sy }` — 뒤집히지 않고 범위를 벗어나지 않는다. `point`는 **포인터 위치에서 "누른 순간 포인터−꼭짓점" 차이를 뺀 값**을 넘긴다(손잡이는 꼭짓점에서 8px 바깥에 있으므로, 안 빼면 잡는 순간 크기가 튄다).
- `scaleStrokesAbout(strokes, origin, { sx, sy })` — 점·굵기(√(sx·sy) 배)·글자 크기(sy 배)를 바꾼 새 획. id·색·작성자·시간 유지. 옛 형광펜(굵기 10 미만)과 새 형광펜은 각자 자기 범위 안에서만 굵기가 변한다(그리기 규칙이 달라지지 않게).
- `pinchSelection({ strokes, bounds, mid0, mid, dist0, dist, paper })` → `{ strokes, factor }` — 선택 중심 기준 균등 배율 + 두 손가락 중점 이동, 종이 안 유지. `mid0`/`mid`는 정규화 좌표, `dist0`/`dist`는 같은 단위면 무엇이든(화면 px 가능).
- `LEGACY_HIGHLIGHTER_MAX_WIDTH`도 여기서 내보낸다(캔버스의 같은 상수는 이것을 가져다 써도 된다).

### 2-2. 업데이트 내역 데이터 — `src/lib/releaseNotes.ts`

```ts
export type ReleaseCategory = '새 기능' | '개선' | '오류 수정';
export interface ReleaseNote { version: string; date: string; category: ReleaseCategory; title: string; changes: readonly string[]; note?: string }
export const RELEASE_NOTES: readonly ReleaseNote[]; // 최신순
export const CURRENT_VERSION: string;               // RELEASE_NOTES[0].version, 예: '2026.12.10.1'
export function formatReleaseDate(date: string): string; // '2026-12-10' → '2026.12.10'
```

문구는 Claude가 쓴다(배포 직전 실제 들어간 기능에 맞춰 확정). 화면은 이 데이터를 그대로 그린다. 서버는 `/updates`를 `/privacy`와 같은 헤더로 앱 화면을 돌려준다(완료, 그 밖의 경로는 계속 404).

## 3. agy A — 메모장 선택 크기 조절

대상: `VariantScratchpadCanvas`(교사 메모장, 학생 풀이 메모장 `StudentSolutionPad`, 교사 함께 필기 화면이 모두 이 캔버스를 쓴다).

1. **손잡이 끌기**(`tool === 'select'`, 선택이 있을 때): 포인터를 누른 곳이 `cornerAt(selectionBox(...))`에 걸리면 **이동·범위 선택·다른 획 잡기보다 먼저** 크기 조절을 시작한다(`Gesture`에 `resize` 추가). 끄는 동안은 지금 `move`처럼 저장 없이 미리보기로 그리고(획과 점선 상자·손잡이가 함께 따라옴), 손을 떼면 **`update` op 한 번**(`commit(next, { kind: 'update', before, after })` — `move`가 쓰는 경로 그대로)으로 확정한다. 배율이 1이면 아무것도 보내지 않는다.
2. **Shift**: 끄는 도중 눌렀다 떼도 즉시 반영(`e.shiftKey`). 글자가 섞이면 항상 비율 고정.
3. **취소**: Esc·pointercancel·두 번째 손가락이 닿으면 원래대로 되돌리고 아무것도 보내지 않는다. 실행 취소(Ctrl/⌘+Z) 한 번이면 크기 조절 전으로 돌아간다.
4. **핀치**: 두 번째 손가락이 닿는 순간 `tool === 'select'`이고 선택이 있고 **두 손가락이 모두 선택 상자(조금 여유 12px) 안**이면 화면 확대 대신 `pinchSelection`으로 선택만 키우고 줄인다(`Gesture`에 `pinch-select` 추가). 한 손가락으로 이동 중이었다면 그 이동은 버리고 핀치로 넘어간다. 한 손가락이라도 상자 밖이면 지금처럼 화면 확대. 펜 전용 모드에서도 같은 규칙. 손을 떼면 `update` op 한 번.
5. **권한**: 선택에는 지금처럼 자신이 고칠 수 있는 획만 들어간다(`canEditStroke`). 학생은 교사 필기를 못 키우고, 교사는 학생 필기를 키울 수 있다(서버도 같은 규칙으로 거절·허용).
6. **보이는 것**: 데스크톱에서 손잡이 위 커서는 `nwse-resize`/`nesw-resize`, 상자 안은 지금 이동 커서. 손가락·펜 기기에서는 손잡이를 더 크게 그린다(지름 18px 안팎, 지금은 13px). 손잡이가 화면 밖·도구 막대 밑에 가려 못 잡는 경우가 없게 확인한다. 선택 막대(복제·삭제)는 그대로 둔다.
7. **실시간**: 크기 조절한 결과가 상대 화면(교사 ↔ 학생)에 그대로 보이고, 새로고침·다른 단계 영수증에서 열어도 유지된다. 종이가 아래로 늘어난 상태(여러 쪽)에서도 종이 밖으로 나가지 않는다.
8. **회귀 금지**: 탭 선택, Shift 추가 선택, 범위 선택, 이동, 복제·붙여넣기, 지우개, 글자 편집(글자 더블탭), 두 손가락 화면 확대, 펜 전용 모드, 전체 화면.

자체 검증: 폰 6종 + 태블릿 3종(세로·가로) 터치 에뮬레이션과 데스크톱에서 손잡이 4개 각각 확대·축소, Shift, 핀치 안/밖, 실행 취소·다시 실행, 실시간 반영. 끝나면 아래 "agy A 결과"에 바꾼 파일·검증 수치를 적고 Claude(w1:p26)에 `AGY_PAD_RESIZE_DONE`을 보낸다.

## 4. agy B — 업데이트 내역 페이지

1. **`UpdatesPage`**: 머리(작은 윗줄 "배움잇다의 변화", 제목 "업데이트 내역", 한 줄 설명 "새로운 기능과 개선 내용을 최신순으로 모았습니다.") → 요약 줄("현재 버전 **v{CURRENT_VERSION}**" · "누적 업데이트 N건") → 버전 카드 목록(`<ol>`): 버전 `v…`, 날짜(`formatReleaseDate`, `<time dateTime>`), 첫 카드에 "최신 업데이트" 표시, 분류 알약(새 기능·개선·오류 수정을 색으로만 구분하지 않게 글자 포함), 제목(`<h2>`), 변경 항목 목록, 있으면 `note` → 끝 문장 "업데이트 내역은 새 버전이 나올 때마다 이곳에 계속 쌓입니다." 배움잇다 디자인(Astryx, 기존 카드·여백)을 따른다. ATIMATH 화면을 베끼는 것이 아니라 같은 구성을 배움잇다 모양으로 만든다.
2. **공개 주소 `/updates`**: `App.tsx`에서 `/privacy`처럼 로그인 전에 분기해 `UpdatesPage`를 단독으로 그린다(위에 앱 이름과 「워크스페이스로 돌아가기」 — `/privacy` 화면과 같은 머리). 인증·API 호출 없음.
3. **교사 메뉴**: 로그인한 교사 화면 메뉴에 「업데이트 내역」(`data-nav="updates"`)을 추가해 같은 페이지를 셸 안에서 보여 준다. 폰 메뉴(위 스크롤 탭)에 넘침이 없게 한다. 홈 화면에는 "업데이트 내역 · v{CURRENT_VERSION}" 링크를 눈에 띄지만 과하지 않게 둔다.
4. **접근성·모바일**: 제목에 포커스 이동, 랜드마크 1개, 폰 6종 + 태블릿 3종에서 가로 넘침 0, 글자 16px 이상, 항목이 길어도 줄바꿈으로 읽힘. 인쇄해도 읽힌다.
5. 기존 E2E는 `data-nav` 선택자를 쓰므로 메뉴 항목 추가로 깨지지 않아야 한다(`scripts/verify-e2e-csp.mjs` 통과 확인).

끝나면 "agy B 결과"에 적고 Claude(w1:p26)에 `AGY_UPDATES_DONE`을 보낸다.

## 5. Codex — 검증

두 완료 신호 뒤 Claude가 `PAD_UPDATES_READY`를 보내면 시작한다. 제품 소스는 고치지 않고, 결함은 파일·줄·재현 절차로 담당 창과 Claude에 알린다.

1. 메모장 크기 조절: 손잡이 4개 × 확대·축소, Shift 자유 비율, 글자 포함 선택(비율 고정·글자 크기 변화), 옛/새 형광펜, 최소·최대(종이 끝) 한계, 핀치 상자 안/밖, 펜 전용 모드, 실행 취소·다시 실행, 여러 쪽 종이.
2. 실시간: 학생이 키운 필기가 교사 화면에 같은 크기·굵기로, 교사가 학생 필기를 줄인 결과가 학생 화면에, 학생이 교사 필기 크기 조절 시도 → 불가. 새로고침·사례 노트 공유(S↔E) 유지, 제출함 요약(획 수) 변동 없음.
3. 업데이트 내역: `/updates` 비로그인 200·내용 표시, `/updates/`·`/update` 404, 교사 메뉴 진입, 홈 링크, 두 도메인(`workers.dev`, `re.atimath.app`), Chrome·WebKit.
4. 화면: 폰 6종 + Fold + 태블릿 3종 세로·가로에서 가로 넘침·가림·처리되지 않은 오류 0.

결과는 `docs/agy/LIVE-E2E-REPORT.md` 맨 위에 적고 `CODEX_PAD_UPDATES_DONE`을 보낸다.

## 요청

(다른 소유자 파일이 필요하면 여기에)

## Claude 결과

- `src/lib/scratchpad/selectionTransform.ts` + `tests/selectionTransform.test.ts`(23개): 손잡이 판정, 모서리 끌기 배율(뒤집힘·최소 크기·종이 한계·글자 크기 한계), 자유 비율, 굵기·글자 크기 비례, 옛/새 형광펜 굵기 범위, 핀치(중심 배율 + 중점 이동), 서버 검증기 통과·`update` op 적용·학생의 교사 필기 조절 거절.
- `src/lib/releaseNotes.ts` + `tests/releaseNotes.test.ts`(4개): 데이터 규칙(최신순·달력 버전·교사용 문장), `/updates` 공개 경로(같은 보안 헤더, 그 밖의 경로 404).
- `worker/index.ts`: `/updates` 허용. typecheck 0 · vitest 159/159.
- Codex 재현(선택 모드 글자 터치 더블탭 미동작) → agy A 수정, Codex 재검증 통과. 업데이트 내역 첫 항목에 "글자 두 번 눌러 고치기" 한 줄 추가.
- 같은 커밋에 ATIMATH 탐구 연동의 배움잇다 쪽 준비 코드가 함께 들어간다(`worker/ati/*`, `worker/routes/ati.ts`, 방의 `/ext/ink`·`/ext/submit`, `src/lib/atiApi.ts`, `supabase/migrations/20261210_0010_ati_link.sql`, 규격 `docs/integration/ATI-BAEUM-LINK-v1.md`, 테스트 54개). **어떤 경로에서도 아직 부르지 않고**(`worker/index.ts` 미연결), 마이그레이션 0010은 적용하지 않았다. 통합 상태 typecheck 0 · vitest 213/213.

## agy A 결과

- **수정 파일(1절 agy A 소유 범위 엄수, 커밋 미실행)**:
  - `src/components/hsteps/VariantScratchpadCanvas.tsx`: `src/lib/scratchpad/selectionTransform.ts`를 연결해 선택 요소 크기 조절 구현.
    - **손잡이 끌기(`Gesture.kind = 'resize'`)**: `tool === 'select'`이고 선택이 있을 때 `cornerAt(visibleSelectionBox(...))`를 이동·범위 선택·다른 획 잡기·Shift 토글보다 먼저 판정(마우스·펜 반경 13px, 손가락 22px, 포인터−꼭짓점 초기 오프셋 보정). 반대 꼭짓점 고정·비율 유지, Shift 누름/뗌을 드래그 도중에도 즉시 반영(글자 포함 시 항상 비율 고정). 끄는 동안 미리보기(획·굵기·글자 크기·점선 상자·손잡이 실시간 추적), 손을 떼면 배율이 1이 아닐 때 `commit(..., { kind: 'update', before, after })` 한 번으로 확정(실행 취소·다시 실행 1회 단위).
    - **두 손가락 핀치(`Gesture.kind = 'pinch-select'`)**: 두 번째 손가락이 닿는 순간 `tool === 'select'`이고 선택이 있으며 두 손가락 모두 선택 상자(여유 12px) 안이면 진행 중이던 한 손가락 이동·크기 조절을 버리고 `pinchSelection`으로 선택만 확대·축소·이동(상자 밖이면 기존 화면 확대 유지, 펜 전용 모드에서도 동일 규칙). 손을 떼면 `update` op 한 번 확정. `onLostPointerCapture`가 멀티터치 핀치를 조기 종료하지 않도록 보호.
    - **취소·권한·시각화**: `Escape`·`pointercancel`·두 번째 손가락 접촉 시 미확정 변형을 되돌리고 op 미전송. `canEditStroke`로 편집 가능 획만 선택·변형(학생은 교사 필기 조절 불가). `drawSelectionBox`와 판정이 같은 `selectionBox` 기반 상자(종이 끝에서는 손잡이 가시성을 위해 종이 안쪽 여백으로 보정)를 쓰고, 터치·펜 입력 시 지름 18px(데스크톱 마우스 13px + 호버 강조) 손잡이를 그리며, 데스크톱 호버·드래그 커서(`nwse-resize`/`nesw-resize`/`move`)와 선택 모드 글자 더블클릭 편집을 연결.
  - `src/styles/atimath-scratchpad.css`: 선택 커서(`data-select-cursor="nwse"|"nesw"|"move"`) 및 드래그 중(`data-gesturing`) 플로팅 툴바 포인터 가로채기 방지.
  - `src/lib/scratchpad/atimathShortcuts.ts`: 단축키 치트시트에 `모서리 끌기 · Shift` 안내 추가.
- **검증 결과**:
  - `npm run typecheck`: 통과(`tsc -p tsconfig.json && tsc -p tsconfig.worker.json`)
  - `npm test`: **10개 파일 159/159 통과**(`selectionTransform.test.ts` 23개 포함)
  - `npx vite build --outDir /tmp/agy-a-resize-dist --emptyOutDir` + `npx astryx doctor --built /tmp/agy-a-resize-dist`: **pass 26, warn 0, fail 0**
  - **Playwright 실브라우저 검증(스크린샷 육안 확인 포함)**:
    - 데스크톱(`1280×800`, `1280×900`): 4개 모서리(`nw`/`ne`/`sw`/`se`) 각각 확대·축소(반대 꼭짓점 고정·비율 유지·굵기 비례·`update` op 1회), 배율 1 무연산(0 op), 호버 커서(`nwse`/`nesw`/`move`/`default`), Shift 자유 비율 + 실행 취소·다시 실행 1회 복원, `Escape`·`pointercancel` 취소(0 op), 글자 포함 선택(Shift 비율 고정·`fontSize` 비례·더블클릭 편집), 옛/새 형광펜 굵기 경계 유지, 학생의 교사 필기 조절 차단, 2쪽 종이 실시간 반영 통과.
    - iPad(`820×1180`, `hasTouch: true`): 1손가락 이동 중 2손가락 상자 안 핀치 전환(`pinch-select`, 1 op, 캔버스 100% 유지), 상자 밖 핀치(캔버스 확대, 0 op), 펜 전용 모드(1손가락 터치 무시, 펜 모서리 끌기, 2손가락 상자 안 핀치 확대·축소) 통과.
    - 터치 매트릭스: 폰 6종(Z Fold 접힘·펼침 포함) + 태블릿 3종 세로·가로 **Chrome 20/20 + WebKit 2/2**(모서리 터치 끌기·상자 안 핀치·가로 넘침 0·콘솔 오류 0) 전수 통과.
- **추가 수정 — 선택 모드 터치·펜 글자 더블탭 편집 (`AGY_PAD_DOUBLETAP_DONE`)**:
  - `src/components/hsteps/VariantScratchpadCanvas.tsx`: 포인터 이벤트 `preventDefault`로 인해 터치·펜에서 `dblclick`이 합성되지 않던 문제를 해결하기 위해 `onPointerEnd`(`g.kind === 'move'`, `e.pointerType !== 'mouse'`, 미이동·미취소)에서 같은 글자 획 위 두 번째 `pointerup`이 **350ms 이내·거리 24px 이내**이면 `openTextEditorForStroke()`로 글자 편집창을 직접 열도록 구현. 터치·펜 미세 흔들림 허용(4px) 적용, 손잡이 클릭·드래그·Shift 토글·범위 선택·핀치·취소·도구 전환 시 이전 탭 기록 초기화로 충돌 차단, 마우스 `dblclick` 경로는 중복 열림 방지 가드와 함께 그대로 유지.
  - 검증: `npm run typecheck` 통과, `npm test` **11개 파일 184/184 통과**, `npx vite build --outDir /tmp/agy-a-resize-dist --emptyOutDir` + `npx astryx doctor --built /tmp/agy-a-resize-dist` **26/0/0**, Playwright 재현 검증 **Chrome·WebKit 태블릿(`820×1180`) + 폰(`393×852`) 전수 통과**(75ms `touchscreen.tap` 2회 편집·저장, 420ms 느린 탭 미열림, 손잡이 더블탭 미열림, 두 번째 탭 끌기 시 이동만 수행·미열림, 펜 더블탭(2px 흔들림 포함) 편집·저장, 마우스 `dblclick` 편집·저장).

## agy B 결과

- **신규·수정 파일(1절 agy B 소유 범위 엄수, 커밋 미실행)**:
  - `src/components/UpdatesPage.tsx`(신규): `src/lib/releaseNotes.ts`의 `RELEASE_NOTES`, `CURRENT_VERSION`, `formatReleaseDate`를 그대로 렌더링. 상단 아이브로 `"배움잇다의 변화"`·`<h1>` `"업데이트 내역"`·설명 `"새로운 기능과 개선 내용을 최신순으로 모았습니다."`·요약 `"현재 버전 v{CURRENT_VERSION} · 누적 업데이트 N건"`, `<ol>` 최신순 버전 카드(`v…`, `<time dateTime>`, 첫 카드 Astryx `<Badge label="최신 업데이트" variant="info" />`, 아이콘+글자 분류 칩 `새 기능`/`개선`/`오류 수정`, `<h2>`, `<ul>` 변경 목록, 선택 `note`), 맺음 문장 `"업데이트 내역은 새 버전이 나올 때마다 이곳에 계속 쌓입니다."` 구성.
    - 마운트 시 `<h1 ref={headingRef} id="updates-heading" tabIndex={-1}>`로 초점 이동(`preventScroll: true`).
    - 공개 모드(`standalone`): `/privacy`와 같은 브랜드 헤더 + `"워크스페이스로 돌아가기"` 링크, 단일 `<main aria-labelledby="updates-heading">` 랜드마크, `document.title = '업데이트 내역 · 배움잇다'`, 인증·API 호출 0건.
  - `src/styles/updates.css`(신규): Astryx 토큰 기반 카드·분류 칩·목록 점·홈 링크 스타일, 본문·설명 `font-size: max(1rem, 16px)`로 폰·태블릿·데스크톱 모두 16px 이상 보장, `.updates-title:focus` 외곽선 억제, `@media print`에서 `receipt.css`의 전역 숨김을 덮어 공개 `/updates`와 교사 셸 내장 화면 모두 깨끗하게 인쇄(돌아가기 링크 숨김).
  - `src/App.tsx`: `pathname === '/updates'`를 `TeacherWorkspaceApp` 진입 전에 분기해 비로그인 공개 페이지로 렌더. 교사 메뉴(`NAV_ITEMS`)에 `data-nav="updates"`(`업데이트 내역`, 폰 축약 `업데이트`, `Sparkles` 아이콘) 추가 및 일반 7탭(`has-7-tabs`)·마스터 8탭(`has-8-tabs`) 클래스 분기, `<HomeView onOpenUpdates={() => setNav('updates')} />` 연결.
  - `src/components/HomeView.tsx`: 홈 소개 문단 아래 `"업데이트 내역 · v{CURRENT_VERSION}"` 링크(`<a href="/updates" className="home-updates-link">`) 추가 — 일반 클릭은 교사 셸 내 `updates` 탭 전환, 보조키·중간 클릭은 `/updates` 이동.
  - `src/styles/mobile-shell.css`: 640px 이하 폰 하단 메뉴에서 8탭(`.main-nav.has-8-tabs`)을 가로 한 줄(`flex-direction: row; flex-wrap: nowrap; overflow-x: auto`, `.nav-item` 최소 `52×52px`)으로 정리해 세로 쌓임·가로 넘침 방지, 7탭 가로 스크롤 보강, 640px 이하 가로 태블릿 레일 스크롤 및 폰 `scroll-padding-top`/`scroll-padding-bottom` 보강.
- **검증 결과**:
  - `npm run typecheck`: 통과(`tsc -p tsconfig.json && tsc -p tsconfig.worker.json`)
  - `npm test`: **10개 파일 159/159 통과**(`releaseNotes.test.ts` 4개 포함)
  - `npx vite build --outDir /tmp/agy-b-dist --emptyOutDir` + `npx astryx doctor --built /tmp/agy-b-dist`: **pass 26, warn 0, fail 0**
  - `npm run build && node scripts/verify-e2e-csp.mjs`: 통과(`cspViolations: 0, pageErrors: 0, consoleErrors: 0`, live `workerd`)
  - **Playwright 14개 뷰포트 실브라우저 검증(스크린샷 육안 확인 포함)**:
    - 폰 7종(`320×568`, Z Fold 접힘 `344×882`, S24 `360×780`, iPhone SE `375×667`, S24 Ultra `384×824`, iPhone 15 `393×852`, iPhone 15 Pro Max `430×932`), Z Fold 펼침(`673×841`), 태블릿 3종 세로·가로(iPad 10 `820×1180`/`1180×820`, iPad Pro 11 `834×1194`/`1194×834`, Galaxy Tab S9 `800×1280`/`1280×800`) **14/14 통과**.
    - 전 뷰포트: `/updates` API 호출 0건, 콘솔·페이지 오류 0건, 공개/홈/교사 메뉴 내장 가로 넘침 0px, `/updates` 단일 `<main>` 랜드마크, 진입 시 `updates-heading` 초점 이동, 본문·설명 `16px`, 마스터 8탭 폰 하단 바 1줄(`h=65, minW=54, minH=52`), 홈 링크 터치 높이 `44px`, 인쇄 미디어 스크린샷(`ipad10-p__01b-print-updates.png`) 본문 가독·돌아가기 버튼 숨김 육안 확인 완료.

## Codex 결과
