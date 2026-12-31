# Relay telemetry

Relay telemetry is implemented in this package and is visible in the Relay administrator console. Device-level reporting is enabled by default for paired devices and can be disabled anytime from **Orbis App → Settings → Privacy → Device usage sharing**.

## Collected data

- **Service aggregates:** successful homepage requests; successful Relay-served download category and byte totals; registration starts; pairing-code generation; new Host registration cohorts; Native Mode (Stage) session counts, active duration, and unique active-device counts; P2P hole-punching success counts (session KCP and remote-desktop UDP) and unique active-device counts; anonymous Gemini MCP tunnel usage (unique active/new Host hashes, tunnel sessions and connected duration, L4 TLS stream count, forwarded upload/download bytes, and concurrent tunnel/stream peaks, including periodic aggregate reports from split-node MCP Relays via `POST /v1/mcp/telemetry`); and once-per-minute CPU, RSS/heap memory, active Host/device counts, and event-loop delay measurements.
- **Enabled device details:** Relay device ID, message byte counts by direction, message-active seconds, connection session count/duration, derived per-second bandwidth summaries, Native Mode (Stage) session count/duration, and P2P hole-punching success counts (session KCP and remote-desktop UDP, reported by the paired Host via `POST /v1/runtime/telemetry`). Device identifiers are used to associate these detailed rows with the paired-device record in the administrator console.

The telemetry worker does not receive message payloads, window titles, staged app names, P2P candidate IP/port tuples, TLS/MCP payloads, SNI hostnames, custom domain names, credentials, IP addresses, cookies, email addresses, user-agent values, full URLs, URL query parameters, or complete download filenames. Download categories are derived from the filename extension/platform marker before recording; the filename itself is not stored. Host registration cohort identity, Gemini MCP active-Host identity, and aggregate Native Mode / P2P unique-device counts are stored as one-way SHA-256 hashes.

Service aggregates are not controlled by the per-device switch. The setting controls only device-level traffic/session/bandwidth records. Turning it off immediately stops further device-level collection, removes that device's identifiable telemetry and bandwidth history, and retains only period-level aggregate totals. The Relay administrator can still see operational device/connection state in the ordinary device-management view.

## Retention and storage

- Detailed per-device bandwidth rows: 30 UTC days.
- Usage aggregates: hourly 90 days, daily 400 days, weekly/fortnightly 3 years, monthly 5 years.
- Relay telemetry SQLite: `${STATE_FILE}.telemetry.sqlite`; bandwidth detail: `${STATE_FILE}.bandwidth.json` (or `ORBIS_BANDWIDTH_STATE_FILE`).
- SQLite uses WAL, secure delete, and restrictive file permissions where supported. Disabling consent persists the opt-out, removes per-device rows, and checkpoints the WAL. Period aggregates are not attributed to a device after detail removal.

A self-hosted Relay operator controls its own service aggregate database and deployment. The app switch is a per-device control, not a global Relay telemetry kill switch.
