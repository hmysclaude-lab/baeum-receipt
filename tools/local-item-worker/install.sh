#!/bin/bash
# 배움잇다(baeum-receipt) 맥미니 문항 작업기 설치/제거 스크립트.
#
#   tools/local-item-worker/install.sh [옵션]
#
# 옵션:
#   --no-start                  앱 복사 + plist 생성까지만 수행(launchctl 등록 안 함)
#   --uninstall                 launchd 해제 및 plist·앱 사본 제거(config.json·worker-secret 보존)
#   --force-config              기존 config.json 이 있어도 새 템플릿으로 덮어씀(worker-secret 은 기존 보존)
#   --endpoint URL              config.json 생성 시 endpoint 지정 (기본: https://re.atimath.app/api/local-worker)
#   --worker-id ID              config.json 생성 시 workerId 지정 (기본: macmini-baeum-1)
#   --claude-config-dir DIR     config.json 에 기록할 Claude 계정 폴더 (기본: $CLAUDE_CONFIG_DIR)
#   --codex-home DIR            config.json 에 기록할 Codex 계정 폴더 (기본: $BAEUM_LIW_CODEX_HOME 또는 $CODEX_HOME)
#   --bridge PATH               복사할 gptimage2_codex.py 경로 (기본: ~/.agents/skills/gpt-image-2/scripts/gptimage2_codex.py 탐색)
#
# 설치 위치: ~/Library/Application Support/baeum-local-item-worker/
#   app/            작업기 코드·지침·assets/g3A_11i.png·bridge/{run_bridge.py,gptimage2_codex.py}
#   config.json     설정 (기존 파일이 있으면 --force-config 없이 절대 덮어쓰지 않음)
#   worker-secret   BAEUM_LOCAL_WORKER_SECRET 공유 비밀값(0600, 기존 파일 절대 덮어쓰지 않음)
#   worker.log      구조화 JSONL 로그(문제 내용·학생 정보·비밀값 미포함)
set -euo pipefail

LABEL="app.baeum.local-item-worker"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME="${BAEUM_LIW_RUNTIME:-$HOME/Library/Application Support/baeum-local-item-worker}"
APP="$RUNTIME/app"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

# 외장 SSD 홈 볼륨(Owners: Disabled)에서는 launchd 가 ~/Library/LaunchAgents 의 plist 를 거부(Bootstrap failed: 5)할 수 있어
# 시스템 디스크의 /Users/<user>/Library/LaunchAgents 로 자동 배치한다.
owners_disabled() {
  local mount
  mount="$(df -P "$1" 2>/dev/null | tail -1 | sed -E 's/^.*[0-9]+%[[:space:]]+//')"
  [ -n "$mount" ] && diskutil info "$mount" 2>/dev/null | grep -Eq 'Owners:[[:space:]]+Disabled'
}
SYS_AGENTS="/Users/$(id -un)/Library/LaunchAgents"
if owners_disabled "$HOME" && [ -d "$SYS_AGENTS" ] && [ "$SYS_AGENTS" != "$HOME/Library/LaunchAgents" ]; then
  PLIST="$SYS_AGENTS/$LABEL.plist"
fi

MODE="install"
FORCE_CONFIG=0
OPT_ENDPOINT="${BAEUM_LIW_ENDPOINT:-https://re.atimath.app/api/local-worker}"
OPT_WORKER_ID="${BAEUM_LIW_WORKER_ID:-macmini-baeum-1}"
OPT_CLAUDE_DIR="${BAEUM_LIW_CLAUDE_CONFIG_DIR:-${CLAUDE_CONFIG_DIR:-}}"
OPT_CODEX_HOME="${BAEUM_LIW_CODEX_HOME:-${CODEX_HOME:-}}"
OPT_BRIDGE="${BAEUM_LIW_IMAGE_BRIDGE:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --uninstall) MODE="uninstall" ;;
    --no-start) MODE="no-start" ;;
    --force-config) FORCE_CONFIG=1 ;;
    --endpoint) shift; OPT_ENDPOINT="${1:-}" ;;
    --worker-id) shift; OPT_WORKER_ID="${1:-}" ;;
    --claude-config-dir) shift; OPT_CLAUDE_DIR="${1:-}" ;;
    --codex-home) shift; OPT_CODEX_HOME="${1:-}" ;;
    --bridge) shift; OPT_BRIDGE="${1:-}" ;;
    -h|--help) sed -n '2,22p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "알 수 없는 옵션: $1" >&2; exit 2 ;;
  esac
  shift
