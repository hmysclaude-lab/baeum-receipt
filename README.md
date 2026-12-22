# 배움잇다 · H-STEPS 질문 영수증 (`baeum-receipt`)

`https://zippy-sprite-47a4cb.netlify.app/` (*H-STEPS 질문 영수증*)을 REA 기반으로 구조 분석하고, 로컬 **배움잇다(Math Learning Bridge v0.23.0)** 의 UI/UX 디자인 시스템·질문 코치·계통도·검토큐와 **Atimath** 의 동형문항 재구성·`ati-figure/1` SVG 도형 엔진을 통합해 Cloudflare Workers + Supabase 아키텍처로 재설계한 웹 앱입니다.

## 핵심 기능
- **초·중·고 2022 개정 교육과정 통합**: 19개 과목 · **435개 공식 성취기준** · 509개 내용요소 · 137개 단원 · **13,002개 검증 세부유형** · **29,448개 검증 선행연결**(`public/data/*.json`).
- **배움잇다 UI/UX 디자인 시스템**: `#f5f6f8` 중립 캔버스, `#3182f6` 강조색, 데스크톱 228px 사이드바 + 모바일 5슬롯 하단 탭바, 프로스티드 글래스 선행→현재→후속 배움 지도.
- **H-STEPS × 배움잇다 질문 워크플로우**:
  - **S (출발점 진단)**: 핵심 문제 입력·촬영·붙여넣기(Cropper.js 자르기/회전), 선수 개념 3개, 구조화 질문(`purpose`, `lookFor`, `ifStuck`), 학생 반응 `○△✕` 및 도움 조건 명시 기록, 한 단계 쉬운 질문 사다리.
  - **E (사고 드러내기)**: 손글씨 OCR 전사·원문 대조 확인, 원응답 인용(`understandingEvidence` / `errorObservations` 교사 채택·기각), 3대 질문(❶왜 틀렸지 ❷전에 무엇을 배웠지 ❸무엇을 보완할까), 풀이 사진 7~30일 단기 보관.
  - **P (맞춤 피드백)**: Scan `○△✕` 반응 + E 진단 연동, 17종 수학 문제해결 전략 처방, 선생님 한마디.
  - **S (메타인지 성찰 & Atimath 동형문항 재구성)**: 배움잇다 계통도 배움 지도 + 동형(`same`)/유사(`similar`)/심화(`harder`) 1~5문항 배치 생성 + KaTeX 수식 + `ati-figure/1` 검증 SVG 도형·정답 노출 차단 가드(`figureRevealsAnswer`).
- **학생용 영수증 발급**: 열전사지 영수증 PNG 저장 · 인쇄 · 공유 + **QR 코드 & 6자리 짧은 코드 링크(`https://re.atimath.app/<6자리코드>`, 기존 `/r/:token` 호환)** 발급(교사용 정답·메모 자동 제외, 학생 자가 체크).
- **사례 기록 · 검토큐 & 1주 후 지연 재확인**: AI 호출 없이 저장 상태만으로 검토 우선순위 계산, 학습 직후·1주 후 재확인 기록 누적.
- **3단 AI 자동 폴백 (서버 프록시 전용, 브라우저 키 노출 제거)**:
  1. **Tier 1**: 운영자 Anthropic Claude API 키 (무료/프로모션 크레딧 연동)
  2. **Tier 2**: 운영자 `hmysclaude` Vertex AI SA → `gemini-4-neon` (`thinkingLevel: XHIGH` → `HIGH` 자동 보정, `aimataihmys` 구 계정 차단)
  3. **Tier 3**: 교사 개인 API 키 (Supabase `teacher_api_keys` AES-256-GCM 암호화 저장, 서버 프록시 호출)
  4. **오프라인 폴백**: API 크레딧 없이도 교육과정 계열·진단 사다리(`BANK`)·수동 전략으로 즉시 사용 가능

## 로컬 실행 & 검증
```bash
npm install
npm run build:data     # 배움잇다 데이터에서 public/data/*.json 재컴파일
npm run typecheck      # 프론트엔드 + Cloudflare Worker 타입 검사
npm test               # Vitest 핵심 단위 테스트 (11/11)
npm run build          # 프로덕션 빌드 (dist/)
npm run dev            # Vite 개발 서버 (http://127.0.0.1:5173)
npm run dev:worker     # Cloudflare Worker 로컬 서버 (http://127.0.0.1:8787)
```

## Supabase + Cloudflare 배포 순서
1. **Supabase 마이그레이션 적용**: `supabase/migrations/20261209_0001_initial_schema.sql` ~ `20261210_0005_unlimited_within_credits.sql` 순차 적용 (테이블 8개 + RLS + `student-work-photos` 비공개 버킷 + 만료 사진 정리 RPC + 교사 AI 설정/링크 + 크레딧 한도 내 무제한 RPC).
2. **Cloudflare Worker Secrets 등록**:
   ```bash
   wrangler secret put SUPABASE_URL
   wrangler secret put SUPABASE_ANON_KEY
   wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   wrangler secret put ANTHROPIC_API_KEY
   wrangler secret put GOOGLE_VERTEX_SA_KEY
   wrangler secret put GOOGLE_VERTEX_PROJECT
   wrangler secret put KEY_ENCRYPTION_SECRET
   wrangler secret put EDGE_CLIENT_IP_KEY   # re.atimath.app 프록시(atimath-re-web)와 같은 값. 없으면 접속 제한이 프록시 주소 하나로 묶입니다.
   ```
3. **프론트엔드 공개 환경변수 설정 (`.env.production`)**: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`.
4. **Cloudflare 배포**:
   ```bash
   npm run deploy:cf
   ```
   Cloudflare Cron Trigger(`0 19 * * *`, 매일 KST 04:00)가 7~30일 만료된 풀이 사진을 Supabase Storage에서 자동 삭제합니다.
