#!/usr/bin/env bash
# Build on the matching Linux architecture with the pinned release toolchain, after npm run build.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
[[ $(uname -s) == Linux ]] || { echo 'Use a native Linux build environment' >&2; exit 2; }
case "$(uname -m):$(node -p 'process.arch')" in
  x86_64:x64) arch=x64 ;;
  aarch64:arm64) arch=arm64 ;;
  *) echo 'Mismatched or unsupported build architecture' >&2; exit 2 ;;
esac
version=$(sed -nE 's/^project\(OrbisHost VERSION ([0-9]+\.[0-9]+\.[0-9]+) .*$/\1/p' packages/windows-host/CMakeLists.txt)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
name="OrbisHost-$version-linux-$arch-cli"
output=.artifacts/linux-host
mkdir -p "$output"
stage=$(mktemp -d "$output/.stage.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
bundle="$stage/$name"
# Match the bundled Node; do not inherit unrelated cross-compilation settings.
env -u GOOS -u GOARCH node scripts/package-host-runtime.mjs "$bundle/runtime"
printf '%s\n' "$version" > "$bundle/VERSION"
cat > "$bundle/orbis" <<'LAUNCHER'
#!/bin/sh
set -eu
here=$(dirname -- "$(readlink -f -- "$0")")
if [ "${1-}" = "--version" ] && [ "$#" -eq 1 ]; then
  cat "$here/VERSION"
  exit 0
fi
export PATH="$here/runtime/node:$PATH"
exec "$here/runtime/node/node" --enable-source-maps "$here/runtime/packages/host/dist/cli.js" "$@"
LAUNCHER
chmod 755 "$bundle/orbis"
if [[ "${ORBIS_VERIFY_UBUNTU_2204_GLIBC:-0}" == "1" ]]; then
  "$bundle/runtime/node/node" - "$bundle" <<'GLIBC_AUDIT'
import { execFileSync } from "node:child_process";
import { openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2];
const maxGlibc = [2, 35, 0];
const maxGlibcxx = [3, 4, 30];
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] ?? 0) - (b[2] ?? 0);
const parseVer = text => text.split(".").map(part => Number.parseInt(part, 10) || 0);
const walk = dir => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) walk(full);
    else if (info.isFile() && info.size >= 4) checkElf(full);
  }
};
const checkElf = file => {
  const fd = openSync(file, "r");
  const magic = Buffer.alloc(4);
  try {
    if (readSync(fd, magic, 0, 4, 0) !== 4) return;
  } finally {
    closeSync(fd);
  }
  if (magic[0] !== 0x7f || magic[1] !== 0x45 || magic[2] !== 0x4c || magic[3] !== 0x46) return;
  const out = execFileSync("objdump", ["-T", file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  for (const match of out.matchAll(/\b(GLIBC|GLIBCXX)_(\d+(?:\.\d+)+)\b/gu)) {
    const family = match[1];
    const ver = parseVer(match[2]);
    const ceiling = family === "GLIBC" ? maxGlibc : maxGlibcxx;
    if (compare(ver, ceiling) > 0) {
      throw new Error(`Ubuntu 22.04 ABI ceiling exceeded in ${file}: requires ${family}_${match[2]}`);
    }
  }
};
walk(root);
GLIBC_AUDIT
fi
tar -C "$stage" -czf "$stage/$name.tar.gz" "$name"
(cd "$stage" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
mv -- "$stage/$name.tar.gz" "$stage/$name.tar.gz.sha256" "$output/"