done

stop_agent() {
  if launchctl print "gui/$UID/$LABEL" >/dev/null 2>&1; then
    launchctl bootout "gui/$UID/$LABEL" || true
    for _ in $(seq 1 25); do
      launchctl print "gui/$UID/$LABEL" >/dev/null 2>&1 || break
      sleep 1
    done
  fi
}

if [ "$MODE" = "uninstall" ]; then
  stop_agent
  rm -f "$PLIST" "$HOME/Library/LaunchAgents/$LABEL.plist" "$SYS_AGENTS/$LABEL.plist"
  rm -rf "$APP"
  echo "제거했습니다. 설정과 비밀값은 보존했습니다: $RUNTIME"
  exit 0
fi

NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "node 를 찾지 못했습니다(Homebrew: /opt/homebrew/bin/node)." >&2; exit 1; }
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || { echo "Node 22 이상이 필요합니다(현재: $NODE_MAJOR)." >&2; exit 1; }

CLAUDE_DIR="$HOME/.local/bin"
if command -v claude >/dev/null 2>&1; then
  CLAUDE_DIR="$(dirname "$(command -v claude)")"
fi
AGENT_PATH="$CLAUDE_DIR:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# GPT Image 2 브리지 원본 위치 탐색
BRIDGE_SRC=""
if [ -n "$OPT_BRIDGE" ] && [ -f "$OPT_BRIDGE" ]; then
  BRIDGE_SRC="$OPT_BRIDGE"
else
  for cand in \
    "$HOME/.agents/skills/gpt-image-2/scripts/gptimage2_codex.py" \
    "/Volumes/ssdmacmini 1/han ex/.agents/skills/gpt-image-2/scripts/gptimage2_codex.py" \
    "$HOME/.claude/skills/gpt-image-2-codex/scripts/gptimage2_codex.py"; do
    if [ -f "$cand" ]; then
      BRIDGE_SRC="$cand"
      break
    fi
  done
fi

umask 077
mkdir -p "$RUNTIME" "$(dirname "$PLIST")"
chmod 700 "$RUNTIME"

# 앱 사본 복사 (assets/g3A_11i.png, guidelines, bridge/run_bridge.py 포함; samples·install.sh·테스트 제외)
stop_agent
rm -rf "$APP.new"
mkdir -p "$APP.new"
( cd "$SRC" && tar -cf - --exclude './samples' --exclude './install.sh' --exclude './smoke*.mjs' --exclude '.DS_Store' . ) | ( cd "$APP.new" && tar -xf - )
if [ -n "$BRIDGE_SRC" ]; then
  mkdir -p "$APP.new/bridge"
  cp "$BRIDGE_SRC" "$APP.new/bridge/gptimage2_codex.py"
fi
rm -rf "$APP"
mv "$APP.new" "$APP"
chmod -R go-rwx "$APP"
chmod u+x "$APP/worker.mjs" "$APP/bridge/run_bridge.py"

