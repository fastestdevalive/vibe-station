#!/usr/bin/env bash
# Write GITHUB_TOKEN / GITLAB_TOKEN into repo-root .env for dev sandboxes.
# Tokens are read from the host `gh` and `glab` logins — never printed.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${VST_FORGE_ENV_FILE:-$ROOT/.env}"

gitlab_token() {
  local t
  t="$(glab auth status --show-token 2>/dev/null | awk '/^Token:/ {print $2; exit}')" || true
  if [ -n "$t" ] && [ "$t" != "**************************" ]; then
    printf '%s' "$t"
    return 0
  fi
  python3 <<'PY'
import os, re
p = os.path.expanduser("~/.config/glab-cli/config.yml")
try:
    text = open(p).read()
    m = re.search(r"^\s*token:\s*(\S+)\s*$", text, re.M)
    if m:
        print(m.group(1), end="")
except OSError:
    pass
PY
}

github_token() {
  gh auth token 2>/dev/null || true
}

GITLAB_T="$(gitlab_token)"
GITHUB_T="$(github_token)"

if [ -z "$GITLAB_T" ]; then
  echo "error: no GitLab token — run: glab auth login" >&2
  exit 1
fi
if [ -z "$GITHUB_T" ]; then
  echo "error: no GitHub token — run: gh auth login" >&2
  exit 1
fi

umask 077
cat > "$ENV_FILE" <<EOF
# Forge tokens for docker-compose.dev.yml (gitignored). Regenerate with:
#   scripts/sync-forge-tokens-to-env.sh
GITHUB_TOKEN=${GITHUB_T}
GITLAB_TOKEN=${GITLAB_T}
VST_GITLAB_TOKEN=${GITLAB_T}
EOF
chmod 600 "$ENV_FILE"
echo "Wrote ${ENV_FILE} (gitlab ${#GITLAB_T} chars, github ${#GITHUB_T} chars)"