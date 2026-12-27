# ADR-0125：活瓷与灵墨——新拟物灵动化五项材质与物理动效规范（VITALITY-V1）

日期：2026-12-22

Status: accepted（实施与三端模拟器自动验证已完成；待用户真机安装验收）

关联：[设计规范 v1.4](../design/orbis-design-system.md)、[灵动新拟物交互实验场](../design/orbis-motion-lab.html)、[ADR-0042](0042-bounded-shadow-bitmaps.md)、[ADR-0046](0046-mobile-ui-stability-and-material.md)、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0058](0058-shared-interaction-motion.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0082](0082-ios-chat-screen-state-and-scheduling.md)、[ADR-0083](0083-feedback-levels-and-stale-replies.md)、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)、[ADR-0109](0109-unified-latch-switch-spec.md)、[ADR-0124](0124-unified-voice-input-workspace-alignment-and-optional-cloud-asr.md)。

## 背景与问题

按 [ADR-0070](0070-unified-design-and-interaction.md) 与设计规范 v1.3 落地统一四主题（雾蓝 `mist` / 灰绿 `sage` × 浅色 / 深色）后，全端界面达成了高度克制与视觉统一，但在真实高频交互中暴露出三个层面的“机械死板感”：

1. **静态石膏感与前后景深粘连**：成对柔影（左上 `highlight`、右下 `shade`）固定锁死在 45° 且缺少边缘折光细节，大面积纯色底板在高分屏上易呈现哑光石膏或数码塑料质感；同时脱离文档流的瞬态浮层（`F3 Notice` 短反馈、锚点菜单、远程桌面迷你悬浮编辑条）与底层卡片采用完全相同的不透明实心 `surface-base`，叠在密集文本上方时缺乏前后空间分离。
2. **无超调刹车曲线与原地硬切感**：`InteractionMotion` 中按压释放、分段与根标签选择几乎全部采用无超调三次贝塞尔（`cubic-bezier(0.2, 0, 0, 1)` 或 `ease-out`），且同级单选控件采用“旧项原地浮起、新项原地下沉”的静态深度交接，缺少物理动量传递与精密机械键帽回弹的触觉尾音。
3. **AI 活跃态与语音态生命感不足**：当远端 Agent 正在持续推理、并行调用工具，或用户正在按住/免提口述语音（[ADR-0124](0124-unified-voice-input-workspace-alignment-and-optional-cloud-asr.md)）时，界面仅靠 `6px` 实心点外一圈 `1100ms` 线性匀速细弧表达“正在工作”，感知过于冷淡机械；抽屉、草稿与多步轨迹展开时整块面板同帧位移，也带有明显的静态幻灯片切换感。

## 核心不变式（严禁突破的四条边界）

所有灵动化增强必须在以下四条硬约束内实施，任何违反下述边界的视觉特效一律禁止合入：

1. **一块底板与「彩色只上墨」铁律不变**：瓷白雾蓝浅色 / 深色双态（`docs/design/orbis-design-system.md` v1.5 已取消原雾蓝 / 灰绿四套主题要求，统一收敛为单一雾蓝材质明暗双态）的 `surface-base`、`surface-lift`、`surface-top` 色值与对比度下限保持不变；凹陷表面底色永远等于所在父表面（`insetBase == parentSurface`）；严禁引入大面积彩色渐变背景、霓虹外发光描边或装饰性多色徽章。
2. **几何零抖动与阅读锚点绝对稳定（ADR-0046 / ADR-0051 V01–V09）**：釉面微倒角、弹簧微过冲、滑移凹槽、内壁渗墨、微噪点与浮层磨砂全部限定在**绘制合成层**（阴影权重、`graphicsLayer` / `scaleEffect`、内侧遮罩与背景模糊），**绝不参与布局尺寸测量，不改变 `48` 最小命中热区、行高或聊天消息流阅读锚点**。
3. **有界柔影缓存与后台零算力守卫（ADR-0042 / ADR-0082 / ADR-0104）**：
   - Android 凸起与凹陷表面继续复用 `BlurMaskFilter` 有界柔影位图缓存，**严禁**对新拟物卡片阴影使用 `Modifier.blur`；背景模糊仅限少量独立瞬态浮层容器启用，API < 31 或低配设备平滑回退至高不透明釉边表面。
   - 桌面 Host 继续复用 `NeuSurface` 九宫格柔影图集与托盘隐藏卸载 `QQuickWindow` 机制，后台驻留零 GPU/UI 内存膨胀。
   - 所有连续动画（活跃凹槽流光、状态弧调速、语音声压采样）必须严格受页面可见性门控（iOS `orbisVisualActive` / `OrbisPausablePeriodicSchedule`，Android 生命周期与可见视口，Host 窗口激活态），被覆盖页或退后台时 **CPU / GPU 占用必须归零**。
