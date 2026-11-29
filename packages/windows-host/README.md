# Orbis Host for Windows

Windows x64 desktop client, implemented in C++20, Qt 6.8 and QML. The interface follows Orbis's soft, light neumorphic surfaces. The Qt application manages a private stdin/stdout Host subprocess; the existing TypeScript Host continues to own agent integration, pairing, encryption and transport.

## Using the portable build

Extract the entire ZIP, then double-click `OrbisHost.exe`. Keep the DLLs, `qml`, `plugins` and `runtime` directories alongside it. Node, npm, the Pi extension and the required JavaScript/native dependencies are included; source code, Qt and a global Node installation are not required on the destination computer.

1. Activate this computer according to the selected Relay's policy. By default, verify an `@qq.com` mailbox; when the operator disables that requirement, activate directly without an email. Numeric and QQ alias addresses are accepted when verification is required; other domains, including `foxmail.com`, are excluded.
2. Review the integrations on the Agent page or in the Overview list: Claude Code, Codex CLI/Desktop, DeepSeek CLI/Desktop (DeepSeek Harness), Pi, Kimi Code Web/Desktop, OpenCode, Antigravity CLI, Hermes Agent and OpenClaw. Use **Install latest version** or **Update to latest version**; a running Host pauses for the installation and reconnects afterwards (the button reads **…并重新连接**); Orbis automatically updates a detected npm installation in place and otherwise maintains a verified managed installation. The Codex row reports CLI availability and Host backend connection. Orbis enables the Codex terminal shim by itself once the Host runs, so the page no longer asks about it. Windows resolves the machine PATH before the user PATH, so a `codex` that another tool installed machine-wide (a Node version manager directory, for example) can keep winning however the user PATH is ordered; when that happens Settings offers a **Repair terminal integration** action that asks once for elevation to put Orbis first in the machine PATH. Reopen terminals afterwards; `where.exe codex` shows which executable they resolve. Manage providers under each Agent: basic forms configure a compatible API, while advanced JSON preserves native options. Existing native configuration is imported on refresh.
3. Start Host and choose Add phone. Scan the short-lived QR code in Orbis Android or iOS.

HOST-IOS-DOWNLOAD-01 / HOST-MOBILE-DOWNLOAD-02: the Devices page exposes a single **下载移动端** button that expands a dropdown menu with Android and iOS entries, each opening the shared QR dialog for that platform. The runtime continues to supply separate QR images through `HostController`; an older runtime without the iOS field hides the iOS menu entry. Regression coverage lives in [MobileDownloadLayoutTest.cpp](src/tests/MobileDownloadLayoutTest.cpp). Publication and installation acceptance remain pending user verification.

The Overview leads through these steps: only the control for the current step (activate, connect, add phone, install or open an Agent) is accented. The link between the computer and the phones shows the connection state, and each Agent row shows whether phones can reach it and how many of its sessions are online.

Settings that the running Host was started with (computer name, Relay, prestart switches, DeepSeek Web link) apply without pausing first: **应用并重新连接** pauses, applies and reconnects. Terminal integration switches and login startup apply immediately. Restarting the DSH Server pauses and reconnects the same way.

The Overview Agent list covers Pi, Codex CLI/Desktop, Claude Code, DeepSeek CLI/Desktop (DeepSeek Harness), Kimi Code Web/Desktop, OpenCode, Antigravity CLI, Hermes Agent and OpenClaw. Pi and terminal Codex prompt you to choose a workspace directory before opening their interactive terminal interfaces there; Open Codex Desktop launches the separate Codex GUI directly, without a workspace picker or terminal window. Cancelling a workspace picker does not launch an agent, and the picker remembers the last selected directory. Pi loads the Orbis integration automatically. The Windows installer also registers the bundled Pi package and enables its local-only Host connection for standalone `pi` commands, without replacing other Pi settings. An explicit `enabled: false` in Pi's `remote-control.json` still disables standalone integration. Uninstall removes the package registration and installer-owned local switch; already-running Pi processes are unaffected. The portable ZIP does not register itself, so use Open Pi or register the package manually. DeepSeek opens its official Web workspace. These local shortcuts do not require Relay activation. If an agent is missing, use the Agent page to detect or install it. The Agent page's separate Codex login action remains available for account setup. Phones start DeepSeek on demand; the Settings prestart switch only starts it together with the Host.

Email activation requires server-side SMTP. Without SMTP and with verification required, the server returns `registration_unavailable`. Direct activation is available only while the Relay operator explicitly disables verification; it still issues a Host-bound credential. Self-hosted servers are selectable in Settings and publish their own activation policy.

