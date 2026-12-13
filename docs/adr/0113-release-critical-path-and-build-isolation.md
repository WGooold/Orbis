# ADR-0113：发版关键路径、构建隔离与失败回退

日期：2026-12-13 · 承接 [ADR-0100](0100-ci-release-pipeline-acceleration.md) · 关联 [协议兼容](0064-protocol-compatibility.md)、[部署说明](../deployment.md)

## 背景与取舍

2026-11-14 至 2026-12-13（台北时间）的 GitHub Actions 快照包含 293 次运行、305 次尝试、2,614 个作业。成功首轮的耗时中位数：CI 365 秒、Windows Host 510 秒、macOS Host 1,174 秒、Relay 部署 895 秒。重试单独统计；历史标签与运行提交未能直接对齐，不按时间猜测它们的归属。

流水线以**完成全部必要验证并可交付的墙钟时间**为目标。并发作业的时长总和用于估计计算资源消耗，不能当作用户等待时间。优先减少无关输入、重复编译和重传，再重叠互不依赖的工作。签名、兼容、校验和、候选健康检查与回滚仍是发布边界。

## 决策

| ID | 实现与约束 | 证据入口 |
| --- | --- | --- |
| CI-PERF-11 | Windows／macOS 预检与原生构建并行。仅对同 SHA 的进行中主干 CI 最多等待 360 秒；复用须整次成功且必需子任务齐全。失败、换尝试、查询异常和未能确认时执行自身检查。独立 iOS 与复用工作流按各自作业名核对。 | [预检](../../scripts/ci-verified-checks.mjs) · [测试](../../scripts/ci-verified-checks.test.mjs) |
| CI-PERF-12 | 从 Git 快照生成部署包。有 Host 制品时并行准备镜像和上传制品，双方成功后核实镜像 ID，再进入原有候选检查和切换流程。只部署 Relay 时只构建一次。 | [预备](../../deploy/stage-relay.sh) · [切换](../../deploy/remote-deploy.sh) · [回滚测试](../../scripts/test_relay_staging.py) |
| CI-PERF-13 | 按平台先发出全部构建再等待，按派发回执的准确 ID、工作流、主干、事件和提交核验。构建、发布、部署各阶段前重新检查主干和 tag。回执不明时停止，人工核对已有运行，不按时间搜索或自动重发。 | [编排](../../scripts/release-orchestrate.mjs) · [模拟派发](../../scripts/release-orchestrate.test.mjs) |
| CI-PERF-14 | Ubuntu 在类型检查期间读取最多三份近期主干完整 JUnit 数据，以中位耗时加固定开销从长到短分配给四片，所有工作机使用同一份权重。当前发现结果决定测试集合；无可用历史时使用 Vitest 默认分片。 | [采集](../../scripts/ci-windows-timings.py) · [分片](../../scripts/ci-windows-shards.ts) · [测试](../../scripts/ci-windows-shards.test.mjs) |
| CI-PERF-15 | 规范化下载包归档元数据；重试只复用哈希匹配的整包或分片，重新验证拼装结果及最终文件。已压缩制品不重复压缩。 | [上传](../../deploy/upload-host-downloads.py) · [断点测试](../../scripts/test_upload_host_downloads.py) |
| CI-PERF-16 | Windows 安装测试等待桥接标记或子进程退出，保留退出码和 Qt 错误，上传原生日志。真实安装 IPC、退出和桥接 PID 断言不变。 | [安装测试](../../packages/windows-host/src/tests/InstallerUpdateTest.cpp) · [原生门禁](../../.github/workflows/ci-pipeline.yml) |
| CI-PERF-17 | 生产 Relay 保留锁文件与所有工作区清单，只编译 Relay 和 Protocol，运行时只带生产依赖与输出。审核 Host 从完整安装阶段独立构建。无关 Host 源码、演示和纯测试变更保留核心 CI，不再自动部署 Relay。新增工作区或运行依赖时须同步检查构建、归档与变更选择。 | [镜像](../../Dockerfile) · [归档](../../deploy/archive-relay.sh) · [审核环境](../../scripts/review-demo/Dockerfile) · [路径测试](../../scripts/ci-changes.test.mjs) |
| CI-PERF-18 | macOS CTest 使用构建树，应用准备只写独立副本。退出时等待测试结束，任一失败都阻止后续签名。记录编译、并行阶段、应用签名、冒烟、DMG、公证耗时。准备子项已包含在并行阶段内，不重复加总。 | [并行准备](../../scripts/macos-stage-host.sh) · [失败测试](../../scripts/test_macos_stage_host.py) · [工作流](../../.github/workflows/macos-host-build.yml) |
| CI-PERF-19 | 将项目版本宏收敛到一个共享编译单元，应用版本、界面版本与更新请求共用同一取值；包元数据继续使用 CMake 项目版本。保留架构和 QA 隔离，采集编译缓存统计。 | [CMake](../../packages/windows-host/CMakeLists.txt) · [版本实现](../../packages/windows-host/src/HostVersion.cpp) |
| CI-PERF-20 | 两组桌面用量测试共用临时 HOME、USERPROFILE、应用数据目录和环境恢复逻辑。安装模拟桥显式声明 CommonJS；Windows 测试子进程使用软件渲染，不改变产品渲染路径。 | [用量用例](../../packages/windows-host/src/tests/TokenUsageDesktopTest.cpp) · [安装用例](../../packages/windows-host/src/tests/InstallerUpdateTest.cpp) |
| CI-PERF-21 | 编排器输出 `releaseTiming`，保留 SHA、tag、运行 ID、各阶段和整体墙钟毫秒、最后一轮完成的平台集合。计时包括派发、排队和轮询，分辨率受轮询周期影响；同轮完成视为并列，失败只记录已观察到的阶段。 | [编排与计时](../../scripts/release-orchestrate.mjs) · [时钟测试](../../scripts/release-orchestrate.test.mjs) |

