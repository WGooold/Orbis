# ADR-0128：Host 发行包体积无损收敛与自检裁剪守卫

- 日期：2026-12-22
- 状态：Implemented（已合入 `main` 并通过 macOS Release 全链路构建、无开发环境冒烟与双协议兼容门禁；待后续发版构建覆盖 Windows / Linux 发行包）
- 关联：[ADR-0019](0019-host-provider-management.md)（供应商管理与 QuickJS 用量沙箱）、[ADR-0033](0033-claude-code-tui-mods-integration.md)（`claude-mod` 源码分发契约）、[ADR-0064](0064-protocol-compatibility.md)（v18/v19 协议兼容）、[ADR-0090](0090-linux-headless-host-cli.md)（Linux CLI Host 运行时打包）、[ADR-0096](0096-codex-desktop-launcher-supervision.md)（Codex Desktop 独立入口脚本契约）、[ADR-0100](0100-ci-release-pipeline-acceleration.md)（macOS 分层并发签名加速）、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)（桌面端后台常驻内存收敛与 `TrayResourceMenu`）、[ADR-0113](0113-release-critical-path-and-build-isolation.md)（macOS 并行准备与构建隔离 `CI-PERF-18`）

## 背景与问题归因

在 [ADR-0104](0104-host-memory-footprint-and-tray-resources.md) 将桌面端托盘常驻时的 Qt 界面物理内存压至约 `11.6 MiB` 后，桌面发行包磁盘占用仍然偏大（以 macOS Release `OrbisHost.app` 为基准共 `520.13 MiB`、`23,777` 个文件、`137` 个需逐层签名的 Mach-O 二进制）。经逐目录拆解，膨胀并非来自核心业务代码，而是来自三类从未在运行时加载却被默认打入产物的冗余内容：

1. **第三方 `runtime/node_modules` 中的编译期死重（约 `115 MiB`）**：`scripts/package-host-runtime.mjs` 原先对第三方依赖整目录复制，随包带入了 `6,206` 个 `.d.ts`/`.d.mts`/`.d.cts` 类型声明（`43.41 MiB`）、`4,656` 个第三方 `.map` 源码映射、以及 `effect`、`openai`、`zod` 等上游包附带的 `1,623` 个原始 `.ts`/`.mts`/`.cts` 源码文件（`30.97 MiB`）与仓库说明文档。这些零散小文件同时加剧了 Windows Defender 解压实时扫描开销、Inno Setup `MAX_PATH` 深度压力以及 macOS 捆绑包遍历耗时。
2. **`macdeployqt` / `windeployqt` 过度部署的 Qt Quick Controls 样式与孤立模块（macOS 约 `36.16 MiB`）**：虽然 `main.cpp` 与全部原生测试均固定调用 `QQuickStyle::setStyle("Basic")`，且 `packages/windows-host/src/qml/` 仅导入 `QtQuick`、`QtQuick.Controls`、`QtQuick.Layouts`、`QtQuick.Window`、`QtCore` 与 `Orbis.Host`，但 Qt 6.8 `QtQuick/Controls/qmldir` 内置了 `Imagine`、`Material`、`Universal`、`Fusion`、`FluentWinUI3`、`iOS`、`macOS`、`Windows` 等全部 `optional import` 声明，导致部署工具无条件拷入所有未使用的样式框架、插件以及 `QtSql`/`sqldrivers`（其中 `libqsqlodbc.dylib` 与 `libqsqlpsql.dylib` 还会触发 `macdeployqt` 私有 API 告警）、`QtQmlLocalStorage`、`QtQmlXmlListModel`、`QtQuickParticles` 与 `quicktooling`/`qmltooling`。
3. **QuickJS 顶层聚合包强制拉入的 Debug / Asyncify WASM 变体（约 `12.7 MiB`）**：`packages/host` 仅在 `provider-usage-worker.ts` 中使用同步 Release 版 QuickJS 沙箱执行 CC Switch 供应商用量提取脚本，但此前依赖顶层聚合包 `quickjs-emscripten@0.31.0`，其入口在模块加载顶层无条件 `require()` 了 `@jitl/quickjs-wasmfile-debug-sync`（`7.2 MiB`）、`debug-asyncify`（`2.1 MiB`）与 `release-asyncify`（`1.3 MiB`）。

