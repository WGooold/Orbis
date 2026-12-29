# ADR-0152：远程桌面与 Stage 原生模式屏幕二维码本地识别（On-Screen QR Recognition）

- 日期：2026-12-29
- 状态：Accepted
- 关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0125](0125-tactile-porcelain-and-living-ink-vitality.md)、[ADR-0139](0139-orbis-stage-core-architecture.md)
- 演进关系：与既有物理相机外设 **「扫码输入」**（`现实世界 → 电脑光标`）互补，在移动端（iOS 与 Android）纯本地补齐反向链路 **「识别屏幕码」**（`电脑屏幕画面 → 手机本地打开 / 存图相册识码 / 系统分享 / 复制`），零协议改动兼容已发版 `v0.1.37` Host。

---

## Context

在移动端通过 Orbis 远程桌面或 Stage 原生模式操作远端电脑时，桌面应用与浏览器频繁弹出二维码（账号扫码登录、网页链接、2FA `otpauth://` 动态口令绑定、跨端授权、支付码或小程序/异形码）。由于用户正使用当前这部手机观看远端画面，无法用本机实体摄像头拍摄自己的手机屏幕；既有「全屏截图 → 手动裁剪 → 切应用选相册」流程步骤繁琐，且全屏截图中二维码占比过小、周围桌面干扰元素多或受 H.264 块效应影响，第三方应用的相册识码极易失败。

同时，真实世界中的桌面二维码在移动端落地上存在四类本质差异：

1. **标准链接与系统协议码**（`https://`、`http://`、`otpauth://`、自定义 `scheme://`、Universal Link / App Link）：可直接在本机通过系统路由打开对应原生应用、密码管理器或浏览器，但普通浏览器跳转常卡在网页中间页，需优先尝试非浏览器原生应用直拉。
2. **锁定自家扫码器的封闭生态码**：部分第三方应用的桌面登录码或支付码在服务端校验扫码入口，外部 URL 唤起会被拒绝，物理上只能向其扫码器提供二维码图片（通过系统图片分享面板或系统相册首图选取），且部分码含中心图案校验，盲目重绘纯黑白标准码可能破坏视觉特征。
3. **非标准点阵与异形码**（如放射状圆形小程序码、自定义点阵码，或弱网低清画面下过小的二维码）：系统标准 QR 解码器无法解出文本，若直接报错终止将导致死胡同。
4. **同屏多码并存**：登录弹窗旁常同时展示“下载客户端”或“关注服务号”二维码，需支持按用户当前缩放视野自然收窄，并在同屏检出多码时允许点选目标。

---

## Decision

采用**纯移动端本地帧提取、视野优先（Viewport-First）、原图白边增强与统一三动作结果卡**的极简架构，不新增任何 Host/Relay 协议字段、不引入后台相册定时清理状态机、不硬编码任何单一第三方厂商私有规则：

### 1. 零协议、全离线本地当前视野取图

1. **全权限态与全网络态可用**：
   - 只读消费客户端本地已解码的远端画面帧，不向 Host 发送任何控制事件或 RPC；在 **仅查看模式（`controlEnabled == false`）** 下完整可用，且 `100%` 兼容已发版 `v0.1.37` Host（[ADR-0064](0064-protocol-compatibility.md)）。
   - **iOS**：优先读取 `RemoteDesktopController.latestFrameImage`（JPEG 模式），或从 `latestDisplaySampleBuffer` 的 `CVPixelBuffer` 经 `CIContext` 提取完整解码分辨率 `CGImage`，通过系统原生 `Vision`（`VNDetectBarcodesRequest`，`.qr`，将左下角原点 `boundingBox` 转换为左上角原点归一化坐标）离线识别。
   - **Android**：JPEG 模式读取 `jpegFrame` 软件位图；H.264 模式按当前流原始分辨率（上限 `2560px` 等比封顶）调用 `TextureView.getBitmap(targetW, targetH)` 直接从 `SurfaceTexture` 采样高清纹理，交由随 APK 内置打包的 `com.google.mlkit:barcode-scanning` 离线识别（无需 GMS 服务）。

2. **当前手机可视区域（Visible Viewport）优先裁剪**：
   - 根据画布容器尺寸 `containerSize`、拟合视频矩形 `videoRect` / `fitRect`、当前双指缩放倍率 `scale` 与平移偏移 `(translationX, translationY + imePanY)`，反算当前手机屏幕可见区域对应的帧归一化裁剪框 `[uMin, vMin, uMax, vMax] ∈ [0, 1]^4`：
     $$content = center + \frac{viewPoint - center - translation}{scale}, \quad u = \operatorname{clamp}\left(\frac{content_x - rect_{minX}}{rect_w}, 0, 1\right)$$
   - 仅对裁剪出的当前可见视野位图执行识别：用户未缩放时等价于扫整屏；用户双指放大对准目标码时天然剔除屏幕其余区域的无关二维码并提升有效像素密度。

### 2. 三路确定性分流（零死胡同）

| 当前视野检出结果 | 客户端交互响应 |
| --- | --- |
| **命中 1 个标准二维码** | 直接弹出**统一结果卡**（展示原图白边增强码图 + 识别文本 + 操作按钮）。 |
| **命中 2 个及以上二维码** | 弹出冻结当前视野的**多码点选浮层**，在各二维码精确归一化包围盒处绘制高亮描边与序号角标；点击任一框进入对应结果卡（支持一键返回重选）。 |
| **命中 0 个标准二维码**（异形/圆形码或过小模糊） | 不报错阻断，直接以**当前视野画面截图**进入结果卡兜底态，提示可双指放大对准后直接存相册或分享图片至目标应用扫码识别。 |

