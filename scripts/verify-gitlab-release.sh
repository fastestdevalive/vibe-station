#!/usr/bin/env bash
# Release-style gate for GitLab SCM: container glab + Rust mocks + headless UI verify.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${VST_VERIFY_PORT:-7191}"
URL="${VST_VERIFY_URL:-http://localhost:${PORT}}"
WORKTREE="${VST_SANDBOX_WORKTREE:-gitlab-verify}"
CONTAINER="${WORKTREE}-vst-dev-1"

log() { printf '==> %s\n' "$*"; }

log "Rust unit/integration (vst-scm gitlab + routes + lifecycle)"
(
  cd "$ROOT/rust"
  cargo test -p vst-scm --test gitlab_fetch --quiet
  cargo test -p vst-lifecycle gitlab_remote_writes_open_mr_on_main_session --quiet
  cargo test -p vst-routes --test worktree_pr_route pr_returns_gitlab --quiet
)

log "Web UI unit (VcsPrSlot GitLab copy)"
(
  cd "$ROOT/web-ui"
  npm test -- --run src/components/vcs/VcsPrSlot.test.tsx 2>/dev/null || \
    npx vitest run src/components/vcs/VcsPrSlot.test.tsx
)

if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  log "Starting dev sandbox on port ${PORT} (worktree-name=${WORKTREE})"
  VST_SANDBOX_PORT="$PORT" "$ROOT/scripts/dev-sandbox.sh" up \
    "$WORKTREE" \
    --port="$PORT"
  sleep 8
fi

log "Optional glab binary (install in container when needed — same as gh)"
if docker exec -u vst "$CONTAINER" sh -c 'command -v glab' >/dev/null 2>&1; then
  docker exec -u vst "$CONTAINER" glab --version
else
  echo "(skip: glab not installed in container — OK if GITLAB_TOKEN is forwarded)"
fi

log "Doctor API (gitlab-auth must be ok — env token or glab)"
DOCTOR_JSON="$(curl -fsS "${URL}/api/doctor")"
DOCTOR_JSON="$DOCTOR_JSON" python3 -c '
import json, os, sys
doc = json.loads(os.environ["DOCTOR_JSON"])
checks = {c["name"]: c for c in (doc.get("checks") or doc.get("items") or [])}
for name in ("gitlab-cli", "gitlab-auth"):
    if name not in checks:
        sys.exit(f"missing doctor check: {name}")
cli = checks["gitlab-cli"]
auth = checks["gitlab-auth"]
if auth["status"] not in ("ok", "warn"):
    sys.exit("gitlab-auth not ok: " + str(auth.get("message")))
print("gitlab-cli:", cli.get("status"), "-", cli.get("message", ""))
print("gitlab-auth:", auth["status"], "-", auth.get("message", ""))
'

log "Headless browser verify (doctor + VCS MR banner)"
(
  cd "$ROOT/web-ui"
  VST_VERIFY_URL="$URL" \
  VST_VERIFY_PROJECT_ID="${VST_VERIFY_PROJECT_ID:-gitlab-test-project}" \
  node scripts/verify-gitlab.mjs
)

log "All GitLab release checks passed (url=${URL})"