4. **减少动态效果（Reduce Motion）完整无损降级**：系统开启“减少动态效果 / 移除动画”时，所有弹簧过冲、凹槽跨位滑移、18ms 错峰位移、指针追光视差与内壁流光旋转立即停用并直达终态，仅保留 `<= 160ms` 的颜色与深度不透明度交叉淡化；零算力的静态素瓷微噪点、1px 静态釉面微倒角与浮层静态磨砂材质保留。

## 决策：五项灵动化材质与物理动效搭配（VITALITY-01 ~ 05）

可交互基准样机与实时参数对照见 [`docs/design/orbis-motion-lab.html`](../design/orbis-motion-lab.html)，全量语义 Token 归入 [`docs/design/orbis-design-system.md`](../design/orbis-design-system.md) v1.4。

| Feature ID | 名称 | 核心机制与边界 | 适用组件范围 |
| --- | --- | --- | --- |
| `VITALITY-01` | 釉面微倒角与动态追光 | 顶层凸起表面 `1px` 135° 衰减釉面内高光 + 指针径向柔晕追光 / 移动端滚动微视差 | 最外层 `Surface(raised-md/lg)`、`SessionCard`、`AssistantCard`、`IconButton(disc-*)`、`ProviderDial` 外盘、Host 卡片 |
| `VITALITY-02` | 液态滑移凹槽与键帽微弹弹簧 | 轨道单选共享 `inset-sm` 压痕跨位滑移 + 松手释放二阶欠阻尼弹簧（`k = 420, ζ = 0.74`） | `TabBar`、`Segmented`、`SessionDraft` Agent 行、全端可按按钮与圆钮释放阶段 |
| `VITALITY-03` | 凹槽内壁呼吸渗墨与声压凹陷 | 仅在活跃运行/收音态向凹槽内阴影混入 `18%` 作用域身份色与 `1.5pt/dp` 非匀速呼吸内弧；语音 `RMS` 实时调制凹槽内影深度 | `Composer` 输入槽、同心语音胶囊、Scheme A 紧凑活动轨迹槽、`ProviderDial` 激活配额凹槽、`StatusDot` 工作绕行弧 |
| `VITALITY-04` | 18ms 涟漪微错峰与 40% 磁吸上膛 | 主动展开容器前 6 项 `18ms` 错峰上浮（总长 `<= 280ms`）；左滑关闭 `28%–40%` 磁吸阻尼与跨槛 `1.15×` 崩开锁定 | `SessionDrawer` 目录展开、`SessionDraft` 升起、展开态 `ToolGroup` / 思考轨迹行、`Menu`、`SessionCard` 左滑关闭 |
| `VITALITY-05` | 素瓷微噪点与磨砂玉漂浮层 | 根底板 `1.8%–2.2%` 预烘焙 `64×64` 单色微噪点消除塑料感与色带；瞬态浮层采用 `78% surface-top + 14px 模糊 + 1px 釉边` | 根级 `surface-base` 底板；浮层：`Notice`（F3/F4）、锚点 `Menu`、远程桌面悬浮迷你编辑条与 HUD 胶囊、聊天悬浮提醒钮 |

### 1. `VITALITY-01`：釉面微倒角与动态追光（Glazed Porcelain Rim & Specular Drift）

1. **1px 同心釉面微倒角（`specular-rim`）**：
   - 在具有外阴影的独立凸起表面（`raised-md`、`raised-lg` 及独立 `disc-*` 图标圆钮）内沿绘制 `1px`（高分屏 `0.5–1pt/dp`）圆角同心内高光环。
   - 渐变沿 `135°`（左上至右下）分布：`0%` 处为 `highlight`（不透明度 `rim-opacity = 0.82`，随主题 `highlightOpacity` 同比例缩放），`38%` 衰减至 `0.18`，`58%` 归零透明，`100%` 右下角补 `shade @ 0.24` 微暗倒角，使表面边缘呈现温润白瓷折光而非粉感石膏。
   - 卡片内部嵌套的平置明度台阶（`flat` 的 `surface-lift` / `surface-top`）、凹陷槽位（`inset-*`）及禁用控件**不绘制**外凸釉面亮边。
