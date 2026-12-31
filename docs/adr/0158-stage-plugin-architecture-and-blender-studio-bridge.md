# ADR 0158：Stage 原生模式双向插件宿主架构与双标杆展示插件（视频飞梭快剪台 + Blender 3D 体感导演台）

- **日期**：2026-12-31
- **状态**：Proposed
- **分支 / 工作树**：`feat/stage-plugins`（`/Volumes/WD1TB/Orbis/worktrees/feat-stage-plugins`）
- **关联 ADR**：
  - [ADR 0051：UI 风格、动效与视觉稳定性基线](./0051-ui-style-motion-and-visual-stability-freeze.md)
  - [ADR 0064：协议与发布兼容不变量](./0064-protocol-compatibility.md)
  - [ADR 0101：跨 Agent 统一 Skill 与 MCP 管理](./0101-unified-skill-and-mcp-management.md)
  - [ADR 0125：触感白瓷与活墨灵动设计规范](./0125-tactile-porcelain-and-living-ink-vitality.md)
  - [ADR 0139：Orbis Stage Core（一窗一屏 + 远端唤起器）架构](./0139-orbis-stage-core-architecture.md)
  - [ADR 0141：Windows Super-Stage（IddCx 动态高刷虚拟屏与原生触控）架构](./0141-windows-super-stage-architecture.md)
  - [ADR 0143：Windows Stage 应用菜单高覆盖零副作用双层适配架构](./0143-windows-stage-app-menu-resilient-dual-layer-adaptation.md)
  - [ADR 0149：Stage 多设备姿态矩阵与多场景仲裁](./0149-stage-multidevice-posture-matrix-and-scene-arbitration.md)
  - [ADR 0156：Stage 原生模式独立三键长按、物理滚轮搓动与多键组合架构](./0156-stage-multi-button-mouse-hold-and-chording.md)
  - [ADR 0157：macOS Stage 原生模式高速滑动端到端闭环根治架构](./0157-macos-stage-high-velocity-scroll-clarity.md)

---

## 1. 背景与第一性原理分析

经过 [ADR 0139](./0139-orbis-stage-core-architecture.md)、[ADR 0141](./0141-windows-super-stage-architecture.md)、[ADR 0149](./0149-stage-multidevice-posture-matrix-and-scene-arbitration.md)、[ADR 0156](./0156-stage-multi-button-mouse-hold-and-chording.md) 与 [ADR 0157](./0157-macos-stage-high-velocity-scroll-clarity.md) 的演进，Orbis Stage（原生模式）已经打通了 `1:1` 虚拟屏无黑边窗口重排、`60/120 Hz` 硬件 HEVC/H.264 视频传输、独立三键鼠标微动长按与通用系统快捷键抽屉。

当用户在手机、折叠屏或平板上操作 **视频剪辑调色（剪映专业版、CapCut、DaVinci Resolve、Premiere Pro、Final Cut Pro）、3D 创作（Blender）、直播导播（OBS）、数字绘画与工业 CAD 等桌面重型专业软件** 时，仅靠「像素流搬运 + 模拟键鼠输入」面临两道物理天花板：

1. **大屏多栏 UI 对手机视口的挤压与微小热区误触**：
   桌面专业软件默认面向 27 寸显示器排布四面常驻面板，在手机视口中吃掉 `45%–65%` 面积；同时时间线播放头与参数滑块热区仅 `8–14 px`，手指直点极易滑偏。
2. **单向静态快捷键失明与手机物理硬件闲置**：
   静态快捷键条无法感知桌面软件内部真实状态（当前着色档位、焦距、光圈景深、几何修改器参数、当前帧号与渲染进度），也无法调用手机独有的**线性马达棘轮旋钮手感**与**陀螺仪空间姿态传感器（IMU）**。

因此，Stage **插件系统（Stage Plugin System）** 的核心定位不是堆砌个别软件的特化补丁，而是打造一套**通用、正交、零侵入的双向原生硬件面板宿主底座（SPP v1）**：

