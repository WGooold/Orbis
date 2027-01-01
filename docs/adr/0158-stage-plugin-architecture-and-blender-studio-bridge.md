# ADR 0158：Stage 原生模式双向插件宿主架构与重度桌面专业软件移动端生产力套件（非线性剪辑 + Blender 3D 工作台）

- **日期**：2026-12-31
- **状态**：Accepted
- **关联 ADR**：
  - [ADR 0051：UI 风格、动效与视觉稳定性基线](./0051-ui-style-motion-and-visual-stability-freeze.md)
  - [ADR 0064：协议与发布兼容不变量](./0064-protocol-compatibility.md)
  - [ADR 0101：跨 Agent 统一 Skill 与 MCP 管理](./0101-unified-skill-and-mcp-management.md)
  - [ADR 0125：触感白瓷与活墨灵动设计规范](./0125-tactile-porcelain-and-living-ink-vitality.md)
  - [ADR 0139：Orbis Stage Core（一窗一屏 + 远端唤起器）架构](./0139-orbis-stage-core-architecture.md)
  - [ADR 0141：Windows Super-Stage（IddCx 动态高刷虚拟屏与原生触控）架构](./0141-windows-super-stage-architecture.md)
  - [ADR 0149：Stage 多设备姿态矩阵与多场景仲裁](./0149-stage-multidevice-posture-matrix-and-scene-arbitration.md)
  - [ADR 0156：Stage 原生模式独立三键长按、物理滚轮搓动与多键组合架构](./0156-stage-multi-button-mouse-hold-and-chording.md)
  - [ADR 0157：macOS Stage 原生模式高速滑动端到端闭环根治架构](./0157-macos-stage-high-velocity-scroll-clarity.md)

---

## 1. 背景与第一性原理：为什么重度 PC 生产力软件需要原生模式插件系统

经过 [ADR 0139](./0139-orbis-stage-core-architecture.md)、[ADR 0141](./0141-windows-super-stage-architecture.md)、[ADR 0149](./0149-stage-multidevice-posture-matrix-and-scene-arbitration.md)、[ADR 0156](./0156-stage-multi-button-mouse-hold-and-chording.md) 与 [ADR 0157](./0157-macos-stage-high-velocity-scroll-clarity.md) 的演进，Orbis Stage（原生模式）已经解决了窗口 `1:1` 无黑边重排与高帧率低延迟像素流。

然而，当专业用户真正在手机、折叠屏或平板上打开**自己正在干活的桌面生产力软件**（如 Premiere Pro、DaVinci Resolve、Final Cut Pro、剪映专业版、Blender、CAD、音频宿主 DAW）时，纯像素流远控依然卡在三道物理鸿沟上：

1. **缺失键鼠双手的组合输入（No MMB / Numpad / Left-Hand Modifier Chords）**：
   - Blender 等三维软件重度依赖**鼠标中键环绕（`MMB`）、`Shift+MMB` 平移、`Ctrl+MMB`/滚轮推拉、小键盘 `1/3/7/0/.` 切视角，以及 `G/R/S` 配合 `X/Y/Z` 轴锁定微调**；在纯触屏上单指划动只是框选或自由拖拽，根本无法精准操控三维空间。
   - 专业剪辑软件重度依赖 **`J/K/L` 变速审片、方向键逐帧步进与上下跳切剪辑点（`Up/Down`）、`I/O` 三点剪辑、波纹裁头裁尾与轨道高频缩放**；在 6 寸屏幕上用手指直接去抠 `2 px` 宽的时间线播放头和片段边缘几乎必然滑偏。
2. **微缩菜单与工作区状态盲区**：
   桌面软件的顶部模式下拉框（如 Blender `Object / Edit / Sculpt / Pose`、视口着色四球、Premiere 工具栏）在手机上仅 `8–12 px`，点按极易误触；单向静态快捷键条又无法回显软件内部当前真实状态（当前模式、当前选中物体及其修改器/相机/灯光真实参数、当前帧号等）。
