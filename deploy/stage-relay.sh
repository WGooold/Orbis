#!/usr/bin/env bash
# CI-PERF-12: overlap the two independent staging paths. Neither is allowed to
# change the running container, live downloads, data or deployed-commit.
set -euo pipefail
archive="/tmp/orbis-relay-$RELEASE.tar.gz"
remote_script="/tmp/orbis-remote-deploy-$RELEASE.sh"
options=(-i "$SSH_KEY_FILE" -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=20)

upload_source() {
  scp -P "$PORT" "${options[@]}" "$archive" "$TARGET:$archive"
  scp -P "$PORT" "${options[@]}" deploy/remote-deploy.sh "$TARGET:$remote_script"
}

upload_downloads() {
  upload_args=(
    --archive "/tmp/orbis-downloads-$RELEASE.tar"
    --remote-archive "/tmp/orbis-downloads-$RELEASE.tar"
    --target "$TARGET"
    --port "$PORT"
    --key-file "$SSH_KEY_FILE"
    --app-dir "$APP_DIR"
    --root /tmp/orbis-windows-artifact
    --root /tmp/orbis-macos-artifact
    --root /tmp/orbis-linux-artifact
    --workers 8
  )
  if [[ -n "$WINDOWS_BUILD_RUN" ]]; then upload_args+=(--windows-selected); fi
  if [[ -n "$MACOS_BUILD_RUN" ]]; then upload_args+=(--macos-selected); fi
  if [[ -n "$LINUX_BUILD_RUN" ]]; then upload_args+=(--linux-selected); fi
  python3 deploy/upload-host-downloads.py "${upload_args[@]}"
}

if [[ -z "$WINDOWS_BUILD_RUN" && -z "$MACOS_BUILD_RUN" && -z "$LINUX_BUILD_RUN" ]]; then
  upload_source
  exit 0
fi

# Both children inherit errexit. Reap both even on failure before releasing the
# deploy concurrency group. Only the next workflow step is allowed to promote.
(
  upload_source
  receipt=$(ssh -p "$PORT" "${options[@]}" "$TARGET" "bash $remote_script --prepare-image '$RELEASE' '$archive'")
  if [[ ! "$receipt" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    echo 'Missing or invalid staged Relay image ID' >&2
    exit 2
  fi
  echo "PREPARED_RELAY_IMAGE=$receipt" >> "$GITHUB_ENV"
) &
image_pid=$!
upload_downloads &
downloads_pid=$!
status=0
wait "$image_pid" || status=$?
wait "$downloads_pid" || status=$?
exit "$status"