2. **指针追光与滚动微视差（`specular-spot`）**：
   - **桌面与指针设备（Host Qt/QML、iPadOS 指针、Relay 官网）**：鼠标悬停于可交互凸起卡片或按钮时，除基础明度响应外，在表面裁剪区内叠加跟随指针局部坐标 `(mx, my)` 的径向柔晕（半径 `spot-radius = 180px`，中心 `highlight @ 0.11` 平滑衰减至 `72%` 透明），消除整块平板突变的僵硬感。
   - **移动端滚动微视差**：纵向滚动 `SessionCard` 或会话卡片列表时，可根据卡片在视口内的归一化纵向位置将顶边釉面渐变角在 `135° ± 12°` 范围内纯数学微调（仅在绘制阶段读取既有滚动偏移，严禁触发视图树额外重组）。

### 2. `VITALITY-02`：液态滑移凹槽与键帽微过冲弹簧（Liquid Recess & Keycap Micro-Spring）

1. **共享凹槽压痕滑移（Sliding Recess）**：
   - 修订 v1.3 §9“不使用滑动色块”的原地沉浮限制：保持“不涂彩色背景块”，但将**`inset-sm` 同色凹槽压痕本身**作为具有连续物理身份的共享几何体。
   - 在 `TabBar`（底部/侧栏根标签）、`Segmented` 分段器及 `SessionDraft` Agent 选择行切换选中项时，由同一个 `inset-sm` 凹槽沿轨道以 `spring-keycap` 连续滑向新槽位（iOS `matchedGeometryEffect`、Android `LookaheadScope` / 共享偏移绘制、Qt/Web 轨道内共享凹陷滑块）。
   - 滑移途中可根据归一化水平瞬时速度施加至多 `6%` 的液态微拉伸（`scaleX = 1 + min(0.06, |v| * k_v)`），落定后恢复 `1.0`；新旧标签文字墨色与描线/实心图标同步在 `dur-state`（`160ms`）内交叉过渡。
2. **二阶微欠阻尼键帽回弹（`spring-keycap`）**：
   - **按下阶段（Press）**：保持极速响应（`dur-press = 80ms`，`ease-emphasized` 或临界阻尼弹簧），指针落下当帧立即下沉（`depth: +1 → -1`，字形缩至 `scale-press = 0.94`），无粘滞延迟；滚动或拖拽接管时立即取消下沉。
   - **释放阶段（Release）与滑槽落定**：由原无超调三次缓出升级为高刚度微欠阻尼二阶弹簧 **`spring-keycap`（`stiffness = 420, dampingRatio = 0.74`，iOS 等效 `response = 0.31, dampingFraction = 0.74`）**。
   - 松手浮起时，表面深度 `depth` 与字形缩放允许产生约 `3.5%` 的瞬态微过冲（`depth` 越过 `+1.0` 至 `+1.06`、字形 `0.94 → 1.018 → 1.0`）并在约 `220ms` 内干脆落定，模拟精密机械键帽回弹。业务点击回调仍在抬手当帧立即触发，绝不等待回弹动画。

### 3. `VITALITY-03`：凹槽内壁呼吸渗墨与实时声压凹陷（Agent Aura Well & Voice Pressure Well）

1. **运行态凹槽内壁渗墨（Agent Aura Well）**：
   - 严格保持凹槽填充色等于 `surface-base`。**仅当对象处于真实活跃工作态**（当前会话 Agent 正在推理/流式输出/执行工具，或供应商圆盘当前激活槽正在同步）时，在承载该活动的凹槽——包括会话 `Composer` 输入凹槽、Scheme A「思考与工具调用」折叠/展开轨迹外槽、`ProviderDial` 中心配额凹槽——启用两层克制的内壁生命感反馈：
     1. **着色内影混染**：在原有 `inset-md` / `inset-sm` 内阴影基础上，叠加一层向内扩散 `12–14pt/dp` 的作用域身份色柔影（混色浓度 `aura-tint-opacity = 0.18`，取当前会话 `agent-*` 色，会话外取 `accent`）。
     2. **内壁非匀速呼吸流光弧**：沿凹槽内缘 `1.5pt/dp` 环形遮罩绘制一段圆锥渐变流光（主峰 `scope-accent @ 0.68` 夹带细微 `highlight` 亮芯，其余区段透明），相位角按非匀速有机角速度 $\theta(t) = \omega_0 t + A\sin(\omega_1 t)$ 流转并配 `dur-aura = 2200ms` 呼吸明暗调制，呈现白瓷内壁底下温润透光质感。
   - **严苛静止归零原则**：连接正常但空闲、历史只读会话、普通静态表单输入框**一律不启用**内壁渗墨；回合结束、失败或用户点击停止后，渗墨与内弧在 `240ms` 内平滑收束归零。
   - **状态点工作绕行弧有机调速**：`StatusDot` 在 `syncing = true` 时的 `16px` 占位与 `6px` 实心点保持不变，外圈 `1.5px` 渐隐绕行弧由机械纯匀速 `1100ms linear` 升级为 `dur-orbit-organic = 1400ms` 的正弦加减速呼吸旋转（直掠快、过顶慢），消除呆板转圈感。
