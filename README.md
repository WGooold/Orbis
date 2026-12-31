<p align="center">
  <a href="https://orbising.com/"><img src="packages/relay/src/web/stage/assets/orbis-icon.png" width="80" height="80" alt="Orbis"></a>
</p>

<h1 align="center">Orbis</h1>

<p align="center">
  <strong>在手机上用电脑软件，和编程 Agent 接着聊。</strong><br>
  Control desktop apps and chat with coding agents from your phone.
</p>

<p align="center">
  <strong><a href="README.en.md">English README</a></strong> ·
  <a href="https://orbising.com/?lang=en#stage">Try Native Mode</a> ·
  <a href="README.en.md#get-started">Quick start</a>
</p>
<p align="center">
  <a href="https://orbising.com/#stage">体验原生模式</a> ·
  <a href="#下载">下载</a> ·
  <a href="#开始使用">扫码连接</a> ·
  <a href="https://github.com/WGooold/Orbis/releases">版本更新</a>
</p>

<a name="在手机上"></a>

## 原生模式：一窗一屏

只想改一个单元格，何必把整个电脑桌面挤进手机？**Orbis 原生模式（Stage）** 让当前窗口铺满手机屏幕。软件仍在你的 Windows 电脑或 Mac 上运行，用的还是原来的文件、插件和账号。

从底部上滑就能换窗口。按住底栏的键盘键，拇指在轮盘上一滑，就能用鼠标中键、点右键，或把手机里的文字粘到电脑上。需要同时看几个窗口时，切回「桌面模式」。

**选一个场景，直接在浏览器里试。** 演示无需安装，也不会连接你的电脑。