- **底座第一（Foundation First）**：Orbis Stage Core 与移动端（iOS / Android）永远保持应用无关，仅实现 **6 种有状态 `Mist Porcelain` 硬件级交互原语（`button`、`segmented`、`slider`、`scrub`、`dial` 机械飞梭转盘、`imu` 按需空间体感板）+ 顶部 `status` 遥测条**，以及统一的插件注册表、`declarative` 跨平台声明式引擎与受信任 `stdio` JSON-RPC 2.0 双向进程 SDK；
- **体验升维（Clean Viewport + Native Hardware Deck）**：把反触屏的桌面重软件拆解为 **「上半屏 `100%` 纯净实时主视口（桌面侧栏按需自动隐身、退出无损归位）+ 下半屏双向同步的白瓷物理控制台」**；
- **双旗舰标杆验证（Dual-Flagship Showcase）**：在完全不触碰核心底座特化代码的前提下，纯粹基于底座原语构建两个互补的官方标杆展示插件——
  1. **`video-studio`（视频飞梭快剪台）**：自动适配剪映专业版 / CapCut / DaVinci Resolve / Premiere Pro / Final Cut Pro，提供带棘轮刻度震动的**机械飞梭大转盘（内圈逐帧微调 + 外圈变速穿梭）**与单手波纹快剪矩阵，直击大众最直观的高频痛点；
  2. **`blender-studio`（Blender 3D 体感导演与几何生长台）**：零手动配置直连 Blender 4.2+/5.x `bpy` 运行时，支持一键生成程序化虹彩钛金水晶大场景、**按住手机陀螺仪体感摇臂运镜（支持实拍录制关键帧）**、**`f-stop` 实时大光圈景深推焦**、**选中物体修改器/几何节点动态几何生长滑轨**与**触屏雕刻双态联动**，在切窗瞬间展现面板自动变形的原生插件生态张力。

---

## 2. 核心工程不变量

1. **闲置零开销与传感器零后台耗电（Zero-Idle Tax）**：
   - 未进入 Stage 会话或焦点窗口未命中已启用插件时，Host `0` 常驻子进程、`0` 轮询定时器；`<stateDir>/stage-plugins/` 用户插件清单按目录 `mtimeMs` 增量缓存并在修改后自动热加载。
   - Blender 端启动钩子未连接时仅单条守护线程阻塞于 `127.0.0.1:0` `socket.accept()`，`0` `bpy.app.timers`、`0.00%` 空闲 CPU。
   - 移动端陀螺仪（iOS `CMMotionManager` / Android `SensorManager` `TYPE_GAME_ROTATION_VECTOR`）**仅在手指按住 `imu` 控件期间开启采样**，抬手、切后台或切窗瞬间立即 `stopDeviceMotionUpdates()` / `unregisterListener()`，平时 `0%` 传感器电量消耗。
2. **输入快路径物理隔离、零漂移体感与按类合并（Zero Primary-Path Regression & Zero-Drift Coalescing）**：
   - 画布直触、三键鼠标微动与 `120 Hz` 惯性滚动继续直通原生 Helper 输入快路径，绝不经过 `StagePluginManager`。
   - 高频连续事件实行 `30 Hz`（`33 ms`）分层合并：
     - **累加型（`scrub` / `dial` 的 `change` 刻度增量）**：窗口期内所有整数刻度 `±N` 无损求和，绝不丢帧漏格；
     - **最新值覆盖型（`slider` 的 `change`、`dial` 的 `shuttle` 档位、`imu` 的相对姿态角）**：单在途最新值覆盖旧值，零积压延迟；其中 `imu` 上报相对于按下瞬间的锚点姿态角增量 `{ pitch, yaw, roll }`（度），天然具备**最新值覆盖幂等零漂移**特性（无陀螺仪设备或桌面平放时自动平滑回退为触控板二维拖拽映射）。
3. **桌面面板与按键状态无损归位（Lossless Restoration）**：
   - 插件激活期间折叠的桌面侧边栏（如 Blender `screen_full_area`）、按住的修饰键（`key_hold`）或穿梭播放态（`shuttle`），在焦点切换、退出 Stage 或断连时必须幂等归位，绝不弄乱电脑物理屏原有工作区。
4. **严格跨版本协议兼容（[ADR 0064](./0064-protocol-compatibility.md)，`PROTOCOL_VERSION = 19`）**：
   - 绝不向已发布 `v0.1.37` / `v0.1.38` 的 `z.strictObject` `RemoteDesktopStageStateSchema` 或 `HostDesktopStageEventMessageSchema` 添加任何字段。
   - 全部插件流量收拢在 `HOST_FEATURE_DESKTOP_STAGE_PLUGINS = "host.desktop.stage.plugins.v1"` 双向协商门控的 3 条新消息内，并在 `60 s` 重握手租约中对称保留。