2. **语音录入实时声压凹陷（Voice Pressure Well）**：
   - 直接消费 [ADR-0124](0124-unified-voice-input-workspace-alignment-and-optional-cloud-asr.md) `VoiceInputController` 已输出的归一化实时麦克风音量包络 `rms ∈ [0, 1]`（零新增录音链路或权限请求）。
   - 在长按即说（Hold）或免提听写（Hands-Free）激活期间，`rms` 除驱动同心语音胶囊（`voice-input-status`）内等宽圆角声波柱高度外，同步实时调制语音胶囊/输入凹槽的内阴影权重与渗墨浓度（有效凹陷深度随人声在 `-0.85 ~ -1.20` 之间弹性起伏，内阴影渗墨浓度在 `12% ~ 26%` 之间随声压呼吸），实现“开口即有物理声压反馈”。

### 4. `VITALITY-04`：18ms 涟漪微错峰与 40% 门槛磁吸上膛（Micro-Stagger & Magnetic Detent）

1. **18ms 琴键式涟漪微错峰（`dur-stagger-step = 18ms`）**：
   - 仅在**用户显式触发容器展开或切入面板**时生效：打开工作目录抽屉 `SessionDrawer`、点击 `+` 升起新建会话草稿 `SessionDraft`、在聊天页点击展开 Scheme A 多步思考与工具轨迹明细（`ToolGroup`）、打开锚点 `Menu` 或底部面板 `ChoiceList`。
   - 容器内前 `6` 个可见子项按索引 $i \in [0, 5]$ 延迟 $i \times 18\text{ms}$（第 6 项起延迟封顶为 `90ms`）依次播放轻盈浮起（`translateY: +6pt/dp → 0`，`opacity: 0 → 1`，曲线采用 `spring-keycap`，单子项时长 `240ms`，整组总长不超过 `280ms`）。
   - **禁止滥用边界**：App 启动首屏渲染缓存会话卡、进入聊天页挂载既有历史消息流、流式文本逐字追加及分页上拉加载历史时，**严禁**对列表行施加错峰入场，确保首帧直出与阅读零干扰。
2. **40% 左滑关闭磁吸阻尼与崩开上膛（Magnetic Detent Latch）**：
   - 细化 `SessionCard`（及工作台可关闭会话卡）左滑关闭手势（`M10 / SC01 / SC59`）在门槛附近的物理层次：
     - `0% ~ 28%`：1:1 跟手平移，底层凹槽右侧 `disc-xs` 凹座外圈 `2px` 进度环线性填充。
     - `28% ~ 40%`（临槛磁吸区）：平移系数收紧至 `0.92`，营造扣动扳机前的蓄力感。
     - 跨过 `40%` 门槛瞬间（上膛点）：底层 `disc-xs` 由 `inset-sm` 凹座瞬时浮起为 `raised-sm` 凸钮，并以 `spring-pop` 弹跳至 **`scale-latch = 1.15`** 后落回 `1.0`，图标、进度环与提示词在 `160ms` 内切换为 `danger`「松手关闭」，同时触发一次确认触觉。
     - `> 40%`：维持 `0.42` 橡皮筋过拉阻尼；回拖至 `< 40%` 立即解除上膛并退回凹座，未上膛松手以 `spring-keycap` 弹回原位。

### 5. `VITALITY-05`：素瓷微噪点肌理与磨砂玉漂浮层（Ceramic Micro-Grain & Frosted Jade Floaters）

