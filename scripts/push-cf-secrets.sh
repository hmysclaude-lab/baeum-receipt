#!/usr/bin/env bash
set -euo pipefail

# Push local `.dev.vars` secrets to Cloudflare Workers without printing secret values.
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f .dev.vars ]]; then
  echo "ERROR: .dev.vars not found in $ROOT_DIR" >&2
  exit 1
fi

npx wrangler whoami >/dev/null 2>&1 || {
  echo "ERROR: Wrangler is not authenticated. Run 'npx wrangler login' first." >&2
  exit 1
}

echo "==> Pushing secrets from .dev.vars to Cloudflare Worker 'baeum-receipt'..."
npx wrangler secret bulk .dev.vars
echo "==> Done! Verify active secret names with: npx wrangler secret list"
