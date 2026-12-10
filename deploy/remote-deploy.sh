#!/usr/bin/env bash
# Runs on the Relay host. It expects the source archive and shared relay.env to
# already exist on that host. Secrets are preserved across releases.
# Invoked over SSH by .github/workflows/relay-deploy.yml — the only deployment
# entry point. This script never runs on a developer machine.
set -Eeuo pipefail

release="${1:?release id is required}"
archive="${2:?source archive path is required}"
app="${3:-/opt/orbis}"
public_health_url="${4:-https://relay.example.com/healthz}"
downloads_archive="${5:-}"
mcp_domains="${6:-}"

if [[ ! "$release" =~ ^[a-zA-Z0-9._-]+$ ]]; then
  echo "Invalid release id: $release" >&2
  exit 2
fi
if [[ ! -f "$archive" ]]; then
  echo "Source archive does not exist: $archive" >&2
  exit 2
fi

shared="$app/shared"
env_file="$shared/relay.env"
data_dir="$shared/data"
release_dir="$app/releases/$release"
image="orbis-relay:$release"
candidate="orbis-relay-candidate-$release"
previous="orbis-relay-previous-$(date +%s)"
active_container="orbis-relay"
# Keep rollback compatible with a server whose last deployed release used the old name.
previous_name="$active_container"
if ! docker inspect "$active_container" >/dev/null 2>&1 && docker inspect pi-remote-relay >/dev/null 2>&1; then
  previous_name="pi-remote-relay"
fi
old_moved=0
new_started=0
candidate_data=""

if [[ ! -f "$env_file" ]]; then
  echo "Missing $env_file. Run the one-time server setup before deploying." >&2
  exit 2
fi

# Idempotently enable Gemini MCP L4 SNI domain pool when configured by CI.
if [[ -n "$mcp_domains" ]]; then
  if ! grep -q '^ORBIS_MCP_DOMAINS=' "$env_file"; then
    printf '\nORBIS_MCP_DOMAINS=%s\n' "$mcp_domains" >> "$env_file"
    chmod 600 "$env_file"
  fi
fi

rollback() {
  local status=$?
  set +e
  docker rm -f "$candidate" >/dev/null 2>&1 || true
  if [[ -n "$candidate_data" ]]; then rm -rf -- "$candidate_data"; fi
  if [[ "$new_started" -eq 1 ]]; then
    docker rm -f orbis-relay >/dev/null 2>&1 || true
  fi
  if [[ "$old_moved" -eq 1 ]]; then
    docker rename "$previous" "$previous_name" >/dev/null 2>&1 || true
    docker start "$previous_name" >/dev/null 2>&1 || true
  fi
  echo "Relay deployment failed; the previous container was restored when available." >&2
  exit "$status"
}
trap rollback ERR

install -d -m 755 "$app/releases" "$shared" "$data_dir"
# The official Node image runs as uid/gid 1000.
chown 1000:1000 "$data_dir"
chmod 700 "$data_dir"

rm -rf "$release_dir"
install -d -m 755 "$release_dir"
tar -xzf "$archive" -C "$release_dir"

# Release downloads are separate from source and secrets. Only the CI-selected,
# checksummed Host artifacts are published (Windows installer + portable zip, and
# the macOS dmgs when their build run is passed), and the container gets a
# read-only mount.
install -d -m 755 "$shared/download-releases/empty"
downloads_dir="$(readlink -f "$shared/downloads-current" 2>/dev/null || true)"
if [[ ! -d "$downloads_dir" ]]; then downloads_dir="$shared/download-releases/empty"; fi
if [[ -n "$downloads_archive" ]]; then
  # Publish only the selected platforms while retaining verified downloads for
  # omitted ones. A fresh directory also prevents stale files after a retry.
  downloads_dir="$(python3 "$release_dir/deploy/prepare-host-downloads.py" \
    --archive "$downloads_archive" --previous "$downloads_dir" \
    --parent "$shared/download-releases" --release "$release")"
fi

