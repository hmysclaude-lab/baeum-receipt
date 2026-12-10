# 작업서 — S(성찰) 단계 머리말을 홈 화면 문구와 통일 (문구만, 병렬 충돌 없이)

작성: Claude Code(w1:p2A, "메타인지 성찰 문항 첫화면 문구") · 2026-12-10 12:05 KST. 중간 확인 없이 끝까지 진행한다. **커밋하지 않는다**(통합·커밋·배포는 Claude w1:p26 창에서 1회).

## 0. 사용자 요구

- S(5단계) 화면 머리말이 "Atimath 방식 …을 한 화면에서 운영합니다"처럼 **ATIMATH 홍보 문구**로 읽힌다. 홍보 문구로 쓰지 말고 **첫 화면(홈) H-STEPS 설명과 같은 말**로 맞춘다.
- 단계 이름은 홈의 원래 문구 **"메타인지 성찰·문항 재구성"** 을 그대로 쓴다.
- 지금 진행 중인 작업(모바일 UX·개인 키·실시간 메모장)과 충돌하지 않게 한다.

근거로 삼은 홈 문구(`src/components/HomeView.tsx`, HEAD와 작업 사본 동일):

- 단계 제목: `S 메타인지 성찰·문항 재구성 (Self-reflection)`
- 단계 설명: `계통도 배움 지도와 동형·유사·심화 문항(수식·SVG 도형)을 영수증과 QR로 배부합니다.`
- 다른 단계 머리말 형식(Scan·Express·Feedback): `X · 한글 이름 (English)` + 한 문장 설명 + `…는 교사가 결정/확인` 메타 태그.

## 1. 파일 소유 (충돌 금지)

| 소유 | 파일 | 이 작업에서 |
|---|---|---|
| **agy A (w1:p27)** | `src/components/hsteps/ReflectPanel.tsx`, `VariantAuthorEditor.tsx` | 아래 2절 문자열 교체만. 모바일 UX 작업이 끝난 뒤 적용하거나, 통합 때 w1:p26이 적용 |
| 손대지 않음 | `HomeView.tsx`(agy B), `WorkspaceFlow.tsx` 단계 탭 짧은 이름(`S · 성찰 · 재구성`), `App.tsx`·`liveStatus.ts`의 `S · 메타인지 성찰` 배지, `SettingsView.tsx`·홈의 T 연동 기본값 `ATIMATH`(기능 설명이라 유지), `tests/*` | — |

- 바꾸는 곳은 **글자만**이다. 레이아웃·클래스·로직·CSS는 건드리지 않으므로 agy A의 모바일 배치 수정과 겹치지 않는다(같은 줄을 고쳤다면 문자열만 다시 맞춘다).
- 테스트는 이 문구를 확인하지 않는다(`tests/`·`scripts/`에서 검색함, `ati-figure/1`은 스크립트 주석에만 있음).
- `baeum-receipt-blue`(design/blue-clay) 사본에도 같은 문구가 있다(512·540행). 그쪽은 병합 때 따라오게 두고 따로 고치지 않는다.

## 2. 교체 내용 (`src/components/hsteps/ReflectPanel.tsx`)

### A. 단계 머리말 (지금 527~532행)

바꾸기 전:

```tsx
          <h2>S · 메타인지 성찰과 Atimath 동형문항 저작</h2>
          <p>
            배움 계통도 지도로 선행·현재·후속을 잇고, Atimath 방식의 동형·유사·심화 문항 생성, 직접 편집,
            자동 채점, 펜·지우개 필기 연습장까지 한 화면에서 운영합니다.
          </p>
```

바꾼 뒤:

```tsx
          <h2>S · 메타인지 성찰·문항 재구성 (Self-reflection)</h2>
          <p>
            계통도 배움 지도로 선행·현재·후속 단원을 되짚고, 학생이 스스로 점검할 동형·유사·심화 문항(수식·SVG 도형)을
            재구성해 영수증과 QR로 배부합니다.
          </p>
```

메타 태그 `재구성 문항의 숫자, 정답, 도형은 교사가 최종 확인`은 그대로 둔다.

### B. 2번 카드 제목 (지금 553~555행)

바꾸기 전:

```tsx
      {/* 2. Atimath 동형문항 저작 및 배치 생성 */}
      <div className="card">
        <h3><span className="step-num">2</span>Atimath 동형문항 저작 · 재구성</h3>
```

바꾼 뒤(1번 카드 "배움 지도"와 같은 제목+힌트 형식):

```tsx
      {/* 2. 문항 재구성: 동형·유사·심화 생성과 배치 */}
      <div className="card">
        <h3>
          <span className="step-num">2</span>문항 재구성
          <span className="hint" style={{ fontWeight: 450 }}>동형·유사·심화 문항 만들기, 편집, 풀이 확인</span>
        </h3>
```

### C. (선택) 도형 캡션의 내부 버전 표기

화면에 내부 스키마 이름 `(ati-figure/1)`이 그대로 보인다. 두 곳 모두 같은 문자열로 바꾼다.

- `ReflectPanel.tsx` (지금 869행 근처), `VariantAuthorEditor.tsx` (지금 312행 근처)
- `'자동 검증된 수학 도형/그래프 (ati-figure/1)'` → `'자동 검증된 수학 도형·그래프'`

## 3. 확인

```bash
grep -n -E 'Atimath 동형문항 저작|Atimath 방식|한 화면에서 운영' src/components/hsteps/ReflectPanel.tsx   # 결과 없어야 함
grep -n 'S · 메타인지 성찰·문항 재구성 (Self-reflection)' src/components/hsteps/ReflectPanel.tsx          # 1줄
npx tsc --noEmit -p tsconfig.json
```

화면 확인: S 단계 머리말이 홈 H-STEPS 카드의 "S 메타인지 성찰·문항 재구성 (Self-reflection)"과 같은 이름으로 보이고, 폰 폭(360px)에서 제목이 두 줄로 넘어가도 겹치지 않는지 본다.

완료 토큰: `REFLECT-COPY-DONE`

## Claude(w1:p26) 결과

- 2026-12-10 12:0x KST agy A 모바일 완료(AGY_MOBILE_A_DONE) 뒤 통합 단계에서 적용. 2절 A·B·C 모두 문자열만 교체(`ReflectPanel.tsx` 527·553·872행, `VariantAuthorEditor.tsx` 312행). typecheck 통과. 이번 통합 커밋·배포에 포함.