5. **分层安全信任与本地回环鉴权（对齐 [ADR 0101](./0101-unified-skill-and-mcp-management.md) 与 App Store 合规）**：
   - 第三方 `declarative` 纯 JSON 插件沙箱安全直接可用；第三方可执行 `stdio` 插件必须在桌面端 `<stateDir>/stage-plugins-trust.json` 显式列入 `trustedStdioPluginIds` 方可拉起，且其反向 `host.*` 输入能力严格锁死在当前激活窗口 `target.pid`。
   - 本地软件回环桥强制 `127.0.0.1:0` + `0600` 单进程 256-bit 随机令牌 + 首包 HTTP 动词拒绝（防本地网页 CSRF / DNS Rebinding）。
   - 移动端 100% 原生 SwiftUI / Jetpack Compose 渲染，零动态脚本或 WebView。

---

## 3. Stage 插件系统底座架构（SPP v1）

### 3.1 端到端分层拓扑

```mermaid
flowchart LR
    APP["目标桌面专业软件 (NLE / Blender / CAD / DAW)"] <-->|"127.0.0.1:0 Token 桥 或 PID 精准输入"| RUN["插件运行时 (Declarative / Stdio SDK / Builtin)"]
    REG["StagePluginRegistry (内置清单 + 用户 mtime 热加载 + 信任/启停台账)"] --> MGR["Host StagePluginManager (焦点仲裁 + 30Hz 累加/覆盖合并)"]
    RUN <-->|"activate / invoke / state.patch / surface.updated"| MGR
    STAGE["Host StageController"] -->|"焦点身份 (pid, bundleId, exe, appName, title)"| MGR
    MGR <-->|"E2EE: stage.plugin.surface / state / action"| UI["iOS & Android 白瓷硬件台 (6 原语 + CoreMotion/SensorManager)"]
```

### 3.2 插件注册表、匹配规则与三档运行时（`plugin.json`）

用户自定义与社区插件存放于 `<stateDir>/stage-plugins/<id>/plugin.json`（同名或同规则优先于内置插件，用户可在 `<stateDir>/stage-plugins-trust.json` 中配置 `trustedStdioPluginIds` 与 `disabledPluginIds`）：

- **焦点匹配规则 `StagePluginMatchRule`**：
  - `bundleIds`: 支持精确匹配与尾部 `*` 前缀通配（如 `"com.adobe.PremierePro*"`）；
  - `exeStems`: 自动剥离路径、`.exe` 后缀与 `-launcher` 包装词干（如 `"jianyingpro"`、`"resolve"`、`"blender"`）；
  - `appNames`: 大小写不敏感的应用名精确/前缀/子串匹配（如 `"剪映专业版"`、`"CapCut"`、`"DaVinci Resolve"`）；
  - `titleSubstrings`: 可选窗口标题特征词匹配（支持特定 Web/PWA 工作台适配）。
- **三档渐进运行时 `StagePluginRuntimeSpec`**：
  1. **`"declarative"`（零进程跨平台声明式引擎）**：无需编写任何代码，直接绑定 7 类跨平台安全动作（修饰键支持 `"primary"` 自动映射 macOS `meta` / Windows `ctrl`）：
     - `hotkey`（单击快捷键 + 可选状态翻转）、`key_hold`（长按微动，失焦必释放）、`segmented_hotkeys`（分段模式切换并同步选中态）、`scrub_keys`（搓槽/飞梭刻度转 `±N` 次方向步进键）、`shuttle_jkl`（飞梭外圈 `-3..+3` 变速档位映射标准 `J/K/L` 穿梭控制，松手归零自动触发停止键）、`text_commit`、`menu_invoke`。
  2. **`"stdio"`（独立子进程双向 SDK）**：通过 NDJSON JSON-RPC 2.0 接收 `activate`、`invoke`（含 `value` 与 `imu` 姿态角）、`deactivate`，支持向 Host 推送 `state.patch` / `surface.updated`，并可反向调用受当前 `target.pid` 严格约束的 `host.send_keys`、`host.text_commit`、`host.menu_invoke` 与 `host.clipboard_write_files` 能力。
  3. **`"builtin"`（Host 内置一等插件）**：通过统一的 `StagePluginDefinition` 注册接口挂载，零硬编码分支耦合。

