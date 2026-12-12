# ADR-0112：由 Host 把关的 Bot 本地交付

状态：实现候选，待总管独立验收。基于 ADR-0107 的 Bot 台账、ADR-0110 的工作台和 ADR-0111 的目录范围。

## 用户契约

用户在对话中说目标和限制。三端工作台展示进展、差异、结果和必要的引擎权限请求，支持停止、纠偏、重试；不提供合并、清场、逐单验收、比稿定标、强制通过或交付模式选择。工人交卷、原会话空闲、旧记录归档都不证明已合入。结果和具体阻塞由 Host 通过已有的后台通知回到对话，不唤醒主模型、不轮询。只有带本地提交及复验依据的 delivery 记录才表示已集成，finding 是有出处的只读结论。

### 兼容和权限边界

- 保留旧协议的 decisionMode、授权代次和范围撤回语义，不把旧台账或缺省值升级为写入授权。没有主分支写入授权的普通项目任务，优先在新分支完成；能证明归属时核对实际提交、基线和差异格式，报告保留位置。格式检查不是项目验证。无法证明来源则只保留、说明，不把工人的成功声明转成验收记录。
- 原有 smart 只覆盖常规变更，重大取舍保留而非弹出合并确认；旧客户端已经收到的绑定确认仍须复验。原有 full 同样受原始意图、任务性质、用户撤回、项目目录、引擎审批、验证结果及风险约束。仅限绑定项目本地 main，不含推送、部署、命令代批或强制清理。项目范围变化不继承授权。只读或明确不合入不能被工人或模型意见覆盖。
- 原始用户可直接在对话中说明要继续处理的任务；按编号、唯一标题或唯一的上下文指代定位，不靠后台消息、模型工具或记忆授权。旧点名消息仍可识别。不凭任务名推断工作树所有权。已完工单要进入既有独立核验流程，须具备有效授权、派发时保存的原始需求和独占工作树身份、真实回执及交卷时固定的提交。旧单缺提交凭据只读检查或保留。已撤回、旁路跟踪、共享、复用、工作树变动、归属不明等均不自动处理。接续人工分支不删除原树。
- 非草案的一写一审组共用一份授权、工作树、轮次和最终记录。独立只读审查者须用本轮令牌交回绑定实际提交的结论，退修后复审，不能替代 Host 的测试及独立判断。复杂拓扑没有单一可核验候选时保留各方案，比稿选择只推进依赖，不删除落选分支。旧清理请求不是合并或强删授权。

## 跟进只做一次判断：用户要的结果到了吗？

托管任务有效交卷、会话空闲时，复用原来的独立审查。同一份输入里区分用户原话、阶段任务、实际提交或调研依据，以及已经排好的下一步。没有定时催办、新的编排器或逐阶段聊天。

- 「解决标题错误」：查出原因不是修复。若还有明确且授权内的缺口，在原会话、原工作树用新令牌补做；已有接力则把核过的结论交给它，不另派一遍。实施和修正共用三轮上限。若跟进后树内容未改变，换个摘要或空提交也不会继续循环。
- 「只调研标题为什么错」：工人无需制造提交。摘要给出 `相对路径:行号`，Host 从派单时的 Git 版本读取一处有限上下文给总管核对。缺出处先让原工人补，不能仅凭自报结项。只在工作树干净、基线没变且独立审查认可时给出带出处的结论；`finding` 不是 `delivery`，不会触发合并。此路径只覆盖可用仓库文本核对的调研，不代替外部事实查证。
- 重大下一步超出既有授权时停止，不能拿实施许可替代集成授权。范围、风险或证据不明、授权撤回、反复无进展时留在工作台。意图判断依赖模型和保守的文字限制，不是通用自然语言证明。

## 证据边界

1. 区分用户、后台和 Bot 间消息；派单冻结原始需求、目录、模式及授权代次。工人只可凭本轮随机令牌提问或交卷；仅在空闲后处理。普通局部文案/样式问题可由无工具总管从有限选项中选一，最多三次，不调用引擎批准接口。
2. Host 复核目录和 Git 管理目录身份、分支、清洁度、共同历史。按仓库串行读取实际提交。并行任务基线前进时通过 `merge-tree` 生成新的候选；多提交只集成最终树，不带入未经审查的中间历史。拒绝冲突、删除、可执行/特殊文件、敏感路径、二进制、超过 32 文件或 48,000 字节的差异等。
3. Host 在确切集成候选上运行 `diff --check`、文本与 JSON 检查。代码还需要项目验证，**不要求安装专用钩子**：
   - 无钩子时，纯 `.md/.txt/.rst` 文档用内建检查。macOS 上的 JS/TS 项目，若目标基线 `package.json` 声明 Vitest 且已安装，Host 用私有索引把候选提取到临时目录，直接运行各改动模块同目录同名的 `.test` / `.spec` 套件（最多 12 个）。不调用包脚本、不接收工人命令、不安装依赖。`sandbox-exec` 中只读快照、已安装依赖和必要系统资源，限制环境、时间和输出，禁止写入、联网和派生进程。
   - 保留相同测试，换回目标基线的实现再跑。候选全部通过、用例集合相同、每套旧实现至少一个同名用例失败才算证据；跳过、空集、只有加载错误、两版全绿都不行。可补测试时退回原会话。合入后在真实提交上重跑并核对结果摘要。不等于全量编译或回归，仍要审查断言与需求的关系。
   - 如果目标基线已跟踪 `.orbis/verify.js`，优先运行它，失败不降级。它接收按仓库相对路径索引的所有变更后文件内容（UTF-8，保留换行），只能同步返回布尔值 `true`，无输入仍返回 `true` 的验证器无效。QuickJS 限制内存、栈和运行时间，不暴露 Node、网络、进程、文件系统。示例，仅适合约定配置格式的测试项目：

   ```js
   function verify(files) {
     if (Object.keys(files).join() !== 'theme.json') return false;
     const theme = JSON.parse(files['theme.json']);
     return theme.title === '工作台' && theme.spacing === 8;
   }
   ```

   没有适用的项目测试时保留现场，不将格式检查、进程退出码或自报成功当作代码验证。
