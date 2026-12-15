#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export VST_FORGE_ENV_FILE="$work/.env"
export PATH="$work:$PATH"
# The script must not let any of these reach glab.
export GITLAB_TOKEN=env-gitlab GITLAB_ACCESS_TOKEN=env-access OAUTH_TOKEN=env-oauth VST_GITLAB_TOKEN=env-vst

cat > "$work/gh" <<'STUB'
#!/usr/bin/env bash
[[ "$*" == "auth token --hostname github.com" ]] || exit 2
printf '%s\n' gh-fixture-token
STUB

cat > "$work/glab" <<'STUB'
#!/usr/bin/env bash
if [[ -n "${GITLAB_TOKEN-}${GITLAB_ACCESS_TOKEN-}${OAUTH_TOKEN-}${VST_GITLAB_TOKEN-}" ]]; then
  : > "$(dirname "$0")/leaked"
  exit 3
fi
[[ "$*" == "api user --hostname gitlab.com" ]] && exit 0
[[ "$*" == "config get token --host gitlab.com" ]] || exit 2
case "${GLAB_FIXTURE:-token}" in
  token) printf '%s\n' glpat-fixture-token ;;
  signed-out) ;;
  message) printf '%s\n' 'no token here' ;;
  failing) printf '%s\n' glpat-partial; exit 1 ;;
esac
STUB

chmod +x "$work/gh" "$work/glab"
printf '%s\n' 'UNRELATED=keep' 'GITLAB_TOKEN=stale' > "$VST_FORGE_ENV_FILE"

bash "$ROOT/scripts/sync-forge-tokens-to-env.sh" >/dev/null
grep -qx 'GITHUB_TOKEN=gh-fixture-token' "$VST_FORGE_ENV_FILE"
grep -qx 'GITLAB_TOKEN=glpat-fixture-token' "$VST_FORGE_ENV_FILE"
grep -qx 'UNRELATED=keep' "$VST_FORGE_ENV_FILE"

for fixture in signed-out message failing; do
  GLAB_FIXTURE="$fixture" bash "$ROOT/scripts/sync-forge-tokens-to-env.sh" >/dev/null 2>"$work/stderr"
  grep -qx 'GITLAB_TOKEN=glpat-fixture-token' "$VST_FORGE_ENV_FILE"
  grep -q '^warning: no GitLab token from glab' "$work/stderr"
done

[[ ! -e "$work/leaked" ]]
echo "ok"