# config.json 생성 (이미 있으면 --force-config 없이는 절대 덮어쓰지 않음)
CONFIG_FILE="$RUNTIME/config.json"
if [ ! -f "$CONFIG_FILE" ] || [ "$FORCE_CONFIG" -eq 1 ]; then
  "$NODE" -e '
    const fs = require("node:fs");
    const [outPath, endpoint, workerId, claudeDir, codexHome, appDir] = process.argv.slice(1);
    const bridgePath = fs.existsSync(`${appDir}/bridge/gptimage2_codex.py`) ? `${appDir}/bridge/gptimage2_codex.py` : "";
    const cfg = {
      schemaVersion: 1,
      enabled: true,
      endpoint,
      workerId,
      pollMs: 3000,
      heartbeatMs: 30000,
      leaseSeconds: 300,
      models: {
        author: "claude-opus-5-5",
        verify: "claude-opus-5-5",
        review: "claude-opus-5-5",
        figure: "claude-opus-5-5",
        fallback: "claude-sonnet-5-5"
      },
      claudeConfigDir: claudeDir,
      image: {
        enabled: true,
        bridge: bridgePath,
        styleRef: `${appDir}/assets/g3A_11i.png`,
        codexHome,
        hostModel: "auto",
        quality: "medium",
        aspect: "landscape"
      }
    };
    fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  ' "$CONFIG_FILE" "$OPT_ENDPOINT" "$OPT_WORKER_ID" "$OPT_CLAUDE_DIR" "$OPT_CODEX_HOME" "$APP"
  chmod 600 "$CONFIG_FILE"
  echo "설정 작성: $CONFIG_FILE"
else
  echo "기존 설정 보존: $CONFIG_FILE (덮어쓰려면 --force-config)"
fi

# plist 생성
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
subst() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }
sed -e "s|__NODE__|$(subst "$(xml "$NODE")")|g" \
    -e "s|__APP__|$(subst "$(xml "$APP")")|g" \
    -e "s|__RUNTIME__|$(subst "$(xml "$RUNTIME")")|g" \
    -e "s|__PATH__|$(subst "$(xml "$AGENT_PATH")")|g" \
    -e "s|__HOME__|$(subst "$(xml "$HOME")")|g" \
    "$SRC/launchd/$LABEL.plist.template" > "$PLIST"

if [ -n "$OPT_CLAUDE_DIR" ]; then
  /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:CLAUDE_CONFIG_DIR string $OPT_CLAUDE_DIR" "$PLIST"
fi
if [ -n "$OPT_CODEX_HOME" ]; then
  /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:BAEUM_LIW_CODEX_HOME string $OPT_CODEX_HOME" "$PLIST"
fi
chmod 600 "$PLIST"
plutil -lint "$PLIST" >/dev/null

echo "앱:    $APP"
echo "plist: $PLIST"
echo "도구 점검(--check, 네트워크 없음):"
PATH="$AGENT_PATH" "$NODE" "$APP/worker.mjs" --check --runtime "$RUNTIME" || echo "  ↑ 빠진 도구 또는 Codex 인증을 확인하세요."

if [ ! -f "$RUNTIME/worker-secret" ]; then
  echo
  echo "아직 등록하지 않았습니다: $RUNTIME/worker-secret (0600) 을 생성해 Cloudflare Worker의 BAEUM_LOCAL_WORKER_SECRET 값과 맞춘 뒤 다시 실행하세요."
  echo "  예: openssl rand -base64 48 | tr '+/' '-_' | tr -d '=' > \"$RUNTIME/worker-secret\" && chmod 600 \"$RUNTIME/worker-secret\""
  exit 0
fi

if [ "$MODE" = "no-start" ]; then
  echo "launchd 등록은 건너뛰었습니다(--no-start)."
  exit 0
fi

launchctl bootstrap "gui/$UID" "$PLIST"
if [ "$PLIST" != "$HOME/Library/LaunchAgents/$LABEL.plist" ]; then
  echo "참고: 홈 볼륨이 소유권 무시(Owners: Disabled)라 plist 를 시스템 디스크($PLIST)에서 올렸습니다."
fi
echo "등록 완료. 상태 확인: launchctl print gui/$UID/$LABEL | head -20"
echo "로그 확인: tail -f \"$RUNTIME/worker.log\""
