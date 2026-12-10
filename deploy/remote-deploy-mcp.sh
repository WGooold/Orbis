#!/usr/bin/env bash
set -euo pipefail

RELEASE="${1:?missing release sha}"
ARCHIVE="${2:?missing archive path}"
MCP_DOMAINS="${3:-mcp.orbising.com}"
AUTH_VERIFY_URL="${4:-https://orbising.com/v1/mcp/verify-host}"

APP_ROOT="/opt/orbis-mcp"
RELEASE_DIR="${APP_ROOT}/releases/${RELEASE}"
DATA_DIR="${APP_ROOT}/data"

log() { printf '[orbis-mcp-deploy] %s\n' "$*"; }

ensure_node22() {
  local current_major=0
  if command -v node >/dev/null 2>&1; then
    current_major="$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
  fi
  if (( current_major >= 22 )); then
    log "Node.js $(node -v) already installed."
    return
  fi
  log "Installing Node.js 22.x..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
}

stop_legacy_codepier() {
  if systemctl list-unit-files codepier-hub.service >/dev/null 2>&1; then
    systemctl disable --now codepier-hub.service || true
  fi
  rm -f /etc/nginx/sites-enabled/codepier-mcp
}

deploy_release() {
  install -d -m 755 "${APP_ROOT}/releases" "${DATA_DIR}"
  rm -rf "${RELEASE_DIR}"
  mkdir -p "${RELEASE_DIR}"
  tar -xzf "${ARCHIVE}" -C "${RELEASE_DIR}"
  (cd "${RELEASE_DIR}" && npm ci --omit=dev --ignore-scripts --workspace=@orbis/protocol --workspace=@orbis/relay)
  ln -sfn "${RELEASE_DIR}" "${APP_ROOT}/current"
}

install_systemd_service() {
  local node_bin
  node_bin="$(command -v node)"
  local env_extra=""
  if [[ -f "${APP_ROOT}/shared/mcp-relay.env" ]]; then
    env_extra="EnvironmentFile=-${APP_ROOT}/shared/mcp-relay.env"
  fi
  cat > /etc/systemd/system/orbis-mcp-relay.service <<EOF
[Unit]
Description=Orbis Dedicated Gemini MCP L4 TLS SNI Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_ROOT}/current/packages/relay
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=8788
Environment=ORBIS_TRUST_PROXY=1
Environment=ORBIS_STATE_FILE=${DATA_DIR}/relay-state.json
Environment=ORBIS_MCP_DOMAINS=${MCP_DOMAINS}
Environment=ORBIS_MCP_SNI_HOST=127.0.0.1
Environment=ORBIS_MCP_SNI_PORT=8444
Environment=ORBIS_MCP_PUBLIC_PORT=443
Environment=ORBIS_MCP_AUTH_VERIFY_URL=${AUTH_VERIFY_URL}
Environment=ORBIS_RELEASE_COMMIT=${RELEASE}
${env_extra}
ExecStart=${node_bin} --enable-source-maps ${APP_ROOT}/current/packages/relay/dist/main.js
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable orbis-mcp-relay.service >/dev/null 2>&1 || true
  systemctl restart orbis-mcp-relay.service

  local ok=0
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 3 http://127.0.0.1:8788/healthz 2>/dev/null | grep -q "\"commit\":\"${RELEASE}\""; then
      ok=1; break
    fi
    sleep 1
  done
  if (( ok != 1 )) || ! ss -ltn | grep -q ':8444 '; then
    journalctl -u orbis-mcp-relay.service -n 50 --no-pager || true
    exit 1
  fi
}

