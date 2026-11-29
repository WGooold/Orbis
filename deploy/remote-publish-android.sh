#!/usr/bin/env bash
# Invoked only by relay-deploy.yml after verifying a pinned GitHub release.
set -euo pipefail

expected="${1:?Primary APK SHA-256 is required}"
app_version="${2:?Android version is required}"
app_version_code="${3:?Android version code is required}"
expected_universal="${4:?Universal APK SHA-256 is required}"
[[ "$expected" =~ ^[a-f0-9]{64}$ && "$expected_universal" =~ ^[a-f0-9]{64}$ ]] || { echo 'Invalid APK SHA-256' >&2; exit 2; }
[[ "$app_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid Android version' >&2; exit 2; }
[[ "$app_version_code" =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid Android version code' >&2; exit 2; }
incoming="/tmp/orbis-android-$expected"
downloads=/var/www/orbis-downloads
backup_root=/var/www/.orbis-android-backups
site=https://orbising.com
files=(orbis.apk orbis.apk.sha256 orbis-universal.apk orbis-universal.apk.sha256 orbis.apk.version.json)
pointer=.orbis-android-current
current="$downloads/$pointer"

exec 9>/var/lock/orbis-android-publish.lock
flock -x 9

verify_apk() {
  local dir="$1" name="$2" hash="$3" actual
  actual="$(sha256sum -- "$dir/$name" | cut -d' ' -f1)"
  if [[ "$actual" != "$hash" ]]; then
    echo "APK SHA-256 mismatch: $dir/$name" >&2
    return 1
  fi
  if ! printf '%s  %s\n' "$hash" "$name" | cmp -s - "$dir/$name.sha256"; then
    echo "Invalid APK checksum file: $dir/$name.sha256" >&2
    return 1
  fi
}

scratch= stage= legacy= previous= committed=0
finish() {
  local status=$?
  trap - EXIT
  trap '' HUP INT TERM
  set +e
  if (( ! committed )) && [[ -n "$stage" && "$(readlink "$current" 2>/dev/null)" == "${stage##*/}" ]]; then
    if ! mv -Tf -- "$scratch/rollback" "$current"; then
      echo "Android rollback failed; retained both releases and backup at $backup." >&2
      exit 1
    fi
    echo 'Android publication failed; restored previous downloads and metadata.' >&2
  fi
  if (( committed )); then
    rm -rf -- "$downloads/$previous" || echo 'Could not remove the retired Android release directory.' >&2
    for name in "${files[@]}"; do rm -f -- "$incoming/$name"; done
    rmdir -- "$incoming"
  else
    if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
    if [[ -n "$legacy" && "$(readlink "$current" 2>/dev/null)" != "${legacy##*/}" ]]; then rm -rf -- "$legacy"; fi
  fi
  if [[ -n "$scratch" ]]; then rm -rf -- "$scratch"; fi
  exit "$status"
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

install -d -m 755 "$downloads"
scratch="$(mktemp -d "$downloads/.orbis-android-txn.XXXXXXXX")"
stage="$(mktemp -d "$downloads/.orbis-android-set.XXXXXXXX")"
for name in "${files[@]}"; do install -m 644 -- "$incoming/$name" "$stage/$name"; done
verify_apk "$stage" orbis.apk "$expected"
verify_apk "$stage" orbis-universal.apk "$expected_universal"
python3 - "$stage/orbis.apk.version.json" "$app_version" "$app_version_code" "$expected" "$expected_universal" <<'PY'
import json, sys
with open(sys.argv[1], encoding='utf-8') as source:
    metadata = json.load(source)
assert metadata == {'version': sys.argv[2], 'versionCode': int(sys.argv[3]), 'sha256': sys.argv[4], 'universalSha256': sys.argv[5]}, 'Unexpected Android release metadata'
assert type(metadata['versionCode']) is int, 'Android versionCode must be an integer'
PY

atomic_link() {
  ln -s -- "$1" "$scratch/link"
  mv -Tf -- "$scratch/link" "$2"
}

# Keep the nginx/Docker mount root in place. All public filenames resolve through
# one relative symlink; changing it switches both APKs, checksums and metadata.
if [[ -L "$current" ]]; then
  previous="$(readlink "$current")"
  [[ "$previous" =~ ^\.orbis-android-set\.[a-zA-Z0-9]+$ && -d "$downloads/$previous" && ! -L "$downloads/$previous" ]] || { echo 'Invalid current Android release directory' >&2; exit 1; }
else
  [[ ! -e "$current" ]] || { echo 'Unexpected Android release pointer' >&2; exit 1; }
  # Bootstrap with the existing bytes, before replacing legacy files with links.
  legacy="$(mktemp -d "$downloads/.orbis-android-set.XXXXXXXX")"
  for name in "${files[@]}"; do
    if [[ -e "$downloads/$name" ]]; then cp -pL -- "$downloads/$name" "$legacy/$name"; fi
  done
  chmod 711 "$legacy"
  previous="${legacy##*/}"
  atomic_link "$previous" "$current"
fi

install -d -m 700 "$backup_root"
backup="$(mktemp -d "$backup_root/$(date -u +%Y%m%dT%H%M%S)-$expected.XXXXXXXX")"
for name in "${files[@]}"; do
  old="$downloads/$previous/$name"
  if [[ -f "$old" ]]; then cp -p -- "$old" "$backup/$name"; fi
  if [[ -L "$downloads/$name" && "$(readlink "$downloads/$name")" == "$pointer/$name" ]]; then continue; fi
  if [[ -e "$downloads/$name" || -e "$old" ]] && ! cmp -s -- "$downloads/$name" "$old"; then
    echo "Legacy Android file differs from the current release: $name" >&2
    exit 1
  fi
  atomic_link "$pointer/$name" "$downloads/$name"
done

ln -s -- "$previous" "$scratch/rollback"
chmod 711 "$stage"
atomic_link "${stage##*/}" "$current"

curl -fsSL --connect-timeout 15 --max-time 30 -H 'Cache-Control: no-cache' "$site/v1/site" -o "$scratch/site.json"
python3 - "$scratch/site.json" "$site" "$app_version" "$app_version_code" "$expected" "$expected_universal" > "$scratch/urls" <<'PY'
import json, sys
with open(sys.argv[1], encoding='utf-8') as source:
    site = json.load(source)
expected = {
    'androidVersion': sys.argv[3],
    'androidVersionCode': int(sys.argv[4]),
    'androidSha256': sys.argv[5],
    'androidUniversalSha256': sys.argv[6],
}
for key, value in expected.items():
    assert site.get(key) == value, f'Public Android site metadata mismatch: {key}'
# The public site can rewrite Relay's download URLs to the CDN host.
for key, name in (('android', 'orbis.apk'), ('androidUniversal', 'orbis-universal.apk')):
    url = site.get(key)
    assert url in (f'{sys.argv[2]}/downloads/{name}', f'https://downloads.orbising.com/downloads/{name}'), f'Unexpected public Android URL: {key}'
    print(url)
PY
{
  IFS= read -r primary_url
  IFS= read -r universal_url
} < "$scratch/urls"

read_public_apk() {
  local name="$1" hash="$2" advertised="$3" url="$site/downloads/$1"
  # Read the complete APK on the canonical public host. The production host's
  # route out to the CDN can be much slower than the public origin route.
  curl -fsSL --connect-timeout 15 --max-time 180 -H 'Cache-Control: no-cache' \
    "$url?sha256=$hash" -o "$scratch/$name"
  curl -fsSL --connect-timeout 15 --max-time 30 -H 'Cache-Control: no-cache' \
    "$url.sha256?sha256=$hash" -o "$scratch/$name.sha256"
  verify_apk "$scratch" "$name" "$hash"
  echo "Verified public Android file: $hash  $name ($url)"
  if [[ "$advertised" != "$url" ]]; then
    curl -fsSL --connect-timeout 15 --max-time 30 -H 'Cache-Control: no-cache' \
      "$advertised.sha256?sha256=$hash" -o "$scratch/cdn-$name.sha256"
    if ! cmp -s "$scratch/$name.sha256" "$scratch/cdn-$name.sha256"; then
      echo "Advertised Android checksum differs from the canonical host: $advertised.sha256" >&2
      return 1
    fi
    echo "Verified advertised Android checksum: $advertised.sha256"
  fi
}
read_public_apk orbis.apk "$expected" "$primary_url"
read_public_apk orbis-universal.apk "$expected_universal" "$universal_url"

committed=1
echo "Verified Android $app_version (code $app_version_code) publication; retained previous files in $backup."