3. **手机原生触感与空间传感器未被利用**：
   手机拥有线性马达棘轮刻度震动与 60Hz 陀螺仪空间姿态传感器，天然适合作为高精度逐帧飞梭拨盘、轴向数值微调轮与免中键三维视口导航板。

### 核心产品红线（Anti-Gimmick Productivity Principle）

Stage 插件系统的唯一使命是：**让专业桌面软件的专业用户打开自己真实的工程文件，即使只拿着一台手机，也能顺手、精准、高效地把真活干完。**

- **严禁预置假演示场景或塞入具体特效**：任何官方或标准生产力插件**严禁**向用户工程中注入任何写死的演示模型、假相机、假灯光或罐头特效（如“一键生成某雕塑展台”），**严禁**在激活瞬间强行篡改或全屏覆盖用户原有工作区布局（净空视口必须是由用户主动开关且无损归位的辅助选项），**严禁**劫持用户场景中的既有灯光或相机位置。
- **底座与插件严格分层（Zero Internal Backdoors）**：Orbis 官方不可能穷尽世上所有专业软件。Host 核心（`StagePluginManager`）与移动端 UI 必须保持 **100% 应用无关且零内部 `builtin` 特权后门**；官方首发的非线性剪辑插件组与 Blender 3D 工作台插件必须 100% 运行在公开磁盘目录 `<stateDir>/stage-plugins/<id>/plugin.json` 与两套公开协议（`declarative` 零代码 JSON、`stdio` 外部子进程 JSON-RPC 2.0）之上，作为吸引社区为 CAD、PS、DAW、IDE 编写生产力插件的真实标杆。
- **操控台 UI 零解释性文案与单层强主次层级（Anti-Button-Soup UI Discipline）**：
  - **100% 零解释性文字**：专业用户熟悉所在软件术语，界面内严禁出现任何说明书标题、功能吹嘘词、操作教学提示（如“免中键 3D 视口导航”、“按住划动或倾斜手机”、“旋转拨盘微调”等）或按钮快捷键尾缀，文案只留纯图标或 2～4 字标准专业术语。
  - **顶栏单层切页 + 每页「1 个主交互件 + 单行 3～4 个高频键」**：移动端 `StagePluginDeck` 将多 `sections` 渲染为顶栏紧凑分段页签（单次仅渲染当前激活层，零多分区纵向长列表堆砌）；每层由 1 个高辨识度主交互件（如 3D 触控板、棘轮飞梭拨盘、主缩放条）与至多 1 行（3～4 个等宽胶囊）最高频动作组成，面板收起/下滑瞬间画布立即 100% 恢复全屏尺寸并触发宿主窗口实时回弹。

---

## 2. 核心工程不变量

1. **闲置零开销与传感器按需唤醒（Zero-Idle Tax）**：
   - 未进入可控 Stage 会话或焦点未命中插件时，Host `0` 常驻子进程、`0` 文件监听器、`0` 轮询定时器；仅在激活插件驻留期间对当前插件目录开启 `80 ms` 防抖 `fs.watch` 实时热重载（即使中途保存了语法未写完的 JSON，修正再保存亦能自动恢复）。
   - Blender 启动桥未连接时仅单条守护线程阻塞于 `127.0.0.1:0` `socket.accept()`，`0` `bpy.app.timers`、`0.00%` 空闲 CPU。
   - iOS `CMMotionManager` / Android `SensorManager` 陀螺仪**仅在手指按住 `imu` 控件期间开启**，抬手瞬间立即关闭传感器。
2. **主输入快路径零退化与 30Hz 分层合并保序**：
   - 画布直触、三键微动与 `120 Hz` 惯性滚动继续直通原生 Helper 快路径，不经过 `StagePluginManager`。
   - 插件连续事件按 `${controlId}:${event}` 正交合并（`33 ms`）：`scrub` / `dial` 旋转刻度无损累加（`±N`）；`slider`、`shuttle`、`imu` 最新值覆盖旧值；`shuttle=0` 与 `up` 作为终止边界严格保序（既防止飞梭松手后残留旧倍速复播，又保证快速跨零反向推飞梭 `+1 -> 0 -> -1` 不被旧归零截断）。