## 决策摘要

在不改变运行时架构、不破坏动态库可替换性（LGPLv3）与开源许可证完整性（MIT / 上游许可）、不牺牲 `--enable-source-maps` 堆栈可读性且零运行时风险的前提下，实施三项编译/打包期无损收敛，并内置自动化静态与二进制链接自检守卫：

| 契约 ID | 行为契约 |
| --- | --- |
| HOST-SLIM-01 | `scripts/package-host-runtime.mjs` 复制第三方 `node_modules` 时剔除 `.d.ts`/`.d.mts`/`.d.cts`/`*.tsbuildinfo`、第三方 `.map`（`.js.map`/`.mjs.map`/`.cjs.map`/`.ts.map`/`.wasm.map`/`.css.map`）、原始 `.ts`/`.mts`/`.cts` 源码与标准仓库说明文档（`README*`、`CHANGELOG*`、`HISTORY*`、`CONTRIBUTING*`、`SECURITY*`、`CODE_OF_CONDUCT*`），全空子目录不落盘；最高优先级保留全部 `package.json`（含 ESM/CJS 子路径清单）、全部许可证与声明文件（`LICENSE*`、`LICENCE*`、`NOTICE*`、`COPYING*`、`AUTHORS*`、`PATENTS*`、`COPYRIGHT*`、`THIRD-PARTY-NOTICES*`）及非说明类运行时 `.md` 数据文件（如 `marked/man/marked.1.md`）。 |
| HOST-SLIM-02 | `@orbis/*` 工作区包在 `dist/` 复制时仅剔除 `.d.ts`/`.d.ts.map`/`*.tsbuildinfo`，**完整保留** `@orbis/*` 的 `dist/*.js.map` 以保障线上与用户侧 `--enable-source-maps` 崩溃堆栈精确映射至 TypeScript 行号；`packages/claude-mod` 原样保留 `src/*.ts` 供 Claude Code 插件机制按源码加载；`runtime/node/node_modules/npm` 原样保留供受管 Agent CLI 安装与升级使用。 |
| HOST-SLIM-03 | `scripts/prune-deployed-qt.mjs` 在 `macdeployqt`（`scripts/macos-stage-host.sh`）与 `windeployqt.exe`（`scripts/windows/windows-host-build.ps1`）之后、代码签名与无开发环境 `--smoke-test` 之前运行，裁剪未使用的 Qt Quick Controls 样式与孤立模块（`QtSql`/`sqldrivers`、`QtQmlLocalStorage`、`QtQmlXmlListModel`、`QtQuickParticles`、`quicktooling`/`qmltooling`），并强制执行三道构建期门禁：QML `import` 与 `QQuickStyle("Basic")` 源码守卫、零悬空符号链接检查、以及 macOS Mach-O `otool -L` / Windows PE32+ `Qt6*.dll` 导入表闭合校验。 |
| HOST-SLIM-04 | `@orbis/host` 移除顶层聚合依赖 `quickjs-emscripten`，改为直接依赖 `quickjs-emscripten-core@0.31.0` 与 `@jitl/quickjs-wasmfile-release-sync@0.31.0`；`provider-usage-worker.ts` 通过 `newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-wasmfile-release-sync"))` 加载单一同步 Release WASM。 |

## 详细设计与红线边界

### 1. 运行时依赖过滤与符号链接根路径归一化（HOST-SLIM-01 / HOST-SLIM-02）

1. **白名单优先于黑名单**：`shouldIncludeThirdPartyPackageFile` 先匹配 `preservedMetadataPattern`（覆盖 `package.json` 及 `LICENSE*`/`LICENCE*`/`NOTICE*`/`COPYING*`/`AUTHORS*`/`PATENTS*`/`COPYRIGHT*`/`THIRD-PARTY-NOTICES*`），命中的文件无论扩展名为 `.md`、`.txt` 还是无后缀均无条件保留，确保 `runtime/DEPENDENCIES.json` 所列全部再分发依赖包均完整携带上游许可证与模块清单。
2. **惰性建目录复制（`copyFilteredDirectory`）**：仅当子目录内至少有一个文件通过过滤谓词时才创建目标目录，彻底避免第三方包 `src/`、`types/` 过滤后残留空目录树；同时通过已访问 `realpath` 集合防止包内环形软链递归。
3. **macOS 符号链接根路径对齐**：`packageHostRuntime` 对传入的 `root` 先取 `realpath` 再与依赖包 `realpath(source)` 比对 `packages/` 前缀，避免在 `/var/folders/...`（指向 `/private/var/folders/...`）等符号链接卷下误将 `@orbis/*` 工作区包识别为第三方包而剥离其 `.js.map`。

