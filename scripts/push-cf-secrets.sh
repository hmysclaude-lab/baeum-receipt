#!/usr/bin/env bash
set -euo pipefail

# Push ONLY secret keys from local `.dev.vars` to Cloudflare Workers (skipping plain vars in wrangler.jsonc).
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

TMP_JSON="$(mktemp)"
chmod 600 "$TMP_JSON"
trap 'rm -f "$TMP_JSON"' EXIT

python3 - "$TMP_JSON" <<'PY'
import json, pathlib, sys
ALLOWED_SECRETS = {
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "ALLOWED_TEACHER_EMAILS",
    "ANTHROPIC_API_KEY",
    "GOOGLE_VERTEX_SA_KEY",
    "GOOGLE_VERTEX_PROJECT",
    "VERTEX_CREDITS_VALID_UNTIL",
    "KEY_ENCRYPTION_SECRET",
}
out = {}
for line in pathlib.Path(".dev.vars").read_text(encoding="utf-8").splitlines():
    if "=" in line and not line.strip().startswith("#"):
        k, v = line.split("=", 1)
        k = k.strip()
        if k in ALLOWED_SECRETS and v.strip():
            out[k] = v.strip()
pathlib.Path(sys.argv[1]).write_text(json.dumps(out), encoding="utf-8")
print("Prepared secret keys:", sorted(out.keys()))
PY

echo "==> Pushing secrets to Cloudflare Worker 'baeum-receipt'..."
npx wrangler secret bulk "$TMP_JSON"
echo "==> Done! Active Worker secret names:"
npx wrangler secret list