3. **无损工作区归位与软件原生 Undo 历史栈对齐**：
   - 用户主动开启的 `restoreOnExit` 视图开关（如剪辑全屏监看、Blender 净空视口）、按住的修饰键（`key_hold`）与飞梭播放态，在切窗、撤权、断网或退出 Stage 时自动定向归位。
   - `blender-studio` 对场景数据（变换、修改器、建模操作、相机/灯光属性）的所有写操作均接入 Blender 原生撤销栈（离散动作与连续手势起点执行 `bpy.ops.ed.undo_push`），确保电脑键盘 `Cmd/Ctrl+Z` 与手机面板「撤销 / 重做」100% 一致可逆。
4. **严格跨版本协议兼容（[ADR 0064](./0064-protocol-compatibility.md)，`PROTOCOL_VERSION = 19`）**：
   - `RemoteDesktopStageStateSchema`（`z.strictObject`）零新增字段；`HostService.#visibleTo` 严格校验当前连接已确认的 `host.desktop.stage.plugins.v1` 能力，60s 断线重连租约窗口内绝不向 `v0.1.37` / `v0.1.38` 对端泄漏任何插件报文。
5. **插件安全边界与防冒名信任模型**：
   - 强制插件目录名与清单 `id` 严格一致（`folderName === manifest.id`）；`StagePluginTrustLedgerSchema` 解析失败时保留用户原文件并 fail-closed。
   - 第三方 `stdio` 插件须经 `<stateDir>/stage-plugins-trust.json` 显式授信；官方 `blender-studio` 免弹窗授信在每次加载时校验全文件 SHA-256，一旦脚本被替换或篡改立即退回显式授信要求。
   - 子进程 `stdin`/`stdout`/`readline` 管道异常统一收口并执行 `SIGTERM -> 500ms SIGKILL` 兜底回收，绝不崩溃 Host 或残留孤儿进程。

---

## 3. Stage 插件系统底座（SPP v1）

### 3.1 开放双运行时与目录结构（`<stateDir>/stage-plugins/<id>/plugin.json`）

1. **`declarative`（零代码跨平台 JSON 运行时）**：
   - 支持 `"primary"` 跨平台修饰键（macOS 自动映射 `meta`、Windows/Linux 自动映射 `ctrl`）。
   - 支持 7 类声明式动作绑定：`hotkey`（含 `toggleState`、`restoreOnExit`）、`key_hold`、`segmented_hotkeys`、`scrub_keys`、`shuttle_jkl`（同一 `dial` 兼顾内圈逐帧步进与外圈 `-3..+3` `J/K/L` 变速穿梭）、`text_commit`、`menu_invoke`。
2. **`stdio`（外部子进程双向 JSON-RPC 2.0 运行时）**：
   - 支持 `command: "$node"` 复用 OrbisHost 内置 Node 运行时；提供 `activate`、`invoke`、`interrupt`、`deactivate` 生命周期及 `state.patch` / `surface.updated` 实时反向推送。
   - 提供严格限定 `target.pid` 的反向主机能力：`host.send_keys`、`host.text_commit`、`host.menu_invoke`、`host.clipboard_write_files`、`host.relaunch_target`（发送标准 `Cmd+Q`/`Ctrl+Q` 让软件走原生保存提示并在退出后由 `StageController` 重新拉起接管）。

### 3.2 6 种 `Mist Porcelain` 原生触感控件原语 + `status` 顶栏