1. **根底板静态素瓷微噪点（`opacity-grain`）**：
   - 各端在应用启动时于内存中一次性生成（或打包静态常量）一张 `64×64` 无缝平铺单色高频微噪点贴图（预乘 RGBA 须严格满足 `R, G, B <= A`），平铺于根级容器**顶层非交互合成层**（覆盖各子页面不透明 `surface-base` 背景之上，避免被子页面背景遮挡）：浅色主题不透明度 **`0.018`（1.8%）**，深色主题 **`0.022`（2.2%）**。
   - 该层完全静态、不随滚动重绘，且必须显式关闭命中测试与无障碍暴露（`isUserInteractionEnabled = false` / `allowsHitTesting(false)` / `accessibilityElementsHidden = true` / `enabled: false`），既彻底消除柔影边缘在 8-bit 屏幕上的色带断层（Banding）与塑料感，又不影响手势穿透或向无障碍树注入装饰图片节点。
2. **瞬态漂浮层半透磨砂玉混搭（Frosted Jade Floaters）**：
   - 建立**「底板厚实白瓷 × 浮层通透磨砂玉」**的双材质景深法则：
     - **适用对象（非模态空间悬浮层）**：`F3 Notice` 底部短反馈、`F4` 顶部连接横幅、行级锚点菜单 `Menu`、聊天视口悬浮的「回到最新」与「最近提问提醒」胶囊、远程桌面与零键盘编辑套件的**迷你悬浮编辑条（`[ ← | → | ⌫ | ↵ | × ]`）及 HUD 悬浮胶囊**、桌面端顶栏账号切换浮层菜单。
     - **光学配方与外轮廓阴影挖空守卫（Exterior Shadow Clip-Out）**：填充 `surface-top`（不透明度 **`frost-surface-opacity = 0.78`**，深色 `0.82`）+ 背景实时磨砂模糊（半径 **`frost-blur = 14pt/dp`**，饱和度增益 `1.15`）+ `1px` 顶边高光内描边（`highlight @ 0.65` 与 `hairline` 混合）+ 柔和带色投影（`shade @ 0.42`，延续 `S67` 弹层投影约束）。复用有界柔影位图缓存（如 Android `ShadowPatchCache`）绘制外投影时，**必须通过 `ClipOp.Difference` 将浮层圆角轮廓内部区域完全挖空（`exteriorClipOut = true`）**，严禁让实心底影黑芯垫在半透表面下方导致浅色磨砂浮层透底发灰。
     - **可读性与平台降级守卫**：承载多行配置与不可撤销决定的模态 `Dialog` 与 `Sheet` 面板主体保持高不透明底板（`>= 0.94` 或实心 `surface-base`），确保正文对背景对比度恒 `>= 7.0:1`。在不支持实时背景模糊的系统（如 Android 11 及以下）自动降级为高不透明釉边表面 + 外轮廓裁切投影，无需分支业务代码。

## 跨端落地映射与验证入口

### 1. 代码落地入口

- **iOS（SwiftUI）**：
  - `ios/Orbis/Orbis/MotionGeometry.swift`、`ios/Orbis/Tests/MotionGeometryTests.swift`：`VitalityGeometry` 集中定义跨端对齐的釉边、键帽弹簧、有机绕行相位角、语音声压调制、`18ms` 错峰封顶与素瓷噪点/磨砂透明度参数及单测。
  - `ios/Orbis/Orbis/OrbisDesign.swift`：`NeuDepthSurface`（`AnimatableModifier`）以恒定节点 + 连续不透明度门控叠加 `135°` 衰减釉面微倒角（避免按压跨越零深度时产生 `_ConditionalContent` 结构重组）；新增预乘合规 `UIColor(patternImage:)` 硬件平铺 `.orbisCeramicGrain()`、`.orbisFrostedFloater()`、`.orbisAgentAuraWell(active:tint:voiceLevel:radius:)` 与 `.orbisMicroStagger(index:)`（绑定 `\.orbisVisualActive` 与 `\.orbisReduceMotion`）。
  - `ios/Orbis/Orbis/InteractionMotion.swift`：`glyphRelease`、根标签滑槽与 `CardCloseReveal` 升级为 `springKeycap`（`response: 0.31, dampingFraction: 0.74`）及 `1.15×` 上膛弹跳。
  - `ios/Orbis/Orbis/ContentView.swift`、`ChatMessageRow.swift`、`ChatComposerView.swift`、`OrbisBotViews.swift`、`ChatMarkdownView.swift`：根级置顶非交互素瓷微噪点、底部根标签 `matchedGeometryEffect` 共享凹槽滑移、`OrbisStatusDot` 有机调速绕行弧、Scheme A 轨迹槽呼吸渗墨与 `18ms` 错峰展开、输入框运行/收音态内壁渗墨，以及工作台卡片长按多选手势消歧与未溢出短代码块放行横向翻页。
