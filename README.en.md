<p align="center">
  <a href="https://orbising.com/"><img src="packages/relay/src/web/stage/assets/orbis-icon.png" width="80" height="80" alt="Orbis"></a>
</p>

<h1 align="center">Orbis</h1>

<p align="center">
  <strong>Control desktop apps and chat with coding agents from your phone.</strong>
</p>

<p align="center">
  <a href="README.md">简体中文</a> ·
  <a href="https://orbising.com/?lang=en#stage">Try Native Mode</a> ·
  <a href="#download">Download</a> ·
  <a href="#get-started">Quick start</a> ·
  <a href="https://github.com/WGooold/Orbis/releases">Releases</a>
</p>

<a name="on-your-phone"></a>

## Native Mode: one window fills your screen

To edit one cell in a spreadsheet, you shouldn’t have to zoom in on an entire desktop. **Native Mode (Stage)** fits the active window to your phone screen instead. Your spreadsheet, video editor or IDE still runs on your Windows PC or Mac, with your files, plugins and accounts right where you left them.

Swipe up from the bottom to switch windows. Hold the keyboard button and slide your thumb around the dial to right-click, use the middle mouse button or paste from your phone. Switch back to **Desktop** when you need to see several windows at once.

**Pick a demo to try in your browser.** No install, sign-in or connection to your computer required.

