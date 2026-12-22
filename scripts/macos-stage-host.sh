#!/usr/bin/env bash
# CI-PERF-18: CTest uses the build tree; only stage a separate, unsigned copy.
# Never return to the signing step (or let it clean the build tree) with tests alive.
set -euo pipefail
build=${1:?CMake build directory required}
app=.artifacts/host/OrbisHost.app
diagnostics=.artifacts/host-diagnostics
mkdir -p .artifacts/host "$diagnostics"

ctest --test-dir "$build" --parallel 4 --output-on-failure > "$diagnostics/ctest.log" 2>&1 &
tests=$!
finish() {
  local status=$? test_status=0
  trap - EXIT
  wait "$tests" || test_status=$?
  cat "$diagnostics/ctest.log"
  if [ "$status" -ne 0 ]; then exit "$status"; fi
  exit "$test_status"
}
trap finish EXIT

started=$SECONDS
cp -R "$build/Orbis Host.app" "$app"
"$QT_ROOT_DIR/bin/macdeployqt" "$app" -qmldir="$GITHUB_WORKSPACE/packages/windows-host/src/qml" -verbose=1
node scripts/prune-deployed-qt.mjs "$app" --qml-source "$GITHUB_WORKSPACE/packages/windows-host/src/qml"
resources="$app/Contents/Resources"
node scripts/package-host-runtime.mjs "$resources/runtime"
chmod +x "$resources/runtime/node/node"
cp LICENSE packages/windows-host/README.md packages/windows-host/THIRD-PARTY-NOTICES.md "$resources/"
cp -R packages/windows-host/licenses "$resources/"
printf 'unsigned-staging\t%d\n' "$((SECONDS - started))" >> "$diagnostics/timings.tsv"
