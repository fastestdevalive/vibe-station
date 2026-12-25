#!/usr/bin/env bash
# Builds vst-helper.apk and its SHA-256, both committed and embedded in the
# daemon. Needs a JDK and the Android SDK (build-tools 36.0.0, platform 36).
#
# debug.keystore exists only to sign this helper (password `android`, not a
# secret). Keeping one key lets a newer helper replace an installed one.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
tools="$sdk/build-tools/36.0.0"
android="$sdk/platforms/android-36/android.jar"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

"$tools/aapt2" compile --dir res -o "$out/res.zip"
"$tools/aapt2" link -o "$out/unaligned.apk" --manifest AndroidManifest.xml -I "$android" \
  --min-sdk-version 29 --target-sdk-version 35 "$out/res.zip"
mkdir "$out/classes"
javac -Xlint:-options -source 8 -target 8 -classpath "$android" -d "$out/classes" \
  src/dev/vibestation/helper/*.java
"$tools/d8" --release --min-api 29 --lib "$android" --output "$out" \
  "$out"/classes/dev/vibestation/helper/*.class
# A fixed time, so the same source gives the same bytes.
TZ=UTC touch -t 202601010000 "$out/classes.dex"
(cd "$out" && TZ=UTC zip -q -X unaligned.apk classes.dex)
"$tools/zipalign" -f 4 "$out/unaligned.apk" "$out/aligned.apk"
"$tools/apksigner" sign --ks debug.keystore --ks-pass pass:android \
  --v4-signing-enabled false --out vst-helper.apk "$out/aligned.apk"
shasum -a 256 vst-helper.apk > vst-helper.apk.sha256
cat vst-helper.apk.sha256
