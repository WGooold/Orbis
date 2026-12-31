<p align="center">
  <img src="branding/orbis/master/orbis-app-1024.png" width="96" height="96" alt="Orbis 应用图标">
</p>

<h1 align="center">Orbis</h1>

<p align="center"><strong>Nothing But the Remote.</strong><br>其实，你只缺一个远控。</p>

<p align="center"><strong>简体中文</strong> · <a href="README.en.md">English</a></p>

<p align="center">
  <a href="https://orbising.com/">官网</a> ·
  <a href="https://orbising.com/#experience">交互演示</a> ·
  <a href="https://orbising.com/#download">下载安装</a> ·
  <a href="https://github.com/WGooold/Orbis/releases">版本更新</a> ·
  <a href="https://github.com/WGooold/Orbis/issues">问题反馈</a>
</p>

电脑上的 Agent，在手机上继续。

电脑运行 **Orbis Host**，手机安装 **Orbis App**，扫码即可连接。

## 在手机上

| 功能 | |
| --- | --- |
| 实时对话 | 发任务，看进度，随时补充或停止。 |
| 文件审阅 | 逐项查看本轮改动。 |
| 文件下载 | 电脑上的文件，存到手机。 |
| 会话管理 | 按电脑和项目找到会话，接着聊。 |
| 新建会话 | 选好 Agent 和目录，开始新任务。 |
| 订阅配额 | 用量和重置时间。 |
| 扫码配对 | 扫一下连上电脑，可添加多台。 |