4. 使用 Bot 配置的模型发起新的无工具审查（不保证与工人模型不同），输入原需求、任务、真实源差异与集成差异、检查结果及 `base:head:tree`，不是工人自报的 verdict。不要将不适合发送至该模型的仓库纳入托管。失败可退回原会话，令牌轮换，含首轮最多三轮；无结论即停止。模型不是权限边界，正则风险筛选也不能替代安全评估。
5. 持久化发布意图；Git `update-ref --stdin` 准备事务，校验并锁定目标和来源引用，复查授权与本地文件（包括忽略文件碰撞），两树 `read-tree -m -u` 检出并比对索引/文件，再提交引用。提交后复验通过才能写结项记录、释放依赖。清理要求会话已关闭、无共享引用、路径身份一致且临时树连忽略文件都干净；只用非强制 `git worktree remove`，不删分支。失败宁可留树，重启不重放清理。

## 中断与局限

- 无钩子的项目验证目前针对 macOS 已安装 Vitest 的可信项目。依赖、基线测试配置与执行器应可信；沙箱不保证识别恶意伪造报告、刻意针对对照组的断言或同账户篡改。新增模块导致旧版无法加载、依赖写盘/子进程的测试、原生工程或平台没有隔离执行器时可能无法交付。不会自行放开沙箱、改配置或执行未受限命令。
- Host 重启不直接重放合并。核对工作区后可在对话中说明要继续核验的任务；目标已是所记提交时只复验与结项。目标不明、授权撤回或引用变动时保留现场。依赖激活前持久化启动标记，不能确认是否启动过时不重发。
- Git 的引用事务**不包含磁盘工作区或 Host 台账**。检出后进程中断或撤权可能留下已暂存文件，提交后异常可能已合入但未结项。先查 `git status`、`git diff --cached`、`git log -1` 与工作台对应提交；不自动 reset、stash、回滚或删除。若不能安全恢复，停止旧单后重新派工。
- 假定单一 Host 管理一份状态、可信本机 Git 与用户配置、现有引擎隔离有效。不能抵御同一系统账户直接改写 Host 状态、任意并发外部文件写入或恶意本机驱动。非 `main`、嵌套项目、稀疏检出、特殊过滤器和转换换行的仓库可能被保守拒绝。

## 独立复跑（本工作树根目录）

先安装锁定依赖，`npm run typecheck`。Git 用例在本树 `.artifacts/delivery-tests` 内创建独立仓库，使用 faux 模型及 mock 会话，不连接真实 Bot。

```sh
mkdir -p .artifacts/tests
node_modules/.bin/eslint $(git diff --name-only | grep '\.ts$') packages/host/src/bot-{delivery,delivery.test,project-tests}.ts
git diff --check
TMPDIR="$PWD/.artifacts/tests" node_modules/.bin/vitest run packages/host/src/bot-delivery.test.ts --testTimeout 30000
TMPDIR="$PWD/.artifacts/tests" node_modules/.bin/vitest run packages/host/src/bot-{manager,fleet,core-engine,collab,background-scheduler,model-resolver}.test.ts -t '^(?!.*enforces ADR-0111)' --testTimeout 30000
# 下面是非 Git 的目录发现和内存 E2EE mock；用系统默认临时目录。目录发现有意过滤路径中的 /worktrees/。
node_modules/.bin/vitest run packages/host/src/bot-fleet.test.ts -t 'enforces ADR-0111'
node_modules/.bin/vitest run packages/host/src/bot-e2e.test.ts --testTimeout 30000
python3 scripts/generate-mobile-localizations.py --check
swiftc -parse ios/Orbis/Orbis/OrbisBotViews.swift
swift test --package-path ios/Orbis --scratch-path "$PWD/.artifacts/swift" --jobs 4 --filter HostBot
(cd android && ./gradlew --offline --no-daemon --max-workers=3 :app:testDebugUnitTest --tests '*HostBotTest')
cmake -S packages/windows-host -B .artifacts/native -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=/Volumes/WD1TB/SDK/Qt/6.8.3/macos
cmake --build .artifacts/native --target orbis-bot-desktop-test --parallel 3
TMPDIR="$PWD/.artifacts/tests" ORBIS_WORKTREE_ROOT="$PWD" QT_QPA_PLATFORM=offscreen ctest --test-dir .artifacts/native -R '^orbis-bot-desktop$' --output-on-failure
```

重点复跑 `bot-delivery.test.ts` 中的 `checks an Orbis Host module`（在临时仓库给 `cli-profile.ts` 注入 Linux 分支回归，原有 3 个测试修复后均通过、旧版 2 个失败）和 `delivers a real Vitest regression`（写审间推进目标基线，检查双亲提交、单据、归档和工作树，无确认步骤）。模型与工人是模拟的，Git 和隔离 Vitest 实际运行。

手验只用临时 Host 数据和无远端的试验仓库：在已有授权下派「修复该问题并安排写审」，检查本地日志、聊天和唯一的交付记录；另试无授权、只读、明确不合并、脏工作树及冲突，核对未误归档或删除。三端检查工作台仍有差异、结果、必要审批及停止能力，无交付开关和收尾按钮。