| Interactive demo | Try it |
| --- | --- |
| <img src="packages/relay/src/web/stage/assets/app-figma.svg" width="22" alt=""> [Figma](https://orbising.com/?lang=en&step=1#stage) | Pinch to zoom, then select a layer to check its dimensions. |
| <img src="packages/relay/src/web/stage/assets/app-blender.svg" width="22" alt=""> [Blender](https://orbising.com/?lang=en&step=2#stage) | Slide to the middle mouse button to orbit a model with one thumb. |
| <img src="packages/relay/src/web/stage/assets/app-premiere.svg" width="22" alt=""> [Premiere Pro](https://orbising.com/?lang=en&step=3#stage) | Drag a close-up under the playhead and play back the cut. |
| <img src="packages/relay/src/web/stage/assets/app-excel.svg" width="22" alt=""> [Excel](https://orbising.com/?lang=en&step=4#stage) | Paste a quote from your phone and watch the margin chart update. |

You can also [dictate a code change](https://orbising.com/?lang=en&step=5#stage) or [add a phone photo to a desktop document and save the PDF back to your phone](https://orbising.com/?lang=en&step=6#stage).

## Control coding agents through chat

Say you left Codex working on a photo gallery. Open the same conversation on your phone, review the diff file by file, preview the result and reply:

> Keep the original colors on the cover. Only change the thumbnails, then run the gallery tests.

Follow the output, answer approval requests, send a correction or stop the task without opening a remote desktop. Want to check the page in your usual browser? Use Native Mode to bring that browser window to your phone.

[Try a code review](https://orbising.com/#agents) · [See Orbis Bot split work across agents and ask for a decision](https://orbising.com/#bot) (both demos in Chinese)

### Supported agents

Integrations include Codex (CLI / Desktop), Claude Code, DeepSeek (CLI / Desktop), Pi, Kimi Code (Web / Desktop), OpenCode, Antigravity CLI, Hermes Agent and OpenClaw. Available actions vary by agent and platform.

### Screens

<p align="center">
  <img src="docs/assets/promo/04-approval.jpg" width="31%" alt="Respond to an agent's approval request on your phone">
  <img src="docs/assets/promo/05-review-changes.jpg" width="31%" alt="Review code changes file by file">
  <img src="docs/assets/promo/06-rich-file-preview.jpg" width="31%" alt="Preview images, video and HTML in chat">
</p>

## Download

Install **Orbis Host** on your computer and **Orbis App** on your phone. Orbis is in preview. On [GitHub Releases](https://github.com/WGooold/Orbis/releases/latest), expand **Assets** and look for the filename ending shown below. The [website](https://orbising.com/#download) also suggests a download for your device. Its download and activation instructions are in Chinese.

| Device | What to install |
| --- | --- |
| Windows 10 / 11 (x64) | Run the `windows-x64-setup.exe` installer. For the portable version, extract the entire `windows-x64.zip` archive and run `OrbisHost.exe`. |
| macOS | Choose `macos-arm64.dmg` for Apple silicon or `macos-x64.dmg` for Intel. Open the disk image and drag Orbis Host into Applications. |
| Android | [Download the ARM64 APK](https://downloads.orbising.com/downloads/orbis.apk) or use the [universal APK](https://downloads.orbising.com/downloads/orbis-universal.apk) for other architectures. |
| iOS / iPadOS | Install TestFlight, then open the [Orbis Agent Remote beta invitation](https://testflight.apple.com/join/9zGP1NZX) on your device. |

## Get started

1. **Activate your computer.** Open Orbis Host. On **概览** (Overview), choose **直接激活** (Activate directly) if available, or follow your relay's verification prompt. If needed, click **开始连接** (Connect). Wait for **已连接** (Connected).
2. **Pair your phone.** Click **添加手机** (Add phone) in Host. In the mobile app, tap **Scan to pair** and scan the QR code. Generate a new code if it expires.

Keep the computer awake and online with Host running. Once paired, you can use either feature independently.

### Use Native Mode

1. In Host, go to **设置** (Settings) → **远程桌面与桌面操控** (Remote desktop and control). Enable **允许配对手机打开远程桌面** for viewing and **允许手机远程键鼠与剪贴板操控** for input and clipboard access.
2. On your phone, open **Remote desktop**. In its settings, select **View → Native**, then choose a window. No agent is required.

**Connected but can't see or control a window?** On macOS, grant Orbis Host Screen Recording and Accessibility permissions in System Settings. On Windows, if the virtual display driver isn't ready, run Orbis Host once as Administrator and follow the installation prompts.

### Start an agent chat

Enable your agent on the Host's **Agent** page, install it if needed and complete sign-in or model setup. On your phone, resume a conversation or pick an agent and a project folder to start one. Chat works without remote desktop access.

<details>
<summary>Linux servers: agent chat via the CLI (no Native Mode)</summary>

For Ubuntu 22.04+, extract `linux-x64-cli.tar.gz` or `linux-arm64-cli.tar.gz` from the [latest release](https://github.com/WGooold/Orbis/releases/latest). No separate Node.js install is needed.

Use an existing Relay. Set `ORBIS_RELAY_URL` and `ORBIS_RUNTIME_CREDENTIAL`, and supply `ORBIS_ADMIN_TOKEN` only for pairing. Run `./orbis pair` and scan the code, then keep `./orbis host` running in the foreground. Install and configure agents separately and enable them in the mobile app's Host settings. Starting Claude Code remotely on a headless server also requires `tmux`.

</details>

## Connection and privacy

Orbis prefers a direct connection and can fall back to a relay. Chats and file transfers are end-to-end encrypted between your phone and computer, so the relay can't read their contents. You can revoke a paired device's access in Host.

Per-device traffic, connection duration and bandwidth reporting is on by default. Turning off **Settings → Privacy → Device usage sharing** in the app deletes that device's detailed history. Aggregate service metrics remain. See [Relay telemetry](packages/relay/TELEMETRY.md).

## Join the Orbis community

Ask a question or report a bug in [GitHub Issues](https://github.com/WGooold/Orbis/issues). Include the OS and Orbis version on both devices and steps to reproduce the problem. There's also a [WeChat group](https://downloads.orbising.com/downloads/wechat-group.png) in Chinese. If the seven-day QR code has expired, request a new one in Issues.

## Open source and license

Original Orbis code is [MIT licensed](LICENSE). Host provider presets and native configuration management are adapted from [CC Switch](https://github.com/farion1231/cc-switch) (MIT). See [third-party notices](THIRD-PARTY-NOTICES.md) for other components and icons. To contribute, read the [contributing guide](CONTRIBUTING.md) and open a [pull request](https://github.com/WGooold/Orbis/pulls).