[在官网试试交互演示](https://orbising.com/#experience)

## 界面一览

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/assets/promo/01-agents-everywhere.jpg" width="290" alt="手机在手，Agent 随行"></td>
    <td align="center" width="33%"><img src="docs/assets/promo/02-nine-agents.jpg" width="290" alt="九位搭档，一处掌控"></td>
    <td align="center" width="33%"><img src="docs/assets/promo/03-agent-dial.jpg" width="290" alt="轻轻一转，启停与切换"></td>
  </tr>
  <tr>
    <td align="center" width="33%"><img src="docs/assets/promo/04-approval.jpg" width="290" alt="该你决定，才继续执行"></td>
    <td align="center" width="33%"><img src="docs/assets/promo/05-review-changes.jpg" width="290" alt="每一处改动，看得清楚"></td>
    <td align="center" width="33%"><img src="docs/assets/promo/06-rich-file-preview.jpg" width="290" alt="图片视频 HTML，对话里直接看"></td>
  </tr>
  <tr>
    <td align="center" width="33%"><img src="docs/assets/promo/07-live-activity.jpg" width="290" alt="灵动岛上，进展抬眼即见"></td>
    <td align="center" width="33%"><img src="docs/assets/promo/08-share-to-orbis.jpg" width="290" alt="随时分享，直达你的 Agent"></td>
    <td align="center" width="33%"><img src="docs/assets/promo/09-e2e-privacy.jpg" width="290" alt="端到端加密，隐私完全安心"></td>
  </tr>
</table>

## 支持的 Agent

**Codex（CLI / Desktop）· Claude Code · DeepSeek（CLI / Desktop）· Pi · Kimi Code（Web / 桌面版）· OpenCode · Antigravity CLI · Hermes Agent · OpenClaw**

使用前，请在电脑端准备好对应的 Agent，并完成所需的登录或模型配置。各 Agent 的可用操作以应用内显示为准。

更多 Agent 的接入进展可以在[官网](https://orbising.com/)查看。

## 下载

| 设备 | 平台 | 安装方式 |
| --- | --- | --- |
| 电脑 | Windows 10 / 11（x64） | [下载 Orbis Host](https://orbising.com/#download)，选择安装版 EXE 或免安装 ZIP。 |
| 电脑 | macOS（Apple Silicon / Intel） | [下载 Orbis Host](https://orbising.com/#download)，按芯片类型选择 DMG。 |
| 服务器 | Linux CLI（Ubuntu 22.04+，x64 / ARM64） | [查看 CLI 预览包](https://orbising.com/#download)；解压后使用 `./orbis`，无需桌面或另装 Node.js。 |
| 电脑 | Linux GUI | 尚未提供桌面安装包。 |
| 手机 | Android | [下载 Orbis App APK](https://downloads.orbising.com/downloads/orbis.apk)。 |
| 手机 | iOS | [加入 iOS TestFlight 测试](https://testflight.apple.com/join/9zGP1NZX)，通过 TestFlight 安装 Orbis App。 |

Orbis 目前为预览版。最新安装包和发布状态以官网为准，历史版本见 [GitHub Releases](https://github.com/WGooold/Orbis/releases)。

## 开始使用

1. **在电脑上安装 Orbis Host。** Windows 可使用安装版，或完整解压 ZIP 后运行 `OrbisHost.exe`；macOS 打开 DMG，将 Orbis Host 拖入「应用程序」。
2. **准备你的 Agent。** 打开 Host，按提示完成激活，在 Agent 页面确认要使用的 Agent 已就绪，并完成登录或模型配置。使用 DeepSeek 时，在设置中启用 DeepSeek Harness。
3. **在手机上安装 Orbis App。** 启动电脑端 Host，点击「添加手机」，再用手机 App 扫描配对二维码。
4. **继续工作。** 在手机上打开已有会话，或选择 Agent 和项目目录新建会话。

Linux CLI 适用于已配置 Relay 的服务器：为 Host 提供 `ORBIS_RELAY_URL` 和 `ORBIS_RUNTIME_CREDENTIAL`，配对时另提供 `ORBIS_ADMIN_TOKEN`。先运行 `./orbis pair` 扫码，再运行 `./orbis host` 保持前台运行。Agent 须单独安装、配置，并在手机的 Host 设置中启用；无桌面环境下从手机启动 Claude Code 需本机已安装 `tmux`，桌面专属接入暂不适用于 Linux CLI。

远程使用时，请保持主机开机、联网，并让 Orbis Host 持续运行。手机与电脑在同一局域网时优先直连；外出时可通过中继连接。

## 连接与隐私

Agent 在你自己的电脑上运行。手机与电脑之间的会话和文件传输采用端到端加密，中继服务无法读取这些内容。你可以在电脑端管理已配对设备，并撤销不再使用的设备。

Relay 会统计主页访问、下载类别与字节数、注册/配对码事件，以及 CPU、内存、连接数和事件循环等服务运行指标；不记录 IP、Cookie、邮箱、用户代理、消息内容或 URL 查询参数。设备级消息流量、连接时长和带宽明细默认开启，可在 App「设置 → 隐私 → 设备使用统计」中随时关闭；关闭后会删除该设备的详细历史，汇总服务指标仍会保留。详见 [`packages/relay/TELEMETRY.md`](packages/relay/TELEMETRY.md)。

## 加入 Orbis 交流群

欢迎交流使用体验、提出想法，或一起讨论遇到的问题。使用微信扫描下方二维码加入 **Orbis 交流群**。

<p align="center">
  <img src="https://downloads.orbising.com/downloads/wechat-group.png" width="360" alt="Orbis 微信交流群二维码，生成后 7 天内有效">
</p>

二维码自生成起 **7 天内有效**；重新进入微信二维码页面会更新。如果已失效，可在 [GitHub Issues](https://github.com/WGooold/Orbis/issues) 留言请求更新。反馈问题时，请附上设备系统、Orbis 版本和复现步骤。

## 开源与许可

Orbis 的原创代码采用 [MIT 许可证](LICENSE)。Host 端的供应商预设与原生配置文件管理逻辑借鉴并适配自 [CC Switch](https://github.com/farion1231/cc-switch)（MIT）。第三方组件与图标遵循各自的许可，详见[第三方声明](THIRD-PARTY-NOTICES.md)。欢迎通过 [Issues](https://github.com/WGooold/Orbis/issues) 和 [Pull Requests](https://github.com/WGooold/Orbis/pulls) 参与改进。