DeepSeek Harness is opt-in under Settings. Enable it and restart the Host, then choose DeepSeek when creating a session on Android. The Agent page opens the same authenticated `dsh web` workspace that the phone observes; Orbis keeps the Web service alive independently of the Host transport. Configuration and supported capabilities are documented in [DeepSeek Harness integration](../../docs/deepseek-harness.md).

Provider switching follows CC Switch's native-file model: Codex saves the outgoing `auth.json`/`config.toml` snapshot and applies the selected snapshot; Pi adds or removes explicit nodes in `models.json.providers` while retaining `/login`, `auth.json`, and default-model settings; DSH writes the home-level `cordis.patch.yml`. Existing Web sessions keep their process and credentials; reopen the Web workspace after changing DSH provider settings. Orbis keeps its provider catalog in the local Host state directory. API keys and Codex auth snapshots stay on the computer; the mobile apps receive non-secret provider summaries and explicitly requested subscription quota results. Codex, Claude Code and DSH refuse switching while a task or approval is in progress. Reopen existing sessions and standalone terminals after switching; reopen Pi to load changed explicit providers, then choose a model with `/model`. The iOS and Android Settings pages can enable or switch providers already configured on the Host. Codex OAuth tokens may require signing in again after an older snapshot is restored; Orbis does not refresh them.

Closing the window leaves the application in the tray. Exit from the tray or the native Quit action first asks for confirmation. Confirming disconnects phones and closes managed backgrounds, including the owned DeepSeek Web service; running tasks may be interrupted. The Codex Desktop bridge follows Codex Desktop's lifecycle and stays running across Host exit and updates; Host reconnects to it when started again. Pausing only stops this Host's connections/backends and retains the standalone Web service. While a change pauses the Host, the status reads **完成后自动恢复** until it reconnects. Independently launched terminals and explicitly configured external Web services retain their own lifecycle. Host updates show the same interruption warning, verify the download, then finish background cleanup before opening the installer. Updating or uninstalling retains activation and pairing data. Lifecycle decisions, regression evidence and Windows acceptance requirements are in [ADR-0075](../../docs/adr/0075-host-confirmed-exit-and-update.md).

Agent downloads use CC Switch's npm `dist-tags` version check with a 15-second timeout and semantic version comparison. Pi/Codex track `latest`, without promoting stable users to alpha/beta channels. DSH recommends at least the published `0.1.7-rc.1` ACP version required by Orbis when its `latest` tag points to an older release; the page displays this compatibility requirement. For Pi, Codex and DeepSeek Harness, the Agent page exposes an install/update-to-latest flow; a missing CLI and an installation whose CLI cannot run are shown as separate states. Other integrations use their own setup and availability controls. Batch updates run Pi, Codex and DSH sequentially, continue after an individual failure, and report each failure.

After a verified DSH update, Orbis automatically restarts its running persistent Web backend with the new CLI, preserves the data directory and port, and refreshes the launch credentials. The confirmation dialog explains that browser connections and running tasks will be interrupted; reopen the Web workspace from Host afterward. Manually configured external Web services require a manual restart and a fresh launch URL. An installation does not start an unused service. Download failure or cancellation before commit does not trigger a restart; restart and provider-sync failures are reported separately from the successful installation, including in batch results.

Orbis pins npm to its Node interpreter and the selected installation prefix. Managed installations live under `%LOCALAPPDATA%\Orbis\agents`; npm verifies download integrity, then Orbis checks the package name, version, entry boundary and actual `--version` output before atomically saving the active-version record. Previous managed versions remain available to Host maintenance and recovery code. Codex's selected entry is also persisted for standalone and argument-bearing `codex` invocations, including when Host is offline. A CLI download that succeeds but cannot write the terminal selection is not rolled back; the next detect retries the terminal shim setup. Automatic CLI discovery follows terminal PATH order, then checks standard installer and package-manager locations, with Orbis-managed installs as a fallback. A verified manual choice overrides discovery; use the Overview Agent status dot to see the failure reason, specify a path, or restore automatic detection. The installer configures the Codex shim automatically; the portable build does the same as soon as its Host runs. Cancelling terminates only the installer process tree and cleans its unfinished directory. Updating an existing npm installation changes that installation in place; cancellation or failure may require repairing it. Project dependencies and custom/other package-manager installations are left untouched, while the latest flow automatically uses a verified managed installation for them.