configure_nginx_sni() {
  if [[ ! -f /usr/lib/nginx/modules/ngx_stream_module.so ]]; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq libnginx-mod-stream
  fi

  local backup_dir="${APP_ROOT}/nginx-backup-${RELEASE}-$$"
  mkdir -p "${backup_dir}"
  cp -a /etc/nginx/nginx.conf "${backup_dir}/nginx.conf"
  cp -a /etc/nginx/sites-available "${backup_dir}/sites-available"
  cp -a /etc/nginx/sites-enabled "${backup_dir}/sites-enabled"
  [[ -d /etc/nginx/stream.d ]] && cp -a /etc/nginx/stream.d "${backup_dir}/stream.d"

  rollback_nginx() {
    cp -a "${backup_dir}/nginx.conf" /etc/nginx/nginx.conf
    rm -rf /etc/nginx/sites-available /etc/nginx/sites-enabled /etc/nginx/stream.d
    cp -a "${backup_dir}/sites-available" /etc/nginx/sites-available
    cp -a "${backup_dir}/sites-enabled" /etc/nginx/sites-enabled
    [[ -d "${backup_dir}/stream.d" ]] && cp -a "${backup_dir}/stream.d" /etc/nginx/stream.d
    nginx -t || true
    systemctl reload nginx || systemctl restart nginx || true
  }

  for site in /etc/nginx/sites-available/orbis-downloads /etc/nginx/sites-available/orbis; do
    if [[ -f "${site}" ]]; then
      sed -i -E \
        -e 's/^([[:space:]]*listen[[:space:]]+)443([[:space:]]+ssl.*);/\1127.0.0.1:8443\2;/' \
        -e 's/^([[:space:]]*listen[[:space:]]+)\[::\]:443([[:space:]]+ssl.*);/\1[::1]:8443\2;/' \
        "${site}"
    fi
  done

  rm -f /etc/nginx/sites-enabled/codepier-mcp

  cat > /etc/nginx/sites-available/orbis-mcp-tunnel <<'EOF'
map $http_upgrade $orbis_mcp_connection {
    default upgrade;
    '' close;
}

server {
    listen 80;
    listen [::]:80;
    server_name mcp.orbising.com;
    server_tokens off;
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/codepier-acme;
        default_type text/plain;
        try_files $uri =404;
    }
    location / { return 301 https://mcp.orbising.com$request_uri; }
}

server {
    listen 127.0.0.1:8443 ssl;
    listen [::1]:8443 ssl;
    server_name mcp.orbising.com;
    server_tokens off;
    ssl_certificate /etc/letsencrypt/live/mcp.orbising.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mcp.orbising.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000" always;
    access_log off;

    location ^~ /.well-known/acme-challenge/ {
        root /var/www/codepier-acme;
        default_type text/plain;
        try_files $uri =404;
    }
    location = /healthz {
        proxy_pass http://127.0.0.1:8788/healthz;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
    location = /v1/mcp-tunnel {
        proxy_pass http://127.0.0.1:8788/v1/mcp-tunnel;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $orbis_mcp_connection;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
    location / { return 404; }
}
EOF
  ln -sfn /etc/nginx/sites-available/orbis-mcp-tunnel /etc/nginx/sites-enabled/orbis-mcp-tunnel

  mkdir -p /etc/nginx/stream.d
  local map_rules=""
  IFS=',' read -r -a domain_list <<< "${MCP_DOMAINS}"
  for raw_domain in "${domain_list[@]}"; do
    local d
    d="$(printf '%s' "${raw_domain}" | tr '[:upper:]' '[:lower:]' | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s/^\*\.//; s/\.$//')"
    [[ -n "${d}" ]] || continue
    local escaped_d="${d//./\\.}"
    map_rules+="    ${d} 127.0.0.1:8443;"$'\n'
    map_rules+="    ~^[^.]+\\.${escaped_d}\$ 127.0.0.1:8444;"$'\n'
  done

  cat > /etc/nginx/stream.d/orbis-mcp-sni.conf <<EOF
limit_conn_zone \$binary_remote_addr zone=orbis_mcp_sni_conn:10m;

map \$ssl_preread_server_name \$orbis_mcp_sni_backend {
    "" 127.0.0.1:8443;
    orbising.com 127.0.0.1:8443;
    www.orbising.com 127.0.0.1:8443;
    downloads.orbising.com 127.0.0.1:8443;
${map_rules}    default 127.0.0.1:8444;
}

server {
    listen 443;
    listen [::]:443;
    ssl_preread on;
    limit_conn orbis_mcp_sni_conn 64;
    proxy_pass \$orbis_mcp_sni_backend;
    proxy_connect_timeout 10s;
    proxy_timeout 3600s;
}
EOF

  if ! grep -q '/etc/nginx/stream.d/\*\.conf' /etc/nginx/nginx.conf; then
    if grep -Eq '^[[:space:]]*stream[[:space:]]*\{' /etc/nginx/nginx.conf; then
      sed -i -E '0,/^[[:space:]]*stream[[:space:]]*\{/s//&\n    include \/etc\/nginx\/stream.d\/*.conf;/' /etc/nginx/nginx.conf
    else
      printf '\nstream {\n    include /etc/nginx/stream.d/*.conf;\n}\n' >> /etc/nginx/nginx.conf
    fi
  fi

  if ! nginx -t; then rollback_nginx; exit 1; fi
  if ! systemctl restart nginx; then
    rollback_nginx; exit 1
  fi
  sleep 1

  curl -fsS --max-time 10 --resolve mcp.orbising.com:443:127.0.0.1 https://mcp.orbising.com/healthz | grep -q "\"commit\":\"${RELEASE}\"" || { rollback_nginx; exit 1; }
  local dl_code
  dl_code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' --resolve downloads.orbising.com:443:127.0.0.1 https://downloads.orbising.com/)"
  [[ "${dl_code}" == "404" || "${dl_code}" == "200" ]] || { rollback_nginx; exit 1; }
}

ensure_node22
stop_legacy_codepier
deploy_release
install_systemd_service
configure_nginx_sni
printf '%s\n' "${RELEASE}" > "${APP_ROOT}/deployed-commit"
rm -f "${ARCHIVE}"
ls -1dt "${APP_ROOT}/releases/"* 2>/dev/null | tail -n +6 | xargs -r rm -rf --
log "US MCP Relay deployment complete (${RELEASE})."