## 验证和上线判据

- 以 `f6fb1540` 为源码基线。历史回放中，四片最慢分片的预估中位耗时从 112.636 秒变为 82.746 秒（9 组），不含排队、安装和启动。合成上传在 35 片中完成 34 片后中断，重试只传 16 MiB；不能据此推算公网耗时。
- 本机对照：相对上一轮投影，源码包从 11,811,442 降至 1,239,081 字节；三次冷编译中位数从 10.090 降至 1.864 秒。313 个输出逐字节一致，其中包含 101 个网站文件。精简运行目录验证了健康检查提交号和协议探测；文件体积不等于 Docker 镜像大小。
- 两组真实 Qt 用例与 Node 运行时打包的本地子集从 10.225 秒降到 5.649 秒，未执行 `macdeployqt`、签名或公证。只修改版本号的 x86_64 Release 配置对照中，编译命令变化从 70/103 降到 1/104；这是缓存键影响范围，不是 Intel 运行时间或实测命中率。
- 验证入口：`npm run lint`、`npm run typecheck`、相关 Vitest 和 Python 用例、租约内 Qt CTest。基线及证据保存在任务工作树 `.artifacts/{release-audit,phase2,phase3,phase4}/`，不随源码入库。
- **实施**：上述改动已实现。**自动验证**：本地对照与定向回归；真实 Windows 失败是否完全消除、Intel 命中率与整条发版耗时以远端新运行确认。**部署**：未触发。**用户验收**：待完成。
- 首次远端验证先用手动非部署 Docker 基准核对冷／热、仅 Host、仅提交号及网站变更场景，并检查审核 Host 导入。实际授权发版再结合 `releaseTiming`、`timings.tsv`、`compiler-cache.txt` 和 CTest 日志，对比同架构、同签名策略、同缓存状态的成功首轮。失败率、重跑和排队分开统计。

## 失败处理与回退

历史数据缺失回退默认分片；预检不可证实时重跑。派发或来源不确定则停止推进。制品哈希不符重新传输，镜像身份不符停止切换，候选或线上验证失败沿用部署脚本回滚。构建图回退需同时恢复根镜像、审核镜像入口、归档和变更选择；禁止仅还原其中一项。版本实现与 CMake 定义同批回退。已发布的二进制、签名及协议边界不随构建优化改变。