# Android 的 APK 和版本元数据由 nginx 直接从 /var/www/orbis-downloads 服务（见
# nginx-orbis.conf 的 `try_files $uri @relay_download`），和 CI 归档的 Windows 下载不是
# 同一个目录。容器必须单独看到它，否则 /v1/site 的 androidVersion 永远是 null。
android_downloads=/var/www/orbis-downloads
android_options=()
if [[ -d "$android_downloads" ]]; then
  android_options=(-v "$android_downloads:/android-downloads:ro" -e ORBIS_ANDROID_DOWNLOADS_DIR=/android-downloads)
fi

cd "$release_dir"
# Build the archived source, never a developer machine dist directory.
docker build --build-arg "ORBIS_RELEASE_COMMIT=$release" -t "$image" -f Dockerfile .

# Start an isolated candidate first. It has no host port and receives no public
# traffic, but proves that the built image can load the persisted state and pass
# its health endpoint before the active container is touched. Startup may
# migrate or prune data; never let the candidate write into the active mount.
docker rm -f "$candidate" >/dev/null 2>&1 || true
candidate_data="$(mktemp -d "$shared/.candidate-data.XXXXXXXX")"
cp -a "$data_dir/." "$candidate_data/"
docker run -d \
  --name "$candidate" \
  --env-file "$env_file" \
  -v "$candidate_data:/data" \
  -v "$downloads_dir:/downloads:ro" -e ORBIS_DOWNLOADS_DIR=/downloads \
  ${android_options[@]+"${android_options[@]}"} \
  "$image" >/dev/null

candidate_healthy=0
for _ in $(seq 1 40); do
  if docker exec "$candidate" node -e \
    "fetch('http://127.0.0.1:8787/healthz').then(r => { if (!r.ok) process.exit(1) })" \
    >/dev/null 2>&1; then
    candidate_healthy=1
    break
  fi
  sleep 1
done
if [[ "$candidate_healthy" -ne 1 ]]; then
  docker logs --tail 80 "$candidate" >&2 || true
  false
fi
# A healthy HTTP process can still reject every installed Host. Check the actual
# version gates with invalid test credentials before touching the active service.
docker exec "$candidate" node packages/relay/dist/protocol-smoke.js
docker rm -f "$candidate" >/dev/null
rm -rf -- "$candidate_data"
candidate_data=""

# Keep the former container intact until both local and public health checks pass.
if docker inspect "$previous_name" >/dev/null 2>&1; then
  docker rm -f "$previous" >/dev/null 2>&1 || true
  docker rename "$previous_name" "$previous"
  docker stop "$previous" >/dev/null || true
  old_moved=1
fi

docker run -d \
  --name orbis-relay \
  --restart unless-stopped \
  --env-file "$env_file" \
  -v "$data_dir:/data" \
  -v "$downloads_dir:/downloads:ro" -e ORBIS_DOWNLOADS_DIR=/downloads \
  ${android_options[@]+"${android_options[@]}"} \
  -p 127.0.0.1:8787:8787 \
  -p 127.0.0.1:8444:8444 \
  "$image" >/dev/null
new_started=1

local_healthy=0
for _ in $(seq 1 40); do
  if local_health_body="$(curl -fsS --max-time 3 http://127.0.0.1:8787/healthz 2>/dev/null)" &&
    grep -q '"status":"ok"' <<<"$local_health_body"; then
    local_healthy=1
    break
  fi
  sleep 1
done
if [[ "$local_healthy" -ne 1 ]]; then
  docker logs --tail 80 orbis-relay >&2 || true
  false
fi