Desktop settings and DPAPI-encrypted activation are stored in the current Windows user's local Orbis application-data directory. New Host installations use `~/.orbis/`; an existing `~/.pi-remote/` directory is reused when the new directory does not exist, preserving the Host identity, device pairings and loopback discovery. An already-running CLI Host is detected; stop it in its original window before starting the desktop Host. Credentials cannot be copied to another Windows account.

Claude Code integration is enabled by default. The Windows installer registers the bundled Orbis plugin through Claude Code's own plugin commands; macOS DMG and portable installations register it when the app first opens, before Relay activation. If Claude Code is absent, installation continues and Host retries on a later launch. Turning off **Let terminal Claude Code connect to Orbis** uninstalls the plugin; updates preserve that explicit opt-out. Already-running Claude Code sessions need `/reload-plugins` or a restart. Windows uninstall removes the plugin and its local marketplace; on macOS, turn off the setting before deleting Host.

The Overview Claude Code row opens it when its native CLI is detected. Choose a workspace to open the official TUI in a terminal window with the Orbis connection. An installed Orbis plugin is reused; otherwise the bundled plugin is loaded for that launch. Claude is detected independently of the npm Agents and uses its native installer. Its Agent card now opens Host-managed provider configuration and switching.

Claude Code sessions automatically rediscover and reconnect after Host restarts, retaining the same native session. Host also refreshes the installed plugin cache when registering the bundled plugin. When upgrading from plugin 0.1.0, run `/reload-plugins` once in already-open Claude Code sessions to load the reconnect fix; later Host restarts do not require a Claude restart.

## Development

Use the Windows toolchain. Node >=22.19, CMake and Ninja must be on PATH. Install the matching Qt/MinGW kit once:

```powershell
scripts/windows/windows-host-setup.ps1
npm ci --ignore-scripts --no-audit --no-fund
scripts/windows/windows-host-build.ps1 -Package
```

The build script uses only two C++ compiler workers and checks the native credential store. Packaging collects the installed runtime dependency closure, preserving exact versions and licenses, then tests the executable with development tooling removed from PATH. Products are written to the repository's `.artifacts/host/` directory, which holds only the latest build.

To build an installer using an independently installed Inno Setup 6 compiler, add `-InnoCompiler 'path\to\ISCC.exe'`. The installer is per-user and does not require administrator privileges. Distributed preview binaries are unsigned until a code-signing certificate is configured.

For development, run the built executable with `--runtime-root <repository>`. `--data-dir <directory> --host-state-dir <directory>` isolate desktop/Host data. `--smoke-test --screenshot <png>` renders the actual QML window, checks the bundled Host and exits; add `--smoke-agents` to capture the latest-version and batch update dialogs without accepting them. Smoke tests automatically isolate Host identity if no state directory was supplied; they do not send emails or start agent sessions. `ORBIS_AGENT_INSTALL_ROOT` isolates downloaded Agent versions when testing the install lifecycle.

## macOS builds

The native Host prefers Metal on macOS. It uses software rendering when no Metal command queue is available or when running headless. Set `QT_QUICK_BACKEND=software` before launching a new instance to use the software renderer for graphics troubleshooting. Windows keeps its software renderer for Remote Desktop compatibility.

The same Qt sources are packaged by `.github/workflows/macos-host-build.yml`, triggered manually with `workflow_dispatch`. Separate native runners produce `macos-arm64.dmg` for Apple Silicon and `macos-x64.dmg` for Intel, with SHA-256 files. The deployment target is macOS 12 or later. The workflow runs the complete existing test suite on Windows, portable tests and native CTest on each Mac, and a bundled application smoke test with development Node removed from PATH.

The `.app` includes Qt, Node, npm and the runtime dependency closure in `Contents/Resources/runtime`. Activation credentials use the native macOS Keychain; the local activation file contains only an opaque reference. Login startup uses a per-user LaunchAgent. Pi and Codex terminal shortcuts open Terminal, which may request macOS automation permission. The Windows Codex PATH shim and Codex Desktop wrapper integration are not available on macOS in this preview.

Starting or resuming Pi from a phone also opens its interactive interface in Terminal. A TUI activation succeeds after its terminal opens; launch failure reports an activation error. Explicit headless mode remains available to integrations that request it.

