# ADR-0138：移动端云纹与动效交接

日期：2026-12-26 · 状态：accepted（设计决策；实施、验证和验收分别记录）

承接 [ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0058](0058-shared-interaction-motion.md)、[ADR-0125](0125-tactile-porcelain-and-living-ink-vitality.md) 和本地云起交互稿 `docs/design/orbis-cloud-rhythm.html`。适用于 iOS、Android。沿用 M01–M29 与 VITALITY 的业务边界，以下 PW 编号标识本轮新增场景。

## 原因与选择

旧版的每个反馈独立起落：转盘启用的 170ms 内可能有两套铭牌，运行卡片的金线同相、结束时从头起笔；聊天中输入槽、工具、正文争夺视线。解决方法是让动作相互交接，而非叠加一套通用动画。

瓷面负责受力和落位，墨色负责真实状态，风是装饰。保留暖冷主题、圆角、成对柔影、浮雕、盘面暗纹；不以扁平淡化取代凹凸。手指下的物体先响应，视线跟随一次主动作，其余反馈退为静态。不可用装饰推断成功、触发业务、延迟消息、移动触控区域或改变阅读锚点。绘制限定在原控件内或独立非交互覆盖层。跨端共用云纹、相位及节奏参数来自 [shared/cloud-rhythm.json](../../shared/cloud-rhythm.json)，由 `scripts/generate-cloud-rhythm.py` 生成。

## 第一轮：一阵风与一个焦点

| 场景 | 决策及验收条件 |
|---|---|
| PW01 铭牌 | 同一时刻只绘制一套主信息。启用时以现有插销归位为分界，旧铭牌先退，新配置沿刻度方向短距显现。拖动、冲突、断线、换 Agent 和减少动态效果不补演成功。保持双圈、轴心、阈值、插销行程、键盘和确认链不变。 |
| PW02 风场 | 宽幅背景云纹与凹槽内云纹采用双层错峰、从左到右单向漂移与轻微纯纵向波动，不左右来回摆动；滚动暂停后恢复续接相位不跳变；在能观察原生滚动阶段的页面、选择模式或离开聊天底部阅读时收弱。运行卡角花保持云体静止，仅由三层渐细金线单向划过与三组错峰原地闪烁金点表达运行态，并按稳定会话身份错开相位；不为静止卡增加时钟。下拉刷新时云饰分层形变，金圆保持正圆微浮并在接近阈值时出现光环，云尾稍迟回位；转盘内外云锦随对应拨盘轻转。 |
| PW03 收笔 | 仅前台可见的同一会话由运行转正常空闲时，在当前金线位置接笔，向云头渐短收尽。错误、待确认、多选、换卡、后台恢复不补播。真实状态立即更新。 |
| PW04 对话接力 | 录音时仅语音槽响应声压，由平滑语音包络连续驱动单向云纹流速与起伏幅度，不做整块上下弹跳；待审批或正文流出时，工具槽与输入槽都退静。没有正文流出时，可见的运行工具接手；仅等待时让输入槽流动。凹槽边缘高光取消四周绕圈光效，改为沿底边及下圆角从左到右掠过的边缘高光（输入框空闲聚焦时轻掠一次），非主角保留状态色和瓷面。工具及录音结束平顺退墨。 |

## 第二轮：高频操作

| 场景 | 决策及验收条件 |
|---|---|
| PW05 发送 | 替换 M17 先水平再竖直的分段减速，用一条浅弧连续飞向目标；收拢随行，右下角落点固定，舒展至真实消息全高。短行轻、长文稳；连续发送简化飞行。复用原目标登记、排队、取消、不可见和键盘变更的降级。 |
| PW06 草稿与正文 | 开槽、升起和内容出现部分重叠，原生焦点不等装饰尾帧；首发保留形变。实时回复首次到达与连续追高分开，密集增长缩短追赶时间，手动折叠、历史插入与阅读位置不受影响。 |
| PW07 页面 | 沿已有页面/目录滑动边缘加窄釉线和柔影，拖动、取消、落位同步。保持系统返回、抽屉、首发裁切及整页转场的方向和位移，不缩放正文。 |
| PW08 卡扣 | 60×30 开关、24 滑块、3↔33 端点、260ms 和命中区不变。靠按压反光、靶环及末段影深坐实，不越界。左滑关闭保留磁吸、进度与触觉，收小阈值弹跳。 |

