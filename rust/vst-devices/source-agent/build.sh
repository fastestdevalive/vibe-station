#!/usr/bin/env bash
# Builds the source-line agent: vst-source.dex, one .so per emulator ABI and
# SHA256SUMS, all committed and embedded in the daemon. Needs a JDK and the
# Android SDK (build-tools 36.0.0, platform 36, NDK 30.0.16248370).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
tools="$sdk/build-tools/36.0.0"
android="$sdk/platforms/android-36/android.jar"
ndk="${ANDROID_NDK_HOME:-$sdk/ndk/30.0.16248370}"
clang=("$ndk"/toolchains/llvm/prebuilt/*/bin)
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

mkdir "$out/classes"
javac -Xlint:-options -source 8 -target 8 -g:none -classpath "$android" -d "$out/classes" \
  src/vstsource/*.java
"$tools/d8" --release --min-api 29 --lib "$android" --output "$out" "$out"/classes/vstsource/*.class
cp "$out/classes.dex" vst-source.dex

for abi in arm64-v8a:aarch64 x86_64:x86_64; do
  "${clang[0]}/${abi#*:}-linux-android29-clang" -shared -fPIC -Os -s -Wall -Wextra -Werror \
    -ffile-prefix-map="$PWD"=. -Wl,-z,max-page-size=16384 -Wl,--build-id=none \
    agent.c -ldl -o "vst-source-${abi%:*}.so"
done
shasum -a 256 vst-source.dex vst-source-*.so | tee SHA256SUMS