### 2. 自检式 Qt 部署裁剪与硬链接保留边界（HOST-SLIM-03）

1. **三道阻断式自检守卫**：
   - **源码契约守卫（`verifyQmlImportsAllowPruning`）**：剥离 `//` 与 `/* ... */` 注释后扫描 `packages/windows-host/src/qml/**/*.qml` 的全部 `import` 语句，并校验同级 `main.cpp` 中的 `QQuickStyle::setStyle(...)`。一旦未来业务代码引入任一被裁模块（如 `import QtQuick.Particles` 或 `import QtQuick.Controls.Material`）或更改默认样式，打包脚本立即抛错失败，杜绝静默打坏 UI。
   - **悬空软链守卫（`verifyNoDanglingSymlinks`）**：`macdeployqt` 会在 `Contents/Resources/qml/**` 下创建指向 `Contents/PlugIns/quick/*.dylib` 的相对符号链接；裁剪完成后逐一 `stat()` 校验全包软链，保证插件与 QML 目录成对清理、零悬空软链进入 `codesign`。
   - **二进制动态依赖闭合守卫（`verifyMacOsMachOLinkage` / `verifyWindowsPeQtImports`）**：
     - macOS 下对 `Contents/MacOS`、`Contents/Frameworks/*.framework` 与 `Contents/PlugIns/**/*.dylib` 中剩余的全部 Mach-O 二进制批量执行 `/usr/bin/otool -L`，解析每一条 `@rpath/`、`@loader_path/` 与 `@executable_path/` 引用并核验目标文件在包内真实存在。
     - Windows 下以纯 Node `Buffer` 解析 `$stage` 内所有 `.exe` / `.dll` 的 PE32/PE32+ 数据目录导入表（`IMAGE_DIRECTORY_ENTRY_IMPORT`），核验所有被引用的 `Qt6*.dll` 均存在于产物目录。
2. **明确禁止裁剪的硬链接模块**：
   - **`QtDBus.framework`（macOS）**：Qt 6.8 官方 macOS 预编译包中 `QtGui.framework` 含有指向 `@rpath/QtDBus.framework/Versions/A/QtDBus` 的硬 `LC_LOAD_DYLIB`，删除会导致启动阶段 `dyld` 崩溃。
   - **`QtWidgets` 与原生窗口样式插件（`libqmacstyle.dylib` / `qmodernwindowsstyle.dll`）**：系统托盘 `QSystemTrayIcon` 与 `TrayResourceMenu`（`QMenu`）依赖 `QtWidgets`。
   - **`QtTest.framework` / `Qt6Test.dll`（当 `BUILD_TESTING=ON` 时）**：`packages/windows-host/CMakeLists.txt` 在开启 `ORBIS_SMOKE_INTERACTION` 时为 `OrbisHost` 链接了 `Qt6::Test` 以支持发行包无开发环境 `--smoke-test` 真实交互自检（该依赖在实际构建中由 `verifyMacOsMachOLinkage` 自动检出并保留）。

### 3. 经对抗审计明确否决的减重陷阱（禁止实施）

为防止后续优化误触架构边界，以下方案经验证存在功能破坏风险，明确排除：