| 原语 `kind` | 状态类型 | 生产力职责 |
|---|---|---|
| **`status`** *(顶栏)* | `{ text, textEn?, tone?, progress?, actionLabel? }` | 实时回显工程文件名/脏标记、选中对象、当前模式与帧号，右侧常驻高频一键动作（如全局撤销） |
| **`button`** | `boolean` | `tap` 单击命令、`hold` 长按修饰键/微动、`toggle` 双向同步开关 |
| **`segmented`** (`2..6` 项) | `string` | 模式切换（`物体|编辑|雕刻|姿态`）、工作区切换（达芬奇五页签）、视口着色、变换通道与轴向锁 |
| **`slider`** | `number` | 具名连续参数精准调节（修改器参数、几何节点输入、笔刷半径/力度、真实相机焦距/光圈、灯光功率） |
| **`scrub`** | `number \| string` | 无界横向棘轮搓条（时间线无级缩放、相对数值微调） |
| **`dial`** | `string \| number` | 24 齿棘轮旋转拨盘（逐帧定位 / 三维轴向精密变换微调）+ 可选 `-3..+3` 弹簧归中 `J·K·L` 变速飞梭 |
| **`imu`** | `boolean` | 按住唤醒的 60Hz 陀螺仪空间姿态 + 二维触控拖拽二合一导航板（用于免中键三维视口环绕/平移/推拉） |

---

## 4. 两大官方标杆专业生产力插件套件

### 4.1 专业非线性剪辑套件（4 套按软件精确键位独立的零代码 `declarative` 包）

之前将剪映与 Final Cut Pro 混入同一清单会导致严重键位冲突（例如 `Q` / `W` 在剪映与 Premiere 中是波纹裁头/裁尾，而在 Final Cut Pro 中却是连接片段/插入片段，FCP 真实波纹修剪键位为 `Option+[` / `Option+]`）。现按真实剪辑师肌肉记忆拆分为 **4 套独立精准配置包**（同时在首次升级时自动清理旧未修改的 `video-cut` 模板）：

1. **`jianying-cut`（剪映专业版 / CapCut Desktop）**：
   - **检片与切点定位**：24 齿逐帧飞梭拨盘（`Left/Right` + `J/K/L`）、`播放/暂停 (Space)`、`上一切点 (Up)`、`下一切点 (Down)`；
   - **三点剪辑与波纹精修**：`打入点 (I)`、`打出点 (O)`、`一刀分割 (Primary+B)`、`波纹裁头 (Q)`、`波纹裁尾 (W)`、`删除片段 (Backspace)`、`标记点 (M)`；
   - **时间线与安全网**：`时间线无级缩放 (Primary -/=)`、`全局缩放适配 (Shift+Z)`、`磁吸开关 (N)`、`撤销 (Primary+Z)`、`重做 (Primary+Shift+Z)`、`全屏预览 (Primary+Shift+F, restoreOnExit)`。
2. **`finalcut-pro`（Apple Final Cut Pro 磁性时间线专版）**：
   - 精准对齐 FCP 原生键位：`刀片切割 (Cmd+B)`、**`波纹裁头 (Option+[)`**、**`波纹裁尾 (Option+])`**、`范围入点/出点 (I/O)`、`波纹删除 (Backspace)`、`上一切点/下一切点 (Up/Down)`、`时间线全览 (Shift+Z)`、`吸附开关 (N)`、`撤销/重做`、`全屏检片 (Cmd+Shift+F)` 与 `退出全屏 (Esc)`。
3. **`davinci-studio`（DaVinci Resolve 剪辑与调色工作台）**：
   - 顶部 **五页签工作区秒切（`快编 Cut | 剪辑 Edit | 调色 Color | 混音 Fairlight | 交付 Deliver` $\to$ `Shift+3/4/6/7/8`）**；
   - 24 齿逐帧 `J/K/L` 飞梭拨盘、`上一切点/下一切点 (Up/Down)`、`入点/出点 (I/O)`、`刀片分割 (Primary+\)`、`波纹裁头/裁尾 (Primary+Shift+[/])`、`波纹删除 (Shift+Backspace)`、`时间线缩放 (Primary -/=)`、`全览时间线 (Shift+Z)`、`吸附 (N)`、`撤销/重做`、`纯净影院监看 (Primary+F)`。
4. **`premiere-studio`（Adobe Premiere Pro 专版）**：
   - 顶部 **核心工具秒切（`选择 V | 前向选轨 A | 剃刀 C | 波纹修剪 B`）**，免去在手机上瞄准 `10 px` 工具图标；
   - 24 齿逐帧 `J/K/L` 飞梭拨盘、`上一切点/下一切点 (Up/Down)`、`入点/出点 (I/O)`、`添加编辑点 (Primary+K)`、`波纹裁头/裁尾 (Q/W)`、`波纹删除 (Shift+Delete)`、`轨道缩放 (-/=)`、`全览序列 (\)`、`吸附 (S)`、`撤销/重做`、`全屏节目监看 (Primary+\`)`。

