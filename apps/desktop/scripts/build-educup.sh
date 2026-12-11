#!/usr/bin/env bash
# Run from the repo root after installing JS dependencies and the platform's Tauri prerequisites.
set -euo pipefail
export DO_NOT_TRACK=1 BUN_ENABLE_CRASH_REPORTING=0 BUN_CRASH_REPORT_URL=

platform=${1:?usage: build-educup.sh linux|windows|macos}
desktop=apps/desktop
bin="$desktop/src-tauri/binaries"
native="$desktop/src-tauri/native"
mkdir -p "$bin"
config=(--config src-tauri/tauri.native.conf.json --config src-tauri/tauri.educup.conf.json)

sidecars() {
  local triple=$1 bun_target=$2 browser_target=$3 exe=${4:-}
  local version asset sha out metadata
  bun build --compile --target="$bun_target" apps/server/runner/main.ts --outfile "$bin/agentes-runner-$triple$exe"
  metadata=$(bun -e '
    import { AGENT_BROWSER_SHA256, AGENT_BROWSER_VERSION, agentBrowserAsset } from "./packages/adapters/src/machine-protocol.ts";
    const target = process.argv[1];
    console.log([AGENT_BROWSER_VERSION, agentBrowserAsset(target), AGENT_BROWSER_SHA256[target]].join(" "));
  ' "$browser_target")
  read -r version asset sha <<< "$metadata"
  out="$bin/agent-browser-$triple$exe"
  curl -fsSL --retry 3 -o "$out" "https://github.com/vercel-labs/agent-browser/releases/download/v$version/$asset"
  bun -e '
    const [file, expected] = process.argv.slice(1);
    const actual = new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex");
    if (actual !== expected) throw new Error(`Checksum mismatch for ${file}: ${actual}`);
  ' "$out" "$sha"
  chmod +x "$bin/agentes-runner-$triple$exe" "$out"
  bun "$desktop/scripts/fetch-agent-desktop.ts" "$bin" "$triple"
}

case "$platform" in
  linux)
    sidecars x86_64-unknown-linux-gnu bun-linux-x64-baseline linux-x64
    export PATCHELF="$PWD/$desktop/scripts/patchelf-keep-sidecars.sh"
    ;;
  windows)
    sidecars x86_64-pc-windows-msvc bun-windows-x64-baseline win32-x64 .exe
    ;;
  macos)
    sidecars aarch64-apple-darwin bun-darwin-arm64 darwin-arm64
    sidecars x86_64-apple-darwin bun-darwin-x64 darwin-x64
    for name in agentes-runner agent-browser agent-desktop agent-desktop-macos-helper; do
      lipo -create -output "$bin/$name-universal-apple-darwin" \
        "$bin/$name-aarch64-apple-darwin" "$bin/$name-x86_64-apple-darwin"
      chmod +x "$bin/$name-universal-apple-darwin"
    done
    config+=(--target universal-apple-darwin)
    ;;
  *) echo "Unknown desktop platform: $platform" >&2; exit 2 ;;
esac

# GitHub builds these once on Linux. A local build prepares them here.
if [[ "${EDUCUP_DESKTOP_PREBUILT_NATIVE:-}" != 1 ]]; then
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  bun scripts/native-package.ts folders --out "$tmp" --version desktop
  rm -rf "$native/server" "$native/web" "$native/licenses/npm"
  mkdir -p "$native/licenses"
  cp -R "$tmp/agentes/desktop/"{server,web} "$native/"
  cp -R "$tmp/agentes/desktop/licenses/npm" "$native/licenses/"
fi
test -s "$native/server/native.js"
test -s "$native/web/index.html"
test -d "$native/licenses/npm"

cd "$desktop"
bun scripts/icons.ts
case "$platform" in
  macos)
    bun run tauri icon app-icon.png
    bun scripts/dmg-art.ts
    ;;
  windows)
    bun run tauri icon app-icon-tile.png
    bun scripts/installer-art.ts
    ;;
  linux) bun run tauri icon app-icon-tile.png ;;
esac
bun run tauri build "${config[@]}" --verbose
