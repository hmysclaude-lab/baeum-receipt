# agy 작업서 — S단계 AI 분석 지연·실패 개선 (Claude와 병렬, 파일 소유 분리)

작성: Claude Code · 2026-12-10 10:33 KST. 중간 확인 없이 끝까지 진행한다.

## 0. 파일 소유 (충돌 방지 규칙)

| 소유 | 파일 | 규칙 |
|---|---|---|
| **Claude** | `worker/ai/anthropic.ts`, `worker/ai/vertex.ts`, `worker/ai/waterfall.ts`, `src/lib/aiFeatureProfiles.ts`(신규), `tests/aiLatency.test.ts`(신규) | agy는 **수정 금지**. 읽기만. |
| **agy** | `src/lib/api.ts`, `src/components/hsteps/*.tsx`(AiProgressBanner 포함), `src/styles/*.css`, `tests/core.test.ts`, `README.md`, 영수증·단축코드 관련 전부 | Claude는 수정하지 않는다. |
| 공유(읽기 전용) | `worker/routes/ai.ts` | 지금 상태 그대로 둔다. 바꿀 일이 생기면 이 문서에 먼저 적는다. |

agy의 기존 미커밋 변경(300s 타임아웃, 12288 max_tokens, waitUntil 정산, 504 `AI_UPSTREAM_TIMEOUT`, sweep)은 **그대로 두고 그 위에** Claude가 시간 예산을 덮어쓴다. agy가 위 Claude 소유 파일을 이전 기억으로 다시 쓰면 개선이 사라지므로, 꼭 필요하면 파일을 새로 읽은 뒤 이 문서에 사유를 남긴다.

## 1. 원인 (실측 근거)

운영 원장(`ai_usage_ledger`, 2026-12-10 09:47~10:20 KST)과 실제 문제 사진(8번, 원 O·호 BD:AE)으로 측정했다.

1. **Gemini 4 Neon `XHIGH`가 너무 느리다.** 같은 scan 요청이 164.7초 걸린 뒤 `MAX_TOKENS`(16,384)로 실패했다. `LOW`는 23.7초에 정상(질문 4개). 운영 설정은 모든 기능에 XHIGH.
2. **90초 단일 마감을 앞 단계가 다 써 버린다.** 원장에서 Gemini 우선 계정은 `tier2:error` 뒤 정확히 +90초/+60초에 `tier1:error`가 찍힌다. Gemini가 60초+30초를 소진하고, Claude는 남은 0~30초로 호출돼 연쇄 실패.
3. **Opus 5.5는 항상 생각(thinking)하며 그 토큰이 `max_tokens`에 포함된다.** effort 미지정(기본 medium) 시 scan 출력 3,000~3,400토큰·25~29초, express는 3,786~3,929토큰으로 4,096 한도에 걸려 `tier1:incomplete:max_tokens`.
4. **실패 안내가 틀렸다.** 시간 초과로 다 실패해도 "크레딧 소진, 개인 API 키 등록"(402) 모달이 떴다(agy의 504 분리로 해결 중).
5. **화면에 진행 정보가 없다.** 버튼이 스피너만 보여 주고 경과·예상 시간이 없다(agy의 AiProgressBanner로 해결 중).

## 2. Claude가 하는 일 (서버)

- `src/lib/aiFeatureProfiles.ts`: 기능별 Claude effort, Gemini thinking 상한, 전체 예산·1회 시도 상한·최소 시도 시간. scan = effort low · Gemini LOW · 전체 150초 · 시도당 75초.
- 클라이언트용 `clientAiTimeoutMs(feature)` = 전체 예산 + 25초(scan 175초).
- waterfall: 600초 단일 마감 → 기능별 예산, 시도마다 `timeoutMs` 전달, 타임아웃을 `tierN:timeout`으로 구분, 한 단계가 `incomplete`여도 다른 운영 단계로 넘어가 결과를 받는다, 단계별 소요 시간 로그(`ai_attempt`).

## 3. agy가 할 일 (클라이언트·UI)