- **Android（Jetpack Compose）**：
  - `android/app/src/main/java/com/orbising/orbis/OrbisTokens.kt`、`InteractionMotion.kt`、`Neumorph.kt`：集中声明 `VitalityTokens`、`keycapSpring()`、`organicOrbitDegrees()`、`organicAuraDegrees()`；`Modifier.neumorphShadows` 支持 `exteriorClipOut` 外轮廓裁切；新增 `Modifier.orbisGlazeRim`、`Modifier.orbisAgentAuraWell`、`Modifier.orbisMicroStagger`、`Modifier.orbisCeramicGrainOverlay`（静态 `64×64` `ImageShader`）及 `OrbisFrostedFloaterSurface`。
  - `HomeTabs.kt`、`HomeSwipeClose.kt`、`NeumorphStatusDot.kt`、`MotionMenu.kt`、`MainActivity.kt`：底部根标签共享凹槽平滑滑移、左滑 `40%` 门槛 `1.15×` 崩开上膛、状态点 `1400ms` 有机绕行弧、锚点菜单与 `FeedbackNoticeCard` 磨砂玉材质、聊天输入框与 Scheme A 轨迹槽内壁渗墨及 `18ms` 错峰展开。
- **桌面 Host（Qt 6.8 / QML）**：
  - `packages/windows-host/src/qml/Theme.qml`、`Surface.qml`、`StatusDot.qml`、`ActionButton.qml`、`Main.qml`（保持 C++ `NeuSurface.h/.cpp` 九宫格柔影图集零改动）：`Theme.qml` 补齐 `VITALITY-01`–`05` 语义 Token 与确定性 `64×64` 单色 PNG `ceramicGrainDataUri`；`Surface.qml` 按需 `Loader` 绘制 `1px` `135°` 釉边、`180px` 指针径向柔晕追光、运行态 `activeAura` 内壁呼吸渗墨与 `frostedFloater` 半透浮层；`Main.qml` 接入顶层 `Image.Tile` 素瓷噪点、侧栏 `sidebarSlidingRecess` `OutBack` 物理微过冲滑槽、Bot 聚光按钮运行态渗墨与顶栏账号浮层菜单。
- **设计系统与交互基准**：
  - `docs/design/orbis-design-system.md`（v1.4）与可交互基准实验场 `docs/design/orbis-motion-lab.html`。

### 2. 验证与回归门禁

- **跨端单测与几何阅读锚点零回归**：
  - iOS：`MotionGeometryTests`（62/62）与 `OrbisUITests`（含新增全页面×四主题×实时动效与噪点像素校验 `testAdr0125VitalityPagesAndLiveMotions`，以及 `testToolDisclosureAnimatesReplyLayoutContinuously`、`testWorkbenchSwipeReboundConfirmationAndPaging`、`testWorkbenchMixedSelectionCancelAndCommit`）。
  - Android：`InteractionMotionTest` 单测与 API 35 模拟器 `Adr0125VitalityInstrumentedTest`、`HomeTabsInstrumentedTest`、`ChatActivityTraceInstrumentedTest`、`FeedbackPositionInstrumentedTest`，验证滑槽中途帧、运行态内壁流光旋转与内腹零漂移、`18ms` 错峰 `0.0px` 阅读锚点偏移、`1.15×` 上膛弹跳与磨砂浮层透景亮度。
  - Desktop Host：`neu-surface`、`action-button`（51/51 变体）、`motion-text`、`overview-row-hover`、`orbis-bot-desktop` 等 CTest 套件与 `orbisMotionEnabled = true` 10 页面×4 主题实时逐帧探针零 QML 告警通过。
- **减少动画与后台休眠门禁**：运行 `InteractionReducedMotionInstrumentedTest` 及 iOS `--preview-reduce-motion` 验证开启减少动画后过冲/滑移/错峰/旋转全部归零；被覆盖页或窗口隐藏时连续动画帧率为 `0`，Host 托盘隐藏状态内存满足 ADR-0104 基线。