### 4.2 Blender 4.2+/5.x 专业三维生产力工作台（`blender-studio` v5，零场景污染 `stdio` 包）

`blender-studio` 彻底移除一切假演示展台与自动全屏劫持，100% 服务于用户打开的任意真实 `.blend` 工程：

1. **顶栏工程实时遥测 + 常驻一键撤销（`workspace_status`）**：
   - 实时显示 `<工程名.blend[*]> · <当前活动物体名> [<模式>] · F<当前帧>/<结束帧>`，右侧常驻 **`撤销 (Undo)`** 按钮。
2. **第一区：免中键 3D 视口导航舱（解决手机无鼠标中键与无小键盘痛点）**：
   - **`nav_mode` (`[环绕 Orbit | 平移 Pan | 推拉 Dolly]`) + `viewport_nav_pad` (`imu` 60Hz 陀螺仪 / 触控拖拽板)**：
     - 自由视口下直接驱动 `RegionView3D`（`view_rotation` 球面转盘环绕、`view_location` 按视距自适应平移、`view_distance` 指数平滑推拉），零万向节死锁、绝不乱建相机；
     - 当处于摄像机视角且用户开启了 **`锁定相机跟随视口 (Lock Cam to View)`** 时，实时操控当前场景激活摄像机（若开启自动录帧则同步写入相机关键帧）。
   - **小键盘标准视角直达**：`view_preset`（`[透视 Persp | 正视 Front | 右视 Right | 顶视 Top | 正交 Ortho]`）、**`聚焦选中 (Frame Selected ·)`**、**`摄像机视角开关 (Cam 0)`**。
3. **第二区：双向同步工作模式与视口显示控制**：
   - **`object_mode`**：根据当前活动物体类型动态生成真实可用模式（如网格 `物体 | 编辑 | 雕刻`、骨骼 `物体 | 编辑 | 姿态`），双向实时同步；
   - **`shading_mode`**：`[线框 Wire | 实体 Solid | 材质 Mat | 渲染 Render]` 双向同步 + **`透显 X-Ray`** + **`叠加层 Overlays`** + **`净空视口 Clean View`（默认关闭，用户按需开启，离开无损还原）**。
4. **第三区：按当前模式动态变形的精密作业面板（Context-Sensitive Pro Deck）**：
   - **`OBJECT` / `POSE` 模式**：
     - 大纲快捷选物：`上一物体` / `下一物体`（在小屏免点大纲快速循环切换可见物体）+ **`独显选中 (Local View /)`**；
     - **轴向锁定 24 齿精密变换轮**：`transform_channel`（`[位移 Move | 旋转 Rotate | 缩放 Scale]`）+ `transform_axis`（`[X 轴 | Y 轴 | Z 轴 | 全轴 XYZ]`）+ `transform_dial`（24 齿棘轮微调轮）+ `fine_mode`（`0.1x 精调` 开关），彻底替代电脑上的 `G/R/S + X/Y/Z + 鼠标微移`；
     - **当前选中物体真实属性检查器（Inspector）**：
       - 选中 **`CAMERA`** 时：动态展开该相机的真实 `焦距 (mm)`、`景深开关 (DOF)`、`光圈 (f-stop)` 与 `锁定相机到视口`；
       - 选中 **`LIGHT`** 时：动态展开该灯光的真实 `功率 (Energy W)` 与 `柔光尺寸/半径`；
       - 选中带 **修改器 / 几何节点（Modifiers / Geometry Nodes）** 的物体时：自动提取前序核心修改器（如 `Subdivision` 细分级别、`Bevel` 倒角宽度/段数、`Array` 数量、`Solidify` 厚度，以及 Geometry Nodes 数值/布尔公开输入端口）生成实时滑块。
   - **`EDIT`（网格建模）模式**：
     - **`edit_select_mode`（`[顶点 Vert | 边 Edge | 面 Face]`）** 双向同步；
     - 高频非模态网格建模指令：**`挤出选区 (Extrude)`**、**`内插面 (Inset)`**、**`倒角 (Bevel)`**、**`细分 (Subdivide)`**、**`全选/取消`**、**`删除选中`**（基于 `bmesh` 非模态执行，绝不锁死鼠标光标）；
     - 同一套 24 齿轴向精密变换轮直接沿 `X / Y / Z / 法向 Normal` 精准移动、旋转或缩放当前选中的顶点/边/面。
   - **`SCULPT`（触屏/手写笔雕刻）模式**：
     - 常用雕刻笔刷秒切（`[绘制 Draw | 黏土条 Clay | 折痕 Crease | 抓移 Grab | 平滑 Smooth]`，兼容 Blender 4.2 与 5.x 笔刷资产系统）；
     - 笔刷半径（`px`）与笔刷力度滑块（兼容 `unified_paint_settings`）、`X 轴镜像对称`、`体素重构网格 (Voxel Remesh)`。
