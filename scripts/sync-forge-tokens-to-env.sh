#!/usr/bin/env bash
# Write GITHUB_TOKEN / GITLAB_TOKEN into repo-root .env for dev sandboxes.
# Tokens come only from the host `gh` / `glab` commands — never from a
# vendor credential file, and never printed.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${VST_FORGE_ENV_FILE:-$ROOT/.env}"

gitlab_token() {
  local out
  # Env tokens would be echoed back by `config get`, and would authenticate the
  # refresh call instead of the stored sign-in.
  local clean=(env -u GITLAB_TOKEN -u GITLAB_ACCESS_TOKEN -u OAUTH_TOKEN -u VST_GITLAB_TOKEN
    GLAB_SEND_TELEMETRY=false GLAB_CHECK_UPDATE=false NO_COLOR=1)
  # `config get` returns the stored token as-is; an API call first makes glab
  # refresh an expired OAuth token.
  local bound=()
  if command -v timeout >/dev/null 2>&1; then bound=(timeout 30); fi
  "${clean[@]}" ${bound[@]+"${bound[@]}"} glab api user --hostname gitlab.com >/dev/null 2>&1 || true
  out="$("${clean[@]}" glab config get token --host gitlab.com 2>/dev/null)" || return 0
  # Accept one token only, never a message.
  case "$out" in *[[:space:]]*) return 0 ;; esac
  printf '%s' "$out"
}

github_token() {
  local out
  out="$(gh auth token --hostname github.com 2>/dev/null)" || return 0
  printf '%s' "$out"
}

GITLAB_T="$(gitlab_token)"
GITHUB_T="$(github_token)"

if [ -z "$GITLAB_T" ] && [ -z "$GITHUB_T" ]; then
  echo "error: no forge tokens — run: gh auth login and/or glab auth login" >&2
  exit 1
fi
[ -z "$GITLAB_T" ] && echo "warning: no GitLab token from glab — run: glab auth login (previous .env token kept, if any)" >&2
[ -z "$GITHUB_T" ] && echo "warning: no GitHub token from gh — run: gh auth login (previous .env token kept, if any)" >&2

# Preserve unrelated .env settings: replace only the two token lines.
# Write via a temp file so the final file is 0600 from the first byte.
umask 077
TMP_FILE="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"
trap 'rm -f "$TMP_FILE"' EXIT
PREV_GITHUB="" PREV_GITLAB=""
if [ -f "$ENV_FILE" ]; then
  PREV_GITHUB="$(grep -E '^GITHUB_TOKEN=' "$ENV_FILE" | tail -1 || true)"
  PREV_GITLAB="$(grep -E '^GITLAB_TOKEN=' "$ENV_FILE" | tail -1 || true)"
  grep_status=0
  grep -v -E '^(GITHUB_TOKEN|GITLAB_TOKEN)=' "$ENV_FILE" > "$TMP_FILE" || grep_status=$?
  # grep: 1 = every line filtered (fine); >1 = a real read error — abort
  # rather than replacing an unreadable file with only the fresh tokens.
  if [ "$grep_status" -gt 1 ]; then
    echo "error: could not read $ENV_FILE (grep exit $grep_status); leaving it untouched" >&2
    exit 1
  fi
else
  printf '# Forge tokens for docker-compose.dev.yml (gitignored). Regenerate with:\n#   scripts/sync-forge-tokens-to-env.sh\n' > "$TMP_FILE"
fi
# A forge whose CLI is missing/signed out keeps its previous .env token
# instead of having it silently deleted by the other forge's refresh.
if [ -n "$GITHUB_T" ]; then printf 'GITHUB_TOKEN=%s\n' "$GITHUB_T" >> "$TMP_FILE"; elif [ -n "$PREV_GITHUB" ]; then printf '%s\n' "$PREV_GITHUB" >> "$TMP_FILE"; fi
if [ -n "$GITLAB_T" ]; then printf 'GITLAB_TOKEN=%s\n' "$GITLAB_T" >> "$TMP_FILE"; elif [ -n "$PREV_GITLAB" ]; then printf '%s\n' "$PREV_GITLAB" >> "$TMP_FILE"; fi
chmod 600 "$TMP_FILE"
mv "$TMP_FILE" "$ENV_FILE"
trap - EXIT
echo "Wrote ${ENV_FILE} (gitlab ${#GITLAB_T} chars, github ${#GITHUB_T} chars)"
