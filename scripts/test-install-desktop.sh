#!/usr/bin/env bash
# install.sh --desktop / --headless on macOS: staging, swap, rollback, cleanup and
# refusals. Darwin only. Runs a patched COPY of install.sh against a local http server
# with a throwaway HOME and Applications folder; never touches /Applications and never
# starts the app. The fixture app is unsigned, so `codesign` and `spctl` are stubs here
# (their paths are constants in install.sh, not env vars). The real codesign checks are
# covered by test-install-codesign.sh and, for releases, macos-verify-signed.sh.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
case "$(uname -s)" in Darwin) ;; *) echo "SKIP: macOS only"; exit 0 ;; esac
case "$(uname -m)" in arm64) ;; *) echo "SKIP: Apple Silicon only"; exit 0 ;; esac
for t in python3 curl shasum hdiutil cc; do
  command -v "$t" >/dev/null 2>&1 || { echo "SKIP: $t not found"; exit 0; }
done
CLI="vst-aarch64-apple-darwin.tar.gz"
DMG="vibe-station-aarch64-apple-darwin.dmg"

W="$(cd "$(mktemp -d)" && pwd -P)"
SERVER_PID=""
APP_PID=""
cleanup() {
  for p in $SERVER_PID $APP_PID; do kill "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; done
  chmod -R u+w "$W" 2>/dev/null || true
  rm -rf "$W"
}
trap cleanup EXIT
FAILS=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1 (rc=$RC)"; printf '%s\n' "$OUT" | sed 's/^/    | /'; FAILS=$((FAILS + 1)); }
check() { # label, then a command that must succeed
  local label="$1"; shift
  if "$@"; then pass "$label"; else fail "$label"; fi
}

# ── fixtures ─────────────────────────────────────────────────────────────────
WWW="$W/www"
REL="$WWW/good/releases/download/v9.9.9"
mkdir -p "$REL" "$W/pkg" "$W/vol/vibe-station.app/Contents/MacOS"
printf '#!/bin/sh\necho 9.9.9\n' >"$W/pkg/vst"
chmod 755 "$W/pkg/vst"
(cd "$W/pkg" && COPYFILE_DISABLE=1 tar -czf "$REL/$CLI" vst)
# A real Mach-O that just sleeps: the "app is running" case needs a process inside the bundle.
printf '#include <unistd.h>\nint main(void){sleep(300);return 0;}\n' >"$W/app.c"
cc -o "$W/vol/vibe-station.app/Contents/MacOS/vibe-station-desktop" "$W/app.c"
cat >"$W/vol/vibe-station.app/Contents/Info.plist" <<'PL'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>9.9.9</string></dict></plist>
PL
echo new >"$W/vol/vibe-station.app/Contents/version"
hdiutil create -quiet -fs HFS+ -volname vibe-station-test -srcfolder "$W/vol" "$REL/$DMG"
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
printf '# vibe-station release manifest v1\n# tag=v9.9.9\n%s  %s\n%s  %s\n' \
  "$(sha "$REL/$CLI")" "$CLI" "$(sha "$REL/$DMG")" "$DMG" >"$REL/SHA256SUMS"
# Shape-checked only: no minisign/openssl on PATH, so install.sh is in codesign mode.
printf 'untrusted comment: dummy\nRWQAAAA\ntrusted comment: x\nAAAA\n' >"$REL/SHA256SUMS.minisig"
# mk_case <name> <tag>: the same files published as another case or tag.
mk_case() {
  mkdir -p "$WWW/$1/releases/download"
  cp -R "$REL" "$WWW/$1/releases/download/$2"
  sed "s/^# tag=.*/# tag=$2/" "$REL/SHA256SUMS" >"$WWW/$1/releases/download/$2/SHA256SUMS"
}
mk_case tampered v9.9.9
mk_case old_app v9.9.10
mk_case no_cli v9.9.9
rm "$WWW/no_cli/releases/download/v9.9.9/$CLI"
printf x >>"$WWW/tampered/releases/download/v9.9.9/$DMG"

python3 -I - "$WWW" "$W/port" >"$W/server.log" 2>&1 <<'PY' &
import http.server, sys, functools, socketserver
root, portfile = sys.argv[1], sys.argv[2]
H = functools.partial(http.server.SimpleHTTPRequestHandler, directory=root)
with socketserver.TCPServer(("127.0.0.1", 0), H) as s:
    open(portfile, "w").write(str(s.server_address[1]))
    s.serve_forever()
PY
SERVER_PID=$!
for _ in $(seq 1 40); do [ -s "$W/port" ] && break; sleep 0.25; done
PORT="$(cat "$W/port")"