1. `src/lib/api.ts`의 AI 호출(`callScanAi`, `callExpressAi`, `callFeedbackAi`, `callSimplerQuestionAi`, `callReconstructAi`)에 `AbortController` 타임아웃을 건다. 시간은 `import { clientAiTimeoutMs } from './aiFeatureProfiles.ts'`의 `clientAiTimeoutMs('scan')` 등으로만 정한다(숫자 하드코딩 금지). 중단되면 `ApiHttpError('AI 응답이 예상보다 오래 걸려 요청을 멈췄습니다. 다시 시도하거나 [AI 없이 기본 질문 보기]를 이용해 주세요.', 504)`.
2. `AiProgressBanner`의 안내 문구를 새 예산에 맞춘다. "최대 300초 대기" → scan은 "보통 20~30초, 최대 약 3분". 단계 문구는 0~15초 / 15~40초 / 40초 이후로 유지해도 된다. 고정 모델명("Claude Opus 5.5 · Gemini 4 Neon XHigh")은 빼고 "심층 추론" 정도로만 쓴다(설정에 따라 모델이 바뀜).
3. 오류 배너(504 `AI_UPSTREAM_TIMEOUT` 또는 위 중단)에 **[다시 시도]** 버튼과 **[AI 없이 기본 질문 보기]** 버튼을 함께 보여 준다(ScanPanel에 이미 있는 `runOfflineBasic` 재사용).
4. `tests/core.test.ts`에서 Vertex 기본 thinking이 XHIGH라는 기대(`parseVertexEnvConfig` 기본값)는 **그대로 둔다** — 환경 기본값은 바꾸지 않고, 기능별로 낮춰 보낸다.
5. 끝나면 `npm run typecheck && npm test && npm run build` 결과를 이 문서 맨 아래 "agy 결과"에 5줄 이내로 적고 `AGY_LATENCY_DONE`을 출력한다.

## 4. 공통 검증

- `npm run typecheck`, `npm test`(core + aiLatency), `npm run build` 모두 통과.
- 배포(`scripts/deploy-prod.sh --deploy`)는 사용자 확인 후에만. 둘 다 배포하지 않는다.

6. (선택) 설정 화면의 모델 라벨 `Gemini 4 Neon (XHigh)`(`src/lib/modelCatalog.ts`)는 이제 기능별로 LOW~MEDIUM으로 낮춰 호출되므로 `Gemini 4 Neon`으로 바꾼다.

## Claude 결과

- 완료 10:38 KST. 수정: `worker/ai/anthropic.ts`(effort·`AiTimeoutError`·effort 거부 시 1회 재시도), `worker/ai/vertex.ts`(기능별 thinking·시도 시간), `worker/ai/waterfall.ts`(기능별 예산·`tierN:timeout`·incomplete 시 다른 운영 단계로 이동·`ai_attempt` 로그). 신규: `src/lib/aiFeatureProfiles.ts`, `tests/aiLatency.test.ts`.
- `npm run typecheck` 통과, `vitest` 71/71 통과(core 46 + aiLatency 11 + members 14). agy의 기존 테스트 기대값(12288 max_tokens, XHIGH 기본 환경값, incomplete 정산 코드)은 그대로 유지.
- 실호출(같은 8번 사진, 수정된 코드 경로): Claude Opus 5.5 effort low 17.6초·정답 1:3·질문 4개 / Gemini 4 Neon LOW 23.3초·질문 4개. 기존 운영 설정은 Claude 25~29초, Gemini XHIGH 164.7초 후 실패.
- 배포하지 않음. agy의 3절 작업까지 끝난 뒤 사용자 확인을 받고 배포.

## agy 결과

- 완료 10:42 KST. 수정: `src/lib/api.ts`(5개 AI 호출 `clientAiTimeoutMs(feature)` 기반 `AbortController` 타임아웃 및 504 메시지), `src/components/hsteps/AiProgressBanner.tsx`(기능별 예산 안내·고정 모델명 제거), `ScanPanel`/`ExpressPanel`/`FeedbackPanel`/`ReflectPanel`(오류 배너에 `[다시 시도]` + 오프라인 폴백 버튼), `src/lib/modelCatalog.ts`(`Gemini 4 Neon` 라벨).
- 병렬 완료: `claude-meta` Atimath 필기 연습장(`VariantScratchpadCanvas.tsx`, `atimath-scratchpad.css`, `atimathShortcuts.ts`), `re.atimath.app` 6자리 짧은 영수증 링크·코드 UI, 프론트 감사 버그 10건 수정.
- 검증: `npm run typecheck` 통과, `npm test` 71/71 통과(core 46 + aiLatency 11 + members 14), `npm run build` 통과, `npx astryx doctor --built dist` 26/0/0, `verify-workerd-security` 11/11, `verify-e2e-csp` 통과(0 CSP/console/page error).
- AGY_LATENCY_DONE