# Idempotently sync 1Panel OpenResty L4 SNI passthrough when present on the host.
configure_openresty_mcp_sni() {
  [[ -n "$mcp_domains" ]] || return 0
  local src="$release_dir/deploy/nginx-stream-mcp.conf"
  local stream_dir="/opt/1panel/www/stream.d"
  local conf_dir="/opt/1panel/www/conf.d"
  [[ -f "$src" && -d "$stream_dir" && -d "$conf_dir" ]] || return 0
  local container
  container="$(docker ps --format '{{.Names}}' | grep -E '^1Panel-openresty' | head -n 1 || true)"
  [[ -n "$container" ]] || return 0

  local target="$stream_dir/orbis-mcp-sni.conf"
  local needs_conf_update=0
  if grep -Eq 'listen[[:space:]]+(\[::\]:)?443[[:space:]]+ssl' "$conf_dir"/*.conf 2>/dev/null; then
    needs_conf_update=1
  fi
  if [[ "$needs_conf_update" -eq 0 && -f "$target" ]] && cmp -s "$src" "$target"; then
    return 0
  fi

  local backup_dir
  backup_dir="$(mktemp -d "$shared/.nginx-sni-backup.XXXXXXXX")"
  mkdir -p "$backup_dir/conf.d"
  cp -a "$conf_dir/." "$backup_dir/conf.d/"
  if [[ -f "$target" ]]; then cp -a "$target" "$backup_dir/orbis-mcp-sni.conf"; fi

  for f in "$conf_dir"/*.conf; do
    [[ -f "$f" ]] || continue
    sed -i -E 's/listen[[:space:]]+443[[:space:]]+ssl;/listen 127.0.0.1:8443 ssl;/g; s/listen[[:space:]]+\[::\]:443[[:space:]]+ssl;/listen [::1]:8443 ssl;/g' "$f"
  done
  cp "$src" "$target"

  if ! docker exec "$container" openresty -t; then
    cp -a "$backup_dir/conf.d/." "$conf_dir/"
    if [[ -f "$backup_dir/orbis-mcp-sni.conf" ]]; then
      cp -a "$backup_dir/orbis-mcp-sni.conf" "$target"
    else
      rm -f "$target"
    fi
    rm -rf -- "$backup_dir"
    echo "OpenResty SNI configuration test failed; restored previous config." >&2
    return 1
  fi
  docker exec "$container" openresty -s reload
  rm -rf -- "$backup_dir"
}
configure_openresty_mcp_sni

if ! public_health_body="$(curl -fsS --max-time 15 "$public_health_url")"; then
  echo "Public health check failed: $public_health_url" >&2
  false
fi
if ! grep -q '"status":"ok"' <<<"$public_health_body"; then
  echo "Public health check returned an unexpected response: $public_health_body" >&2
  false
fi
if ! grep -q "\"commit\":\"$release\"" <<<"$public_health_body"; then
  echo "Public health check is not serving the expected commit $release" >&2
  false
fi

# Check the public WebSocket path inside the rollback boundary as well.
docker exec orbis-relay node packages/relay/dist/protocol-smoke.js "${public_health_url%/healthz}"

# Pages and authentication must pass before marking the release healthy, so
# missing web assets still use the same container rollback as Relay failures.
site_url="${public_health_url%/healthz}/"
site_body="$(curl -fsS --max-time 20 "$site_url")"
admin_body="$(curl -fsS --max-time 20 "${site_url}admin/")"
grep -q 'Nothing But the Remote' <<<"$site_body"
grep -q 'Relay 控制台' <<<"$admin_body"
admin_status="$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' "${site_url}v1/admin/overview")"
test "$admin_status" = 401

ln -sfn "$release_dir" "$app/current"
ln -sfn "$downloads_dir" "$shared/downloads-current"
# This marker lets the CI entry point compare the next HEAD with the version
# actually running on this host, instead of guessing from the latest commit.
printf '%s\n' "$release" > "$shared/deployed-commit"
chmod 600 "$shared/deployed-commit"
if [[ "$old_moved" -eq 1 ]]; then
  docker rm "$previous" >/dev/null 2>&1 || true
fi
old_moved=0
new_started=0
rm -f "$archive"
if [[ -n "$downloads_archive" ]]; then rm -f "$downloads_archive"; fi

# Keep the three newest source releases and discard dangling build layers.
mapfile -t old_releases < <(
  find "$app/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' |
    sort -nr |
    tail -n +4 |
    cut -d' ' -f2-
)
if [[ "${#old_releases[@]}" -gt 0 ]]; then
  rm -rf -- "${old_releases[@]}"
fi
# Shared servers also build unrelated applications; only prune our labeled images.
docker image prune -f --filter 'label=org.opencontainers.image.title=Orbis Relay' >/dev/null

trap - ERR
echo "Relay release $release is healthy at $public_health_url"