5. **第四区：动画时间轴、关键帧与工程交付**：
   - 24 齿逐帧时间轴飞梭拨盘（`timeline_dial`）、`打关键帧 (Insert Loc/Rot/Scale)`、`自动录帧 (Auto Keying)`、`重做 (Redo)`、`保存工程 (Save .blend)`、`渲染当前帧至剪贴板`（有相机走 `F12` 正式渲染，无相机自动走当前 3D 视口渲染，零场景污染）。

---

## 5. 验收矩阵（`SPP-01` – `SPP-10`）

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| `SPP-01` | `v0.1.37` / `v0.1.38` 严格跨版本兼容 | `RemoteDesktopStageStateSchema` 零字段变更；重握手租约期间未确认能力前零插件报文泄漏 |
| `SPP-02` | 零假特效与零破坏性接管 | 代码库零预置假场景/假相机/假灯光生成逻辑；激活 Blender 默认保留用户原工作区，不篡改任何既有物体位置或属性 |
| `SPP-03` | 开放双运行时与容错热重载 | 100% 磁盘 `<stateDir>/stage-plugins/<id>/plugin.json` 加载；支持 `80ms` 热重载与写错 JSON 后保存自动恢复 |
| `SPP-04` | 四大剪辑软件独立精准键位 | `jianying-cut`、`finalcut-pro`（`Option+[/]`）、`davinci-studio`（五页签）、`premiere-studio`（四工具）键位各自精准无串扰 |
| `SPP-05` | 飞梭保序与跨零手感 | `1 -> 2 -> 0` 松手必停于 `0x`；`+1 -> 0 -> -1` 快速跨零反向拉动精准落于 `-1x` |
| `SPP-06` | Blender 免中键 3D 视口导航 | `Orbit / Pan / Dolly` 在自由透视下直接平滑驱动 `RegionView3D`，三视图/透交/聚焦选中/相机视角切换无损准确 |
| `SPP-07` | Blender 多模式自适应工作流 | `OBJECT`（轴向变换轮 + 真实相机/灯光/修改器检查器）、`EDIT`（点边面 + 非模态挤出/内插/倒角/轴向微调）、`SCULPT`（笔刷/半径/力度/X对称）在 Blender 5.3 真机实测全通 |
| `SPP-08` | 原生 Undo/Redo 历史栈一致性 | 通过插件执行的物体变换、修改器调节与网格编辑均可通过 `Undo` / `Redo` 完整回退与重做 |
| `SPP-09` | 信任沙箱与子进程生命周期收口 | 目录同名校验、官方包全文件哈希核验、损坏台账 fail-closed、`EPIPE` 隔离与 `SIGTERM -> 500ms SIGKILL` 零残留 |
| `SPP-10` | 全平台真实编译与单测门禁 | `@orbis/protocol` + `@orbis/host`、iOS（`StageCoreTests` + `xcodebuild`）、Android（`StageCoreTest` + Release APK）全绿通过 |