### 3. 原图特征保留 + 标准白边（Quiet Zone）增强裁切

对检出的每个二维码包围盒，在原视野位图上向外扩展 `4%` 边缘保护裕量（防止紧贴定位图案裁切），完整保留原始像素（含中心图标与色彩特征）；若裁切边长低于 `512px` 则高清插值放大至 `640px`，居中绘制在四周留有 `12%` 纯白静区（`#FFFFFF` Quiet Zone）的画布上，彻底消除桌面背景杂波对第三方应用相册识码的干扰。

### 4. 统一结果卡与原生应用优先打开策略

结果卡采用紧凑的「上码图、中文本、下三键」布局：

1. **打开**（仅当识别文本具备合法 URI Scheme 且非纯文本时展示，如 `https://`、`http://`、`otpauth://` 及各类应用协议）：
   - **Android**：对 `http`/`https` 链接优先发送携带 `Intent.FLAG_ACTIVITY_REQUIRE_NON_BROWSER`（API 30+）的 `ACTION_VIEW` Intent，若本机已安装声明该域名 App Link 的原生应用则跳过浏览器一步直达；捕获 `ActivityNotFoundException` 后平滑回退常规 `ACTION_VIEW`。
   - **iOS**：对 `http`/`https` 链接优先调用 `UIApplication.shared.open(url, options: [.universalLinksOnly: true])`，命中 Universal Link 时直接拉起原生应用，未命中则在回调中无缝回退常规 `UIApplication.shared.open(url)`；其余自定义协议直接调用 `open(url)`。
2. **存相册 / 分享**：
   - **存相册**：iOS 写入系统相册（补齐 `Info.plist` 多语种 `NSPhotoLibraryAddUsageDescription` 权限声明）；Android 经 `MediaStore.Images.Media`（`Pictures/Orbis`，`IS_PENDING` 原子提交）免存储权限写入相册首图，供封闭应用「扫一扫 → 相册」秒选。
   - **分享**：写入应用临时缓存目录后拉起系统原生分享面板（iOS `UIActivityViewController`、Android `FileProvider` + `Intent.ACTION_SEND` `image/png`），直传支持图片识码或转发的应用。
3. **复制**：一键写入本机系统剪贴板并给出轻触觉与提示反馈。

### 5. 双端一致入口

在 **Stage 原生模式**（更多面板工具行，独立于 `controlEnabled` 门控）与 **经典远程桌面模式**（iOS 剪贴板/文件工具菜单 `fileInputMenuItems`、Android 剪贴板与文件输入抽屉）同步提供 **「识别屏幕码」** 入口，图标与实体相机「扫码输入」明确区分。

---

## 交互真值表

| 场景 | `controlEnabled` | 视野检出数 | 图像产出 | 可用操作 |
| --- | --- | --- | --- | --- |
| 普通网页 / 文档链接（`https://...`） | `true` / `false` | `1` | 原图裁切 + `12%` 白边 | **打开** / **存相册** / **分享** / **复制** |
| App Link / Universal Link / `otpauth://` | `true` / `false` | `1` | 原图裁切 + `12%` 白边 | **打开**（原生 App 优先直拉）/ **存相册** / **分享** / **复制** |
| 封闭应用专属登录码 / 支付码 | `true` / `false` | `1` | 原图裁切 + `12%` 白边 | **存相册**（相册首图秒选）/ **分享** / **复制**（若为 URL 亦含打开） |
| 纯文本 / 密钥 / Wi-Fi 配置串 | `true` / `false` | `1` | 原图裁切 + `12%` 白边 | **存相册** / **分享** / **复制** |
| 登录框与下载码同屏并存 | `true` / `false` | `>= 2` | 冻结视野高亮多框点选 | 点选目标框后进入上述结果卡（可返回重选） |
| 圆形小程序码 / 私有异形码 | `true` / `false` | `0` | 当前缩放视野原图 + 白边 | **存相册** / **分享** |

---

## 代码指针（实施范围）

- **多语种词条**：`localization/mobile.json`、`ios/Orbis/Orbis/LocalizationCatalog.swift`、`android/app/src/main/java/com/orbising/orbis/LocalizationCatalog.kt`、`ios/Orbis/Orbis/Info.plist`、`ios/Orbis/Orbis/en.lproj/InfoPlist.strings`、`ios/Orbis/Orbis/zh-Hans.lproj/InfoPlist.strings`
- **iOS 客户端**：`ios/Orbis/Orbis/ScreenQrRecognition.swift`、`ios/Orbis/Orbis/RemoteDesktop.swift`、`ios/Orbis/Orbis/RemoteDesktopView.swift`、`ios/Orbis/Orbis/StageWorkspaceView.swift`、`ios/Orbis/Orbis.xcodeproj/project.pbxproj`、`ios/Orbis/Tests/ScreenQrRecognitionTests.swift`
- **Android 客户端**：`android/app/src/main/java/com/orbising/orbis/ScreenQrRecognition.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteDesktop.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteDesktopScreen.kt`、`android/app/src/main/java/com/orbising/orbis/StageWorkspace.kt`、`android/app/src/test/java/com/orbising/orbis/ScreenQrRecognitionTest.kt`
