# ADR-0109：全端切换开关统一规范（Host Agent 机械门栓胶囊开关）

日期：2026-12-09

Status: accepted

关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0070](0070-unified-design-and-interaction.md)。

## 背景

此前桌面端、移动端同时存在多种开关形态：Host Agent 页使用机械门栓式胶囊开关（`AgentLatch.qml`），而移动端设置页及 Host 表单区域沿用了圆角方块滑块（旧 `Switch` / `SoftSwitch`）甚至系统原生开关，导致同品牌产品在基础交互控件上出现明显割裂。

## 决策

全端（macOS / Windows Host、Android、iOS、Web）**所有切换开关（Toggle / Switch）必须统一采用 Host Agent 页的机械门栓式胶囊开关（Latch Switch）**，以 `packages/windows-host/src/qml/AgentLatch.qml` 为唯一视觉与交互基准。

### 1. 禁止事项

- 禁止在任何页面使用系统原生开关（Material `Switch`、iOS `UISwitch`、`ToggleStyle.switch`）。
- 禁止使用圆角方块滑块或无靶环的普通胶囊开关（Host 现有旧 `SoftSwitch` 逐步迁移至本规范）。
- 禁止用整体 `opacity` 衰减表达禁用态；禁用态必须去阴影并保留 `1px` `hairline` 轮廓。
- 禁止用「是否开启」文字标签（如滑块外侧强行拼“开/关”）破坏轨道比例；读屏语义通过无障碍属性播报。

### 2. 视觉结构（三层叠加）

1. **凹陷胶囊轨道（Inset Pill Track）**
   - 形状：全圆角胶囊（`cornerRadius = height / 2`）。
   - 材质：同底板色（`surfaceBase`），内凹柔影（`inset: true`，`shadowScale: 0.4`），轨道内边距 `3`。
   - 禁用态：去内阴影，保留 `1px` `hairline` 描边。
2. **右侧靶环 / 卡槽（Target Socket Ring）**
   - 位置：固定于开启侧（右侧）滑块停止圆心（`x = trackWidth - boltSize / 2 - 3 - socketSize / 2`，垂直居中）。
   - 形状：空心正圆，`diameter = boltSize - 4`，`fill = transparent`。
   - 描边：关闭态 `1px hairline`；开启态 `1.5px tint`（默认 `accent`，支持按 Agent 或语义覆写 `tint`）；失败态 `1.5px danger`。
3. **圆形凸起滑块（Circular Bolt Knob）+ 中心指示点（Center Dot）**
   - 滑块外框：`boltSize × boltSize`，在轨道内水平移动，左右留白各 `3`（`x = 3 + (trackWidth - boltSize - 6) * position`）。
   - 圆形面板：`knobFaceSize = boltSize - 2`，正圆，填充 `surfaceBase`，描边 `1px hairline`。
   - 方向性浮雕高光与投影（位于面板之下、同为 `knobFaceSize` 正圆）：
     - 高光：`highlight`，偏移 `(-2, -2)`，启用态不透明度 `0.90`，禁用态 `0.50`。
     - 暗影：`shade`，偏移 `(+2, +2)`，启用态不透明度 `0.78`，禁用态 `0.42`。
     - 按下反馈（Pressed）：高光与暗影偏移方向反转（高光 `(+2, +2)`、暗影 `(-2, -2)`），呈现物理下压触感。
   - 中心指示点：固定 `6 × 6` 正圆，居中于滑块面板；开启且启用态为 `tint`（默认 `accent`），关闭或禁用态为 `inkFaint`。

### 3. 两档尺寸规格

所有尺寸以逻辑像素（Desktop `px` / Android `dp` / iOS `pt`）定义：

| 参数 | 标准档（Default / Row） | 大号档（Detail / Hero，`large: true`） |
| --- | --- | --- |
| 轨道尺寸（`W × H`） | `60 × 30` | `76 × 38` |
| 轨道圆角 | `15`（全胶囊） | `19`（全胶囊） |
| 轨道内边距 | `3` | `3` |
| 滑块外框 `boltSize` | `24` | `30` |
| 滑块面板 `knobFaceSize` | `22` | `28` |
| 右侧靶环 `socketSize` | `20` | `26` |
| 中心指示点 `dotSize` | `6` | `6` |
| 水平滑动行程 | `30`（`x: 3 ↔ 33`） | `40`（`x: 3 ↔ 43`） |
| 移动端最小命中热区 | `60 × 48`（居中包裹轨道） | `76 × 48`（居中包裹轨道） |

- **标准档**用于设置行、列表行、表单项、卡片右上角开关。
- **大号档**仅用于详情页主标题栏的主启停开关（如 Host Agent 详情页顶部开关）。

### 4. 状态、交互与动效

- **标准二态切换**：
  - 关态 `position = 0`（左停靠），开态 `position = 1`（右停靠，与靶环同心对齐）。
  - 滑动曲线：`260ms`、`OutCubic`（`cubic-bezier(0.33, 1, 0.68, 1)`）。
  - 开启减弱动态效果（`reduceMotion`）时取消位移动画，瞬时切换至目标位置。
- **可选异步 / 排队态**（需等待后端回执的场景，如 Host Agent 启停）：
  - 滑块停在中间位置（开启中 `position = 0.66`，关闭中 `position = 0.33`）。
  - 滑块面板与中心点隐藏，替换为 `1.5px accent` 圆形进度弧：待确认态为单段缺口弧持续旋转；已排队态为 8 段均匀虚线环。
  - 操作失败时靶环切换为 `1.5px danger`，并在开启动效时执行水平回弹抖动（`x: 0 → -3 → +2 → 0`，`55ms / 55ms / 70ms`）。
- **桌面端悬停磁性预提示（Hover Nudge）**：
  - 仅在桌面指针悬停且启用、非异步态时触发：滑块向目标侧轻推 `±5px`（关态 `+5`，开态 `-5`）；移动端触控不触发。

### 5. 无障碍要求

- 语义角色固定为 Switch / Toggle，状态播报「开 / 关」（异步场景播报「待确认 / 已排队」）。
- 键盘聚焦时在轨道外围绘制统一焦点环（`focus-halo`），不改变控件尺寸。

## 跨端实现入口

- **Host（Qt / QML）**：`packages/windows-host/src/qml/AgentLatch.qml`（基准实现）。
- **Android（Jetpack Compose）**：`android/app/src/main/java/com/orbising/orbis/Neumorph.kt` 中的 `NeumorphSwitch`。
- **iOS（SwiftUI）**：`ios/Orbis/Orbis/OrbisDesign.swift` 中的 `NeuToggleStyle`、`NeuCompactToggleStyle` 与共享轨道 `neuSwitchTrack`。
- **设计系统总文档**：`docs/design/orbis-design-system.md` §11.3 `Switch`。