| 交互演示 | 试试这个动作 |
| --- | --- |
| <img src="packages/relay/src/web/stage/assets/app-figma.svg" width="22" alt=""> [Figma](https://orbising.com/?step=1#stage) | 双指缩放画布，点选图层查看尺寸。 |
| <img src="packages/relay/src/web/stage/assets/app-blender.svg" width="22" alt=""> [Blender](https://orbising.com/?step=2#stage) | 滑向轮盘的中键，单手旋转模型视角。 |
| <img src="packages/relay/src/web/stage/assets/app-premiere.svg" width="22" alt=""> [Premiere Pro](https://orbising.com/?step=3#stage) | 把特写拖到播放头下，回放检查剪辑点。 |
| <img src="packages/relay/src/web/stage/assets/app-excel.svg" width="22" alt=""> [Excel](https://orbising.com/?step=4#stage) | 从手机粘入新报价，看毛利图随之更新。 |

也可以[按住麦克风口述修改](https://orbising.com/?step=5#stage)，或[拍张照片填进电脑上的核对单，再把 PDF 存回手机](https://orbising.com/?step=6#stage)。

## Agent 聊天远控

出门时，Codex 还在改相册页面。打开手机上的同一个会话，逐个文件看改动，预览效果，再回一句：

> 封面保留原来的颜色，只改缩略图。改完跑一下相册相关的测试。

不用打开远程桌面，就能跟进输出、补充要求、处理审批或停止任务。想看真实页面？切到原生模式，打开电脑上的浏览器，检查刚改好的界面。

[试试切换会话、审阅改动和跑测试](https://orbising.com/#agents) · [看 Orbis Bot 如何分派任务、请你做决定](https://orbising.com/#bot)

### 支持的 Agent

Codex（CLI / Desktop）、Claude Code、DeepSeek（CLI / Desktop）、Pi、Kimi Code（Web / Desktop）、OpenCode、Antigravity CLI、Hermes Agent、OpenClaw 等。可用操作因 Agent 和平台而异。

### 界面一览

<p align="center">
  <img src="docs/assets/promo/04-approval.jpg" width="31%" alt="在手机上审批 Agent 的操作">
  <img src="docs/assets/promo/05-review-changes.jpg" width="31%" alt="逐个文件审阅本轮代码改动">
  <img src="docs/assets/promo/06-rich-file-preview.jpg" width="31%" alt="在会话里预览图片、视频和 HTML">
</p>

## 下载

电脑装 **Orbis Host**，手机装 **Orbis App**。Orbis 目前为预览版，打开[官网下载区](https://orbising.com/#download)可查看推荐安装包和激活状态。

| 设备 | 安装方式 |
| --- | --- |
| Windows 10 / 11（x64） | [下载 Host 安装版 EXE](https://orbising.com/#download)。也可从 [GitHub 发布页](https://github.com/WGooold/Orbis/releases/latest)下载以 `windows-x64.zip` 结尾的压缩包，完整解压后运行 `OrbisHost.exe`。 |
| macOS | [下载 Host DMG](https://orbising.com/#download)：Apple 芯片选 `arm64`，Intel 选 `x64`。打开后将 Orbis Host 拖入「应用程序」。 |
| Android | [下载 APK（ARM64）](https://downloads.orbising.com/downloads/orbis.apk) · [通用 APK](https://downloads.orbising.com/downloads/orbis-universal.apk) |
| iOS / iPadOS | 先安装 TestFlight，再用设备打开 [Orbis Agent Remote 测试邀请](https://testflight.apple.com/join/9zGP1NZX)。 |

## 开始使用

1. **激活电脑。** 打开 Orbis Host，按「概览」页提示激活。若未自动连接，点击「开始连接」，等状态变为「已连接」。
2. **扫码配对。** 在 Host 点击「添加手机」，用 Orbis App 的「扫码配对」扫描二维码。二维码过期后可重新生成。

配对后，保持电脑唤醒、联网，让 Host 持续运行。下面两种用法可以单独使用。

### 用原生模式操作电脑

1. 在 Host「设置 → 远程桌面与桌面操控」中，开启「允许配对手机打开远程桌面」。需要操作窗口时，再开启「允许手机远程键鼠与剪贴板操控」。
2. 在手机上打开「远程桌面」，进入「远程桌面设置 → 视图」，选「原生模式」，再打开一个窗口。无需安装 Agent。

**能连接却看不到画面或无法操作？** macOS 需在系统设置中为 Host 授予屏幕录制和辅助功能权限。Windows 若提示虚拟显示器驱动未就绪，请以管理员身份运行一次 Orbis Host，按提示完成安装。

### 用聊天接手任务

在 Host 的 Agent 页面启用所需的 Agent，完成安装、登录或模型配置。回到手机继续已有会话，或选择 Agent 和项目目录新建会话。只用聊天无需开启远程桌面。

<details>
<summary>Linux 服务器：用 CLI 连接 Agent（不含原生模式）</summary>

在 [GitHub 发布页](https://github.com/WGooold/Orbis/releases/latest)选择 `linux-x64-cli.tar.gz` 或 `linux-arm64-cli.tar.gz`（Ubuntu 22.04+）。解压即可运行，无需另装 Node.js。

已有 Relay 的用户需配置 `ORBIS_RELAY_URL` 和 `ORBIS_RUNTIME_CREDENTIAL`，配对时另提供 `ORBIS_ADMIN_TOKEN`。运行 `./orbis pair` 扫码配对，再运行 `./orbis host` 并保持前台运行。单独安装和配置 Agent，在手机的 Host 设置中启用。无桌面环境下从手机启动 Claude Code 还需安装 `tmux`。

</details>

## 连接与隐私

Orbis 优先直连，无法直连时可通过 Relay 中继。手机与电脑之间的会话和文件传输采用端到端加密，中继无法读取内容。可在 Host 撤销已配对设备的访问权限。

设备级流量、连接时长和带宽统计默认开启。在 App「设置 → 隐私 → 设备使用统计」关闭后，该设备的明细历史会被删除，服务汇总指标仍保留。详见 [Relay 统计说明](packages/relay/TELEMETRY.md)。

## 加入 Orbis 交流群

欢迎在 [GitHub Issues](https://github.com/WGooold/Orbis/issues) 提问或反馈问题，请附上两端的系统、Orbis 版本和复现步骤。也可以[打开微信群二维码](https://downloads.orbising.com/downloads/wechat-group.png)扫码加入。二维码生成后 7 天内有效，过期可在 Issues 请求更新。

## 开源与许可

Orbis 原创代码采用 [MIT 许可证](LICENSE)。Host 的供应商预设与原生配置管理改编自 [CC Switch](https://github.com/farion1231/cc-switch)（MIT）。其他组件与图标见[第三方声明](THIRD-PARTY-NOTICES.md)。欢迎阅读[贡献指南](CONTRIBUTING.md)，提交 [Pull Request](https://github.com/WGooold/Orbis/pulls)。