## 第三轮：减少重复强调

| 场景 | 决策及验收条件 |
|---|---|
| PW09 选择与浮层 | 多选优先点中项、附近标记短错峰；不重放滚入项。抽屉、选择面板把手、菜单和审批用同一套有限位移、阴影和回位。工具展开维持自然高度，减少条目弹跳。审批优先于通用短反馈，不改变提示内容、存续或点击。 |
| PW10 小反馈 | 回到最新、复制、下载强调落点，不做大缩放；下载仅表示请求发出。工作区收藏保留快捷栏定位，收敛星标旋转和放大。配额线柔和到位，加载骨架改慢而弱；明暗切换让云纹与瓷面共同过渡。 |
| PW11 次级场景 | Bot 状态弧与常规状态同节奏，动头像与状态避免重复强调；远程桌面仅调整浮动工具层，不改变远程画面、手势或时序。 |

## 约束与验证

减少动态效果时保留静态材质、文字、状态及操作，不播放新增飞行、相位错峰和弹跳。被覆盖与退后台停用可见页的装饰时钟；恢复直接取当前状态。不得在主线程做 I/O、逐帧解析、全列表遍历或位图重建。保留系统键盘与原生滚动时序，避免额外测量。未采用整卡英雄转场、全屏粒子、无限扫光或固定延迟猜测业务完成。

## 实现与验证入口

| 关注点 | 落点 | 回归依据 |
|---|---|---|
| PW01 | `ProviderDialScreen.kt`、`StatusViews.swift` 以同一个点亮状态决定哪套铭牌可见。 | `ProviderDialInstrumentedTest` 的 `enablingNeverPaintsTheNameplateAndProfileTogether` 逐帧检查启用；拖销、换 Agent、互斥确认沿用该类原有场景。 |
| PW02–04 | 两端 `CloudRhythm` 在绘制层采样；`PorcelainMotion` 以稳定会话标识错峰，收笔时锁定起点。`ChatPresentationWorker` / `ChatTranscript` 提供运行事实，`ChatInk` / `ChatVisualActivity` 决定此刻哪个槽可以流动。 | `InteractionMotionTest`、`MotionGeometryTests`、`ChatPresentationWorkerTest`；`HomeMaterialInstrumentedTest` 检查收笔只出现一次。 |
| PW05–06 | `InteractionMotion.kt` / `MotionGeometry.swift` 计算运动帧；消息层继续管理登记、接续与取消。`SessionDraft.kt` / `SessionViews.swift` 让升起与请求焦点重叠。 | `ReplyCardMotionTest` / `ReplyCardMotionTests`、`InteractionMotionInstrumentedTest`、`OrbisUITests` 的 `testSendFlight…`。 |
| PW07–11 | `Neumorph.kt` / `OrbisDesign.swift` 复用瓷面与受力反馈。`SwipeBack.kt` / `PageNavigation.swift` 只绘制滑动边缘；目录常驻时不加釉线。Bot 和远程桌面复用原可见性与时序。 | `InteractionReducedMotionInstrumentedTest`、`CopyFeedbackInstrumentedTest`、`FeedbackPositionInstrumentedTest` 与 `OrbisUITests` 的首页多选、滑动、配额和返回场景。 |

共享资产用 `python3 scripts/generate-cloud-rhythm.py --check` 校验。构建和测试记录放在任务工作树的 `.artifacts/wind/`。以上是验证入口，不代表各场景已经通过设备验收。