TOOLDIR="$W/tools"; mkdir -p "$TOOLDIR"
for t in sh curl tar mkdir chmod uname sed awk od wc head tail tr cut shasum mktemp cp rm mv ln cat basename dirname ls grep find date id gzip sleep sort; do
  ln -sf "$(command -v "$t")" "$TOOLDIR/$t"
done

# Stubs fail when the arguments contain $STUB_FAIL (e.g. "codesign:--deep", "spctl:", a path part).
for t in codesign spctl; do
  printf '#!/bin/sh\n[ -n "${STUB_FAIL:-}" ] || exit 0\ncase "%s:$*" in *"$STUB_FAIL"*) exit 3 ;; esac\n' "$t" >"$W/stub-$t"
  chmod 755 "$W/stub-$t"
done
sed -e "s|^CODESIGN=.*|CODESIGN=$W/stub-codesign|" -e "s|^SPCTL=.*|SPCTL=$W/stub-spctl|" "$ROOT/scripts/install.sh" >"$W/install.sh"

# mv stubs for the swap. "fail": the new app cannot be moved in. "term": the installer gets
# SIGTERM between the two renames.
mkdir -p "$W/mvfail" "$W/mvterm"
printf '#!/bin/sh\ncase "$1" in */.vibe-station-install.*) exit 1 ;; esac\nexec /bin/mv "$@"\n' >"$W/mvfail/mv"
printf '#!/bin/sh\n/bin/mv "$@" || exit 1\ncase "$2" in */.vibe-station.app.old-*) kill -TERM "$PPID" ;; esac\n' >"$W/mvterm/mv"
chmod 755 "$W/mvfail/mv" "$W/mvterm/mv"

# new_box <name>: a fresh HOME + Applications. run <case> [args]: uses the current box.
new_box() { BOX="$W/box-$1"; APPS="$BOX/Applications"; mkdir -p "$BOX/home" "$BOX/tmp" "$APPS"; }
run() {
  local c="$1"; shift
  RC=0
  OUT="$(env -i HOME="$BOX/home" TMPDIR="$BOX/tmp" PATH="${XPATH:+$XPATH:}$TOOLDIR" STUB_FAIL="${STUB_FAIL:-}" \
    VST_DOWNLOAD_BASE="http://127.0.0.1:$PORT/$c/releases" VST_API_BASE="http://127.0.0.1:$PORT/$c/api" \
    VST_INSTALL_DIR="$BOX/bin" VST_NO_MODIFY_PATH=1 VST_VERSION="${VER:-v9.9.9}" VST_APPLICATIONS_DIR="$APPS" \
    ${XENV:+"$XENV"} /bin/sh "$W/install.sh" "$@" 2>&1)" || RC=$?
}
old_app() { mkdir -p "$1/vibe-station.app/Contents"; echo old >"$1/vibe-station.app/Contents/version"; }
version_is() { [ "$(cat "$1/vibe-station.app/Contents/version" 2>/dev/null)" = "$2" ]; }
says() { printf '%s' "$OUT" | grep -qF -- "$1"; }
no_cli() { [ ! -e "$BOX/bin/vst" ]; }
# Nothing left behind: no staging/backup dirs, temp files or mounts.
clean() {
  [ -z "$(find "$APPS" "$BOX/home" -maxdepth 2 -name '.vibe-station*' 2>/dev/null)" ] &&
    [ -z "$(ls -A "$BOX/tmp")" ] && ! mount | grep -qF "$BOX"
}

# ── cases ────────────────────────────────────────────────────────────────────
fresh_ok() {
  [ "$RC" = 0 ] && version_is "$APPS" new && [ -x "$BOX/bin/vst" ] && clean &&
    xattr -p com.apple.quarantine "$APPS/vibe-station.app" | grep -q '^0181;[0-9a-f]\{8\};vibe-station;$'
}
new_box fresh; run good --desktop
check "desktop: fresh install, quarantined, nothing left behind" fresh_ok
echo stale >"$APPS/vibe-station.app/Contents/old-file"; echo old >"$APPS/vibe-station.app/Contents/version"
run good --desktop
upgrade_ok() { fresh_ok && [ ! -e "$APPS/vibe-station.app/Contents/old-file" ]; }
check "desktop: re-run replaces the whole bundle" upgrade_ok

new_box env; XENV=VST_DESKTOP=1 run good
check "desktop: VST_DESKTOP=1" fresh_ok
new_box env_flag; XENV=VST_DESKTOP=1 run good --headless
flag_wins() { [ "$RC" = 0 ] && [ ! -e "$APPS/vibe-station.app" ] && [ -x "$BOX/bin/vst" ]; }
check "a flag beats the other env var" flag_wins