The workflow defaults to Developer ID signing and Apple notarization. Set the repository variable `MACOS_TEAM_ID` and the repository secrets `MACOS_DEVELOPER_ID_P12_BASE64`, `MACOS_DEVELOPER_ID_P12_PASSWORD`, `MACOS_NOTARY_APPLE_ID`, and `MACOS_NOTARY_APP_PASSWORD`. The P12 must include the Developer ID Application certificate and its private key; the notarization password is an Apple app-specific password. Each runner imports them into a temporary Keychain and deletes that Keychain after packaging. Missing credentials fail the signed build. Select `ad-hoc` explicitly to make a preview without Developer ID signing or notarization.

`scripts/macos-sign.py` signs Qt frameworks, plug-ins, bundled Node and native modules from the inside out, with Hardened Runtime and secure timestamps. Node alone allows externally installed native modules; the Host retains Qt JIT and Terminal automation permissions. The final DMG is signed, accepted by Apple's notary service, stapled and assessed by Gatekeeper before its checksum is generated. Signing and notarization reports accompany the artifacts, including Apple's rejection log when available. A timed-out notarization can be resumed with `notarize-dmg --submission-id` using the original report and unchanged DMG. Local signing can use a Developer ID identity and a `notarytool` Keychain profile through the same script; see `--help` and each subcommand's `--help`.

Clean-machine installation and Terminal permission prompts remain user acceptance steps. In-app updates ask for confirmation, verify the DMG, close managed backgrounds and quit Host before handing off to the disk image. Drag the replacement app into Applications to install. For a manually downloaded DMG, first use Host's confirmed Exit action. A build uploads CI artifacts only: it does not create a Release, upload website downloads or deploy the Relay. Publishing the two DMGs and their checksum files to the website remains a separate authorized operation.

## Registration service

The Relay provides these endpoints under its existing URL prefix:

| Endpoint | Behavior |
| --- | --- |
| `GET /v1/registration/status` | Whether registration is available, whether QQ verification is required, and whether SMTP is configured |
| `POST /v1/registration/code` | Accepts `email`, `hostId`; emails a six-digit code and returns an opaque `challengeId` |
| `POST /v1/registration/activate` | With verification required: accepts those fields plus `challengeId`, `code`; with verification optional: accepts only `hostId`. Returns one Host-bound credential. |

Codes expire after 10 minutes, can be used once, allow five verification attempts, and have resend/address/source limits. Only credential hashes are persisted by Relay. Verified Host credentials can create pairing codes for their own devices and cannot access administrator routes or another Host's routing identity. Re-verification rotates that Host's credential.

If Relay rejects an activation credential, Host reopens registration and retains the computer identity and phone pairings. A previously verified computer can recover through its original QQ mailbox. If a reinstall lost a direct-activation credential, the Relay administrator can use **重置激活** on that Host and the user can activate again under the current registration policy. The console keeps the registration visible while recovery is pending. An administrator-disabled Host must be enabled before an activation reset. These recovery changes require the updated Host and Relay; see ADR-0014 for verification and release status.

The Relay console's Service page defaults to requiring QQ verification. Turning it off allows new Hosts to activate without mail, while preserving one-Host credential scope and source rate limits. Turning it back on affects only new activations; existing Host credentials remain valid. Windows 0.1.1 reads the current policy before showing the activation controls.

Configure SMTP through the Relay server environment:

```dotenv
ORBIS_SMTP_HOST=smtp.example.com
ORBIS_SMTP_PORT=465
ORBIS_SMTP_FROM=Orbis <noreply@example.com>
ORBIS_SMTP_USER=noreply@example.com
ORBIS_SMTP_PASSWORD=<SMTP authorization secret>
ORBIS_REGISTRATION_STATE_FILE=/data/registrations.json
# Only behind a trusted proxy that overwrites X-Real-IP:
ORBIS_TRUST_PROXY=1
```

Port 465 uses TLS; other ports require STARTTLS. Any suitable SMTP provider may send to QQ mailboxes. Keep registration state durable across deployments. Existing authenticated Hosts continue to work if SMTP is temporarily disabled. Official Relay deployment remains exclusively `.github/workflows/relay-deploy.yml`; adding SMTP configuration does not require embedding or distributing an administrator token.

## Validation

`npm run lint`, `npm run typecheck`, `npx vitest run --maxWorkers=2`, native CTest, and the packaged executable smoke test. Mail tests use an in-memory sender. Real SMTP delivery and a clean-machine Windows install remain separate acceptance steps when the provider and distribution environment are available.

Claude Code provider switching and official Claude/Codex 5-hour / weekly quota queries are available in Host and both mobile apps. See [ADR-0019](../../docs/adr/0019-host-provider-management.md) for provider-management and credential boundaries.