### 3.3 6 种有状态 `Mist Porcelain` 硬件级控件原语 + `status` 遥测条

严格遵循 [ADR 0051](./0051-ui-style-motion-and-visual-stability-freeze.md) 与 [ADR 0125](./0125-tactile-porcelain-and-living-ink-vitality.md) 视觉规范（禁止插件下发任意颜色、字体或坐标，锁死高质感白瓷工业设计）：

| 控件 `kind` | 核心 Schema 字段 | 状态值类型 (`state[id]`) | 触屏物理交互与线协议事件 |
|---|---|---|---|
| **`button`** | `id`, `label`, `icon?`, `behavior?: "tap" \| "hold" \| "toggle"`, `tone?: "default" \| "accent" \| "danger"`, `wide?: boolean` | `boolean` | `tap` 瞬发；`hold` 按下 `down` / 抬手 `up`；`toggle` 双向回显激活指示灯 |
| **`segmented`** | `id`, `label?`, `options: [{ id, label, icon? }]` (`2..5` 项) | `string` | 白瓷滑动凹槽切换器，电脑与手机双向同步选中槽位 |
| **`slider`** | `id`, `label`, `min`, `max`, `step`, `unit?`, `precision?: 0..2` | `number` | 大热区凹槽滑轨 + 等宽数值回显，`30 Hz` 最新值覆盖上报 `event: "change"` + `180 ms` 本地手势防回弹保护 |
| **`scrub`** | `id`, `label`, `unit?` | `number \| string` | 无界横向棘轮搓动槽，每划过固定步幅触发刻度触觉并上报累加增量 `event: "change", value: ±N` |
| **`dial`** | `id`, `label`, `unit?`, `shuttle?: boolean`, `stepLabel?` | `string \| number` | **白瓷机械飞梭大转盘**：内圈圆周旋转（`24` 格/圈棘轮震动）上报逐帧累加 `event: "change", value: ±N`；`shuttle: true` 时外圈或横向拉拽开启弹簧回中变速环（`-3..+3` 档），上报 `event: "shuttle", value: speed`，松手自动回弹发送 `0` |
| **`imu`** | `id`, `label`, `icon?`, `tone?`, `wide?`, `hint?` | `boolean` | **按住触发 60Hz 空间体感触控板**：按下发送 `down` 并锁定当前握持姿态基准；按住期间倾斜手机（或无陀螺仪时直接在板面划动）以 `30 Hz` 最新值上报零漂移相对姿态角 `event: "imu", imu: { pitch, yaw, roll }`；松手立即关闭硬件传感器并发送 `up` |
| **`status`** *(顶栏)* | `id`, `actionId?`, `actionLabel?`, `actionIcon?` | `{ text, tone?, progress?, actionLabel? }` | 顶部活墨遥测胶囊条（支持 `0..1` 细进度条与右侧快捷动作按钮） |

### 3.4 线协议契约（`@orbis/protocol`）

能力常量：`export const HOST_FEATURE_DESKTOP_STAGE_PLUGINS = "host.desktop.stage.plugins.v1";`

1. **`host.desktop.stage.plugin.surface`（Host $\to$ Device）**：
   `{ type: "host.desktop.stage.plugin.surface", sessionId, revision, surface: StagePluginSurface | null, state: Record<string, StagePluginValue> }`
2. **`host.desktop.stage.plugin.state`（Host $\to$ Device）**：
   `{ type: "host.desktop.stage.plugin.state", sessionId, pluginId, revision, patch: Record<string, StagePluginValue>, notice?: string, noticeEn?: string }`
3. **`host.desktop.stage.plugin.action`（Device $\to$ Host）**：
   `{ type: "host.desktop.stage.plugin.action", requestId, sessionId, pluginId, controlId, event: "tap" | "down" | "up" | "change" | "shuttle" | "imu", value?: boolean | number | string, imu?: { pitch: number, yaw: number, roll: number } }`

### 3.5 移动端零拥挤三容器自适应布局（对齐 [ADR 0149](./0149-stage-multidevice-posture-matrix-and-scene-arbitration.md)）