1. **禁止将 `packages/host` 用 `esbuild` 打包为单文件 `bundle.js`**：Windows 端 `codex-launcher.exe` 与 `windows-host-build.ps1` 冒烟门禁（`CODEX-DESKTOP-BOOTSTRAP-01`）会脱离 Host 主入口直接动态 `import` 产物目录中的 `packages/host/dist/codex-desktop-launcher.js` 与 `codex-desktop-wrapper.js`（见 [ADR-0096](0096-codex-desktop-launcher-supervision.md)），且 `@orbis/pi-extension` 与 `@orbis/host` 共享顶层提升的 `runtime/node_modules`（如 `ws`、`@orbis/protocol`、`@orbis/e2e`）；单文件打包既破坏独立子模块入口，又会导致共享依赖重复打入多处。
2. **禁止删除或裁剪 `runtime/node/node_modules/npm`（约 `11.13 MiB`）**：Host 在用户未预装全局 Node/npm 的干净机器上依赖内置 `npm` 执行受管 Agent CLI（Pi、Codex、Claude Code 等）的一键安装与升级生命周期脚本。

## 实测收益（macOS Release `arm64` 基准）

| 指标 | 收敛前（基线） | 收敛后 | 变化 |
| --- | --- | --- | --- |
| `OrbisHost.app` 总磁盘占用 | `520.13 MiB` | `340.03 MiB` | **-180.10 MiB (-34.6%)** |
| 应用包总文件数 | `23,777` | `9,330` | **-14,447 (-60.8%)** |
| `Contents/Resources/runtime/node_modules` | `226.28 MiB`（`18,631` 文件） | `82.30 MiB`（`6,270` 文件） | **-143.97 MiB (-63.6%)** |
| `Contents/PlugIns` | `23.72 MiB`（`51` 文件） | `7.29 MiB`（`28` 文件） | **-16.43 MiB (-69.3%)** |
| `Contents/Frameworks` | `101.32 MiB`（`294` 文件） | `86.44 MiB`（`196` 文件） | **-14.88 MiB (-14.7%)** |
| `Contents/Resources/qml` | `8.69 MiB`（`1,533` 文件） | `1.59 MiB`（`132` 文件） | **-7.09 MiB (-81.7%)** |
| 需签名的 Mach-O 二进制数量 | `137` 个 | `86` 个 | **-51 个 (-37.2%)** |

## 协议与合规影响（ADR-0064）

- **线协议零变更**：`PROTOCOL_VERSION = 19`、LAN / Relay / P2P KCP 传输及已发布 iOS / Android 客户端兼容性完全不变。
- **开源许可零折损**：所有 Qt 动态库仍保持动态链接与用户可替换（符合 LGPLv3 要求），`Contents/Resources/licenses/`、`THIRD-PARTY-NOTICES.md`、`runtime/DEPENDENCIES.json` 及 138 份第三方 `node_modules` 上游许可证文件 100% 保留。

## 代码指针

- 运行时依赖过滤与测试：`scripts/package-host-runtime.mjs`、`scripts/package-host-runtime.test.mjs`
- Qt 部署裁剪、源码守卫与 Mach-O / PE 校验：`scripts/prune-deployed-qt.mjs`、`scripts/prune-deployed-qt.test.mjs`
- 跨平台打包流水线接入：`scripts/macos-stage-host.sh`、`scripts/test_macos_stage_host.py`、`scripts/windows/windows-host-build.ps1`、`scripts/package-linux-host.sh`
- QuickJS Release Sync 直连：`packages/host/package.json`、`packages/host/src/provider-usage-worker.ts`、`package-lock.json`

## 验证记录

- **原生构建与测试**：macOS Qt 6.8.3 Release 全量 CMake + Ninja 构建与 `21/21` CTest 原生测试通过。
- **签名与隔离环境冒烟**：`codesign --verify --deep --strict` 通过；`PATH=/usr/bin:/bin:/usr/sbin:/sbin` 隔离环境下 `Orbis Host --smoke-test` 通过，`preview.png` 正常出图，`qml.log` 为 `0` 字节。
- **打包产物双协议与沙箱实跑**：基于裁剪后 `.app/Contents/Resources/runtime` 运行 `host-protocol-compatibility.test.ts`（v18/v19 双协议加密通道 `13 passed`）与内置 Node 实跑 `queryProviderUsage` QuickJS 用量提取沙箱通过。
- **全仓回归**：Vitest `363` 个测试文件（`4,060` 项测试）与 `scripts/` 全部 `46` 项 Python `unittest` 通过。
