# 배움잇다 맥미니 풀-파이프라인 문항 작업기 (`tools/local-item-worker`)

배움잇다(`baeum-receipt`)의 `reconstruct`, `revise-item`, `redraw-figure` 작업을 맥미니 로컬 구독 CLI(`claude -p` + GPT Image 2 Codex OAuth + ImageMagick)로 처리하는 독립 실행형 Node ESM 작업기(npm 의존성 0개, Node 24+/26)다.

## 파이프라인 개요

1. **빠른 폴링 & 하트비트**: 기본 `pollMs: 3000` (3초) 간격으로 `/api/local-worker/claim` 을 폴링해 Cloudflare Worker의 15초 클라우드 폴백 대기 시간 안에 즉시 작업을 가져온다. 주기적으로 `/heartbeat` 도 보고한다.
2. **출제 (`Author`)**: `claude -p` (`claude-opus-5-5`, 폴백 `claude-sonnet-5-5`, `--json-schema`, `--restricted --safe-mode --strict-mcp-config --permission-prompts none --no-session-persistence`).
   - 평면도형·좌표평면·함수 그래프·평면 입체 → `ati-figure/1` JSON (`figure`) 전용.
   - 생활·확률·곡면 입체(원기둥·원뿔·구·그릇)·교사 요청 삽화 → `figure: null` + `illustrationPlan` (흑백 소재, A3 혼합 문자 정책).
   - 순수 계산 → `figure: null`, `illustrationPlan: null`.
3. **계약 검사 & 린트 (`validate.mjs`)**: LaTeX 이스케이프 복구, 객관식 오름차순 정렬, KaTeX 린트, `ati-figure/1` 구조 검사, 정답 노출 검사.
4. **독립 블라인드 검산 (`Verify`)**: 두 번째 `claude -p` 가 정답·해설을 보지 않고 문제를 처음부터 끝까지 직접 푼다. 불일치·조건 결함이면 구체적 피드백으로 1회 재출제한다.
5. **수능 교과서 흑백 삽화 생성 + 1-pass Vision QA + 최대 1회 재시도 (A4)**:
   - `gptimage2_codex.py` + `assets/g3A_11i.png` 스타일 레퍼런스(`--image`)로 생성.
   - ImageMagick(`magick`)으로 흑백(`Gray`) 변환·트리밍·16px 흰 여백·최대 폭 900px·WebP 압축(q86, 350KB 초과 시 w720/q75 폴백) + 검수용 `review.png` 생성 + `magick identify` 크기 측정.
   - `claude -p --tools Read` 로 `review.png` 를 직접 보고 5가지 기준(화풍·A3 문자·정답 비노출·상황/개수 일치·해부/가독성) 판정. 불합격 시 지적 사항을 반영해 최대 1회 재시도.
   - 합격 시 `POST /api/local-worker/upload-illustration` 으로 업로드해 `ItemIllustration` 첨부.
   - **원활한 클라우드 폴백**: GPT Image 2 한도 초과·인증 만료·브리지 부재 시 작업을 실패시키지 않고 `illustrationPlan` + `illustrationNeedsCloud: true` 를 반환해 Cloudflare Worker가 Vertex Gemini Image로 자동 마무리한다.
   - **안전한 텍스트 완결 폴백**: 선택 삽화(`!required`)가 검수를 2회 모두 통과하지 못하면 발문 앞 `"그림과 같이"` 를 `detachFigureReference` 로 깔끔히 떼어내어 텍스트 완결 문항으로 출고한다.

## CLI 사용법

```bash
# 1. 네트워크 없는 로컬 역량 점검 (claude, codex auth, magick, assets/g3A_11i.png)
BAEUM_LIW_CODEX_HOME="/Volumes/ssdmacmini 1/han ex/.codex-hotdeli88" \
CLAUDE_CONFIG_DIR="/Volumes/ssdmacmini 1/han ex/.claude-metahan88" \
node tools/local-item-worker/worker.mjs --check

# 2. Claude 실제 로그인까지 함께 확인 (짧은 호출 1회)
node tools/local-item-worker/worker.mjs --check --probe-login

# 3. 네트워크 없이 샘플 문항으로 전체 파이프라인 드라이런
BAEUM_LIW_CODEX_HOME="/Volumes/ssdmacmini 1/han ex/.codex-hotdeli88" \
CLAUDE_CONFIG_DIR="/Volumes/ssdmacmini 1/han ex/.claude-metahan88" \
node tools/local-item-worker/worker.mjs \
  --dry-run tools/local-item-worker/samples/probability-bag-draw.json \
  --out /tmp/baeum-dryrun-out

# 4. 1회 클레임 후 종료 / 상시 데몬 실행
node tools/local-item-worker/worker.mjs --once
node tools/local-item-worker/worker.mjs
```

## 설치 (`launchd`)

실행 폴더는 Git 작업 트리 밖 `~/Library/Application Support/baeum-local-item-worker/`(0700)다.

```bash
# 1. 앱 복사 + config.json 템플릿 + plist 생성 (기존 config.json·worker-secret 은 보존)
./tools/local-item-worker/install.sh \
  --no-start \
  --endpoint "https://re.atimath.app/api/local-worker" \
  --worker-id "macmini-baeum-1" \
  --claude-config-dir "/Volumes/ssdmacmini 1/han ex/.claude-metahan88" \
  --codex-home "/Volumes/ssdmacmini 1/han ex/.codex-hotdeli88"

# 2. 공유 비밀값(0600) 생성 (Cloudflare Worker 의 BAEUM_LOCAL_WORKER_SECRET 과 동일한 값)
openssl rand -base64 48 | tr '+/' '-_' | tr -d '=' > "$HOME/Library/Application Support/baeum-local-item-worker/worker-secret"
chmod 600 "$HOME/Library/Application Support/baeum-local-item-worker/worker-secret"

# 3. launchd 등록 및 시작
./tools/local-item-worker/install.sh

# 제거 (config.json·worker-secret 은 남김)
./tools/local-item-worker/install.sh --uninstall
```

## 보안 원칙

- 작업기는 Supabase `service_role` 키나 DB 자격 증명을 **절대 보유하지 않는다** (`config.json` 이나 `worker-secret` 에 Supabase 키가 들어 있으면 즉시 시작을 거부한다).
- 모든 API 요청은 `X-Baeum-Local-Worker-Key` 헤더 하나만 사용한다.
- 로그는 `log.mjs` 가 구조화 JSONL로 기록하며 문제 본문·학생 데이터·교사 요청·비밀값을 절대 출력하지 않는다.