- **竖屏手机（`chromeMode == .bottomBar`）**：底栏**零新增按钮**。命中插件时在 `1:1` 纯净画布下方与底栏之间平滑展开内联分屏白瓷控制台（`StagePluginSplitConsolePanel`，高度上限约可用区 `44%`，上半屏保留完整无遮挡视口；唤起软键盘/PC 键盘时自动临时避让）；点击面板顶栏「收起控制台」即折叠为画布边缘可拖移的毛玻璃迷你悬浮舱（`StagePluginMiniPod`）。
- **折叠屏 `Tabletop` 与大屏半屏模式（`chromeMode == .tabletopDeck`）**：`C-Deck` 顶部分段栏自动在首项插入插件短标题 `**[<插件短标题> | 键盘 | 触控板]**` 并默认切入插件页。
- **横屏侧栏与 `[应用菜单]` 首栏直达**：横屏默认以迷你悬浮舱驻留不挤占宽画幅视口；点击底栏或侧栏既有 `[应用菜单]` 弹层时，首栏即可直接切换展开完整插件控制台。

---

## 4. 双标杆展示插件设计（严格构建于通用底座之上）

### 4.1 标杆插件一：`video-studio`（自适应多剪辑软件飞梭快剪台）

- **零配置自动识别档案**：根据焦点窗口自动切换 **剪映专业版 / CapCut**、**DaVinci Resolve**、**Adobe Premiere Pro**、**Final Cut Pro** 四套精准跨平台快捷键与工作区配置，并在顶部状态胶囊实时回显当前软件名、累计搓帧读数与变速穿梭倍率（如 `剪映专业版 · 飞梭 +12 帧`、`DaVinci Resolve · 穿梭 +2x`）。
- **核心交互布局**：
  1. **白瓷机械飞梭大转盘（`transport_dial`, `kind: "dial", shuttle: true`）**：手指绕内圈拨动逐帧精准卡点（`ArrowLeft` / `ArrowRight` + 棘轮触觉反馈），向外拨动变速环触发 `-3x .. +3x` `J/K/L` 多倍速顺滑检片，松手自动刹停（`K`）；DaVinci Resolve 下额外自动展示 `快剪 | 剪辑 | 调色 | 交付` 工作区切换槽；
  2. **单手波纹快剪矩阵**：`播放/暂停`、`一刀分割`（自动适配剪映/FCP `Primary+B`、PR `Primary+K`、达芬奇 `Primary+\`）、`波纹删前 (Q)`、`波纹删后 (W)`、`拍点打标 (M)`、`撤销`；
  3. **时间线无级缩放搓槽（`timeline_zoom`, `kind: "scrub"`）**：左右搓动实时缩放轨道密度。

### 4.2 标杆插件二：`blender-studio`（Blender 4.2+/5.x 3D 体感导演与几何生长台）

- **零手动配置受鉴权本地桥（`orbis_stage_bridge.py`）**：自动托管部署至 Blender 4.x/5.x `scripts/startup/`，按 `blender-bridge-<pid>.json`（`0600` 权限 + `127.0.0.1:0` 随机端口 + 256-bit 令牌）精确 `1:1` 绑定焦点进程；激活时自动执行 `screen_full_area(use_hide_panels=True)` 隐藏全部桌面侧栏呈现 `100%` 无边框 3D 视口，切窗或断连时 `100%` 无损还原。
- **一键程序化「虹彩钛金星盘 · 实时光影展台」**：`< 300 ms` 纯 `bpy` 生成高折射刻面水晶核、纳米薄膜干涉虹彩钛金三轴星环（挂载真实可调的扭转/阵列变形驱动参数）、暗瓷舞台与三点柔光摄影棚（若用户已打开自定义修改工程则自动在独立 `Scene` 隔离生成，点「返回原工程」毫发无损）。
- **四大高冲击力专业能力（展台与任意真实 `.blend` 工程通用）**：
  1. **导演摇臂体感运镜 + 实拍录关键帧（`director_imu` `kind: "imu"` + `rec_cam_toggle`）**：按住【按住体感运镜】在空中倾斜平移手机，摄影机围绕当前焦点主体（展台晶核或用户工程当前选中物体）做零万向节死锁的三维球面摇臂推拉摇移与电影荷兰角微倾，主体始终稳居视觉焦点、流光金属反射实时流转；开启【实拍录帧】后边播放边端手机运镜，自动将摄影机轨迹实时写入时间轴关键帧，松手即循环回放刚才的手持运镜；
  2. **光学镜头与 `f-stop` 实时大光圈景深推焦（`lens_mm` + `dof_fstop`）**：`18–150 mm` 焦段推拉配合 `f/0.8–f/16` 实时景深虚化滑轨，手指一推背景星环立即化作奶油散景；
  3. **动态几何生长 / 修改器与几何节点自适应滑轨（`geo_morph` / `dyn_mod_*`）**：在展台下实时驱动三轴星环展开、晶核刻面谐波生长与光晕扭转；在任意用户 `.blend` 工程下自动扫描当前选中物体的 **Geometry Nodes 数值输入端口**或常用修改器（`Subsurf`、`Bevel`、`SimpleDeform`、`Array`、`Solidify`、`Displace`），动态生成真实参数滑轨并在电脑换选物体时毫秒级自动刷新面板；
  4. **导演光影 / 触屏雕刻双模式联动（`work_mode`: `OBJECT` | `SCULPT`）**：一键切入 `触屏雕刻` 模式（自动选中可雕刻高模网格并开启 X 轴对称），下半屏动态变形为雕刻台（`Draw | Clay Strips | Grab | Smooth` 笔刷切换 + `笔刷尺寸` + `雕刻力度` + `X 对称`），上半屏直接用手指或触控笔在 `1:1` 视口实时雕刻模型，桌面切换模式手机同样秒同步。

---

## 5. 代码落点与验收矩阵（`SPP-01` – `SPP-10`）

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| `SPP-01` | `v0.1.37` / `v0.1.38` 严格跨版本兼容 | `RemoteDesktopStageStateSchema` 零字段变更；未双向协商 `host.desktop.stage.plugins.v1` 时零插件报文泄漏 |
| `SPP-02` | 闲置零开销与传感器零常驻耗电 | 非插件焦点时 `0` 子进程、`0` 轮询；iOS/Android 陀螺仪仅在 `imu` 按住期间激活，抬手/切后台立即释放 |
| `SPP-03` | 插件底座扩展性（`declarative` + `stdio` + 热加载） | `<stateDir>/stage-plugins/` 下声明式 JSON 插件（含 `primary` 跨平台修饰键、`dial` `shuttle_jkl`）与受信任 `stdio` 插件（含反向 PID 作用域 `host.send_keys`）全链路单测通过，修改 `plugin.json` 按 `mtimeMs` 自动热更新 |
| `SPP-04` | 切窗即换脑（`video-studio` $\leftrightarrow$ `blender-studio`） | Stage 焦点在剪辑软件与 Blender 间切换时，手机面板在 `< 60 ms` 内在【飞梭快剪台】与【3D 体感导演台】间平滑变形切换，切回普通应用自动收起 |
| `SPP-05` | `video-studio` 机械飞梭与自适应多剪辑档案 | 剪映专业版/CapCut/PR/达芬奇/FCP 自动命中对应档案；飞梭内圈逐帧无损累加、外圈 `-3..+3` 变速穿梭松手刹停、分割与波纹快剪指令精准投递至目标 `PID` |
| `SPP-06` | Blender 零配置 `PID` 回环鉴权与纯净视口无损归位 | 自动部署 `orbis_stage_bridge.py`，拒绝 HTTP CSRF 首包；激活净空侧栏，退出 Stage / 切窗 / 断连 `100%` 恢复原多面板工作区 |
| `SPP-07` | 手机陀螺仪体感运镜与实拍关键帧录制 | `director_imu` 按住上报相对 `{ pitch, yaw, roll }` 驱动 Blender 摄影机丝滑球面摇臂运镜且零累积漂移；开启 `rec_cam_toggle` 时将运镜轨迹写入 Blender 时间轴关键帧 |
| `SPP-08` | `f-stop` 景深推焦与动态几何生长/修改器自适应 | `dof_fstop` 实时控制相机景深光圈；展台 `geo_morph` 实时变形生长，自定义网格自动映射修改器/几何节点数值滑轨 |
| `SPP-09` | 导演光影 $\leftrightarrow$ 触屏雕刻双态动态面板 | 切换 `SCULPT` 模式时面板自动重排为笔刷类型/大小/力度/X对称控制，并在 Blender 5.x `sculpt.unified_paint_settings` 上实测生效 |
| `SPP-10` | 双端（iOS + Android）全姿态零拥挤与 `S09` 规范 | 竖屏内联分屏台、全屏迷你悬浮舱、折叠屏 `C-Deck` 首栏、`[应用菜单]` 首栏在双端编译与单测全绿；受限文件名展示遵守 `S09` 中间省略保后缀 |
