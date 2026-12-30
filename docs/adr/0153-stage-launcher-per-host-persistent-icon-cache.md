# ADR 0153：Stage 启动器按 `hostId` 隔离的本地持久化图标缓存

- **状态**：Accepted（2026-12-30）
- **关联 ADR**：
  - [ADR 0064：从协议 18 起维持兼容](./0064-protocol-compatibility.md)
  - [ADR 0139：Orbis Stage Core（一窗一屏 + 远端唤起器）架构](./0139-orbis-stage-core-architecture.md)
  - [ADR 0151：中继模式下 Stage 传输通道解耦、虚拟屏物理隔离、短暂重握手租约连续性与 Windows 源采集几何收敛](./0151-stage-transport-ontology-display-isolation-and-lease-continuity.md)

## 1. 背景与第一性原理分析

`host.desktop.stage.launcher.list` 协议自 `v0.1.37` 起已具备 `knownIconAppIds`（上限 512）增量去重字段，但此前存在两处断层：
1. **移动端仅做内存缓存且二级位图缓存未隔离主机**：iOS `StageIconCache`（全局 `NSCache`）与 Android `stageIconBase64Cache`（控制器内存字典）在应用重启或系统回收后全部丢失，每次冷启动打开抽屉仍需走中继重拉 `1.0–2.5 MiB` 不变的应用 PNG 图标；且 UI 层二级位图解码单例按裸 `appId` 查表，多主机切换至同 `bundleId` 不同图标的应用时会在底栏发生串图。
2. **Windows Helper 键格式错配**：`v0.1.37` 的 `stage_launcher_win.cpp` 对入站 `knownIconAppIds` 存为保留反斜杠的 `stageToLowerAscii`，却在 `windows[]` 中按替换为正斜杠的 `normalizeWinPathSeparatorsLower` 查找，导致窗口图标恒未命中 `knownIcons`。

## 2. 核心设计不变量（零协议变更，兼容已发布 `v0.1.37` Host 与客户端）

1. **按 `hostId` 物理隔离的持久化身份缓存与二级内容寻址解码（iOS & Android）**：
   - 在系统缓存目录 `orbis_stage_icons/<sha256_16(hostId)>.json` 下为每台配对电脑独立维护上限 `512` 条的 LRU 图标存储（对齐协议 `knownIconAppIds` 的 `.max(512)` 约束），仅按明确身份键（`appId` / `bundleId` 及本地路径分隔符归一化）匹配，禁止按显示名跨应用猜测图标。
   - UI 二级位图解码缓存（应用图标 PNG 与窗口缩略图 JPEG）统一退化为内容哈希寻址记忆器，空 Base64 绝不按裸 `appId` 或裸 `windowId` 跨主机取旧图；底栏与切换遮罩的当前活跃应用图标严格按当前切换目标或精确 `activeWindowId` / `activeBundleId` 从所属控制器的 `StageHostIconDiskStore` 非阻塞回填，绝不回退到旧快照中无关的 `isFocused` 窗口。
2. **零主线程阻塞、无请求挂起状态机、单通道原子落盘与代次围栏解绑清理**：
   - 缓存目录解析、磁盘读取与 JSON 编解码全部在后台单一 FIFO 串行磁盘通道锁外执行；内存查询（`knownAppIds` / `lookup`）恒为 `O(1)` 纯内存读取。若极早期冷启动预热尚未完成即打开抽屉，直接携带当前内存已有的 `knownIconAppIds`（空集）正常发包而绝不挂起网络请求，后台预热完成后将磁盘旧条目合并到实时新条目之下。
   - 快照落盘仅在图标新增/变更或 LRU 淘汰时通过临时文件原子替换（`rename` / `.atomic`），解绑（`unpair` / `purgeLocalData`）通过纯内存代次围栏与同一 FIFO 串行磁盘通道严格定序，杜绝并发乱序写入及解绑后在途写任务复活已删缓存。
3. **Windows Helper 精确键入站匹配（`stage_launcher_win.cpp`）**：
   - 入站 `knownIconAppIds` 按精确原始身份键匹配（消除 `\` 与 `/` 分隔符错配），同时不在单次响应内剥离未知窗口自身的 `windows[].iconPngBase64`：常规同路径字符串直接命中去重，而当 `.lnk` 目标与运行期 `QueryFullProcessImageNameW` 原始大小写不同或已发布 `v0.1.37` iOS 客户端首次冷开切窗时，未知窗口始终自带精确键 PNG（避免 `v0.1.37` 客户端 `stageSwitchingTarget?.iconPngBase64 ?? activeStageWindow?.iconPngBase64` 回退将旧活跃窗口图标写入目标应用缓存），后续请求则在两端均被 `knownIconAppIds` 命中省流。
