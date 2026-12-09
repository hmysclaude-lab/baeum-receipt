#!/usr/bin/env bash
set -euo pipefail

# ============================================================================
# 배움잇다 · H-STEPS 질문 영수증 Production Deployment Gate & Driver
# Usage:
#   ./scripts/deploy-prod.sh --dry-run   # Full pre-flight verification + wrangler dry-run
#   ./scripts/deploy-prod.sh --deploy    # Full pre-flight + clean git check + wrangler deploy
# ============================================================================

MODE="${1:---dry-run}"
if [[ "$MODE" != "--dry-run" && "$MODE" != "--deploy" ]]; then
  echo "Usage: $0 [--dry-run | --deploy]" >&2
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> [1/6] Checking git working tree..."
if [[ "$MODE" == "--deploy" ]] && [[ -n "$(git status --porcelain)" ]]; then
  echo "ERROR: Refusing --deploy on a dirty git working tree. Commit or stash changes first." >&2
  exit 1
fi

echo "==> [2/6] Running TypeScript typecheck (client + worker)..."
npm run typecheck

echo "==> [3/6] Running unit & security tests (Vitest + zero-eval check)..."
npm test
node --disallow-code-generation-from-strings -e 'import("./src/lib/rationalVerify.ts").then(m => { const r = m.verifyCalculationDetailed("2+2", "5"); if (r.status !== "mismatch") process.exit(1); })'

echo "==> [4/6] Building production Vite bundle..."
npm run build

echo "==> [5/6] Running live local workerd security & strict-CSP E2E verification..."
node scripts/verify-workerd-security.mjs
node scripts/verify-e2e-csp.mjs

if [[ "$MODE" == "--dry-run" ]]; then
  echo "==> [6/6] Running wrangler deploy --dry-run..."
  npx wrangler deploy --dry-run
  echo ""
  echo "DEPLOY GATE PASSED (dry-run). To deploy live:"
  echo "  1. npx wrangler login   (or export CLOUDFLARE_API_TOKEN & CLOUDFLARE_ACCOUNT_ID)"
  echo "  2. Apply supabase/migrations/20261209_0001_initial_schema.sql to your dedicated Supabase project"
  echo "  3. Set Worker secrets: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, ALLOWED_TEACHER_EMAILS, ANTHROPIC_API_KEY, GOOGLE_VERTEX_SA_KEY, KEY_ENCRYPTION_SECRET"
  echo "  4. ./scripts/deploy-prod.sh --deploy"
  exit 0
fi

echo "==> [6/6] Checking Cloudflare auth and deploying live..."
npx wrangler whoami >/dev/null 2>&1 || {
  echo "ERROR: Wrangler is not authenticated. Run 'npx wrangler login' or set CLOUDFLARE_API_TOKEN." >&2
  exit 1
}
npx wrangler deploy
echo ""
echo "LIVE DEPLOY COMPLETE!"