refused() { [ "$RC" != 0 ] && version_is "$APPS" old && no_cli && clean && says "$1"; }
new_box refuse; old_app "$APPS"
run tampered --desktop
check "desktop: tampered dmg refused, old app kept" refused "checksum mismatch"
STUB_FAIL=".dmg" run good --desktop
check "desktop: dmg not signed by our team refused before mounting" refused "dmg is not signed by"
STUB_FAIL="codesign:--verify --deep" run good --desktop
check "desktop: broken app signature refused" refused "invalid code signature"
STUB_FAIL="and identifier" run good --desktop
check "desktop: wrong team or bundle id refused" refused "signed by Apple Developer ID team"
STUB_FAIL="spctl:" run good --desktop
check "desktop: Gatekeeper rejection refused" refused "Gatekeeper rejected"
STUB_FAIL="/.vibe-station-install." run good --desktop
check "desktop: staged copy that fails re-verification refused" refused "invalid code signature"
VER=v9.9.10 run old_app --desktop
check "desktop: app of another version refused" refused "is version 9.9.9, not v9.9.10"
run good --desktop --headless
check "both flags refused" refused "cannot be used together"
XPATH="$W/mvfail" run good --desktop
check "desktop: failed swap restores the old app" refused "restored the previous"
XPATH="$W/mvterm" run good --desktop
check "desktop: signal in the middle of the swap restores the old app" refused "restored the previous"

"$W/vol/vibe-station.app/Contents/MacOS/vibe-station-desktop" & APP_PID=$!
run good --desktop
elsewhere_ok() { [ "$RC" = 0 ] && version_is "$APPS" new && clean; }
check "desktop: a copy running from elsewhere does not block" elsewhere_ok
kill "$APP_PID"; wait "$APP_PID" 2>/dev/null || true
rm -f "$BOX/bin/vst"; echo old >"$APPS/vibe-station.app/Contents/version"
"$APPS/vibe-station.app/Contents/MacOS/vibe-station-desktop" & APP_PID=$!
run good --desktop
check "desktop: running app refused" refused "(pid $APP_PID)"
kill "$APP_PID"; wait "$APP_PID" 2>/dev/null || true
ln -s "$APPS/vibe-station.app/Contents/MacOS/vibe-station-desktop" "$BOX/link"
"$BOX/link" & APP_PID=$!
sleep 1
run good --desktop
check "desktop: app running through a symlink refused" refused "(pid $APP_PID)"
kill "$APP_PID"; wait "$APP_PID" 2>/dev/null || true; APP_PID=""

new_box no_cli; run no_cli --desktop
no_cli_ok() { [ "$RC" != 0 ] && version_is "$APPS" new && no_cli && clean && says "the CLI was not; run this again"; }
check "desktop: CLI failure after the app says so" no_cli_ok

new_box link; mkdir "$BOX/elsewhere"; ln -s "$BOX/elsewhere" "$APPS/vibe-station.app"; run good --desktop
link_ok() { [ "$RC" != 0 ] && [ -L "$APPS/vibe-station.app" ] && no_cli && says "is not an app bundle"; }
check "desktop: a symlink in the way is refused" link_ok

new_box readonly; old_app "$APPS"; chmod 555 "$APPS"; run good --desktop
readonly_ok() {
  [ "$RC" = 0 ] && version_is "$BOX/home/Applications" new && version_is "$APPS" old && clean &&
    says "is not writable" && says "another copy is at $APPS/vibe-station.app"
}
check "desktop: falls back to ~/Applications" readonly_ok
new_box nowhere; chmod 555 "$APPS" "$BOX/home"; run good --desktop
nowhere_ok() { [ "$RC" != 0 ] && no_cli && clean && says "cannot create"; }
check "desktop: no writable Applications folder refused" nowhere_ok

new_box headless; old_app "$APPS"; run good --headless
headless_ok() { [ "$RC" = 0 ] && version_is "$APPS" old && [ -x "$BOX/bin/vst" ] && says "still installed at $APPS/vibe-station.app"; }
check "headless: CLI only, existing app kept and mentioned" headless_ok
new_box default; run good
default_ok() { [ "$RC" = 0 ] && [ ! -e "$APPS/vibe-station.app" ] && [ -x "$BOX/bin/vst" ] && says "sh -s -- --desktop"; }
check "no flag: CLI only, points to --desktop" default_ok

[ "$FAILS" -eq 0 ] || { echo "$FAILS failure(s)"; exit 1; }
echo "all passed"
