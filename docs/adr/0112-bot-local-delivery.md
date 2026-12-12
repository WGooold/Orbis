# ADR-0112：由 Host 把关的 Bot 本地交付

状态：实现候选，待总管独立验收。基于 ADR-0107 的 Bot 台账、ADR-0110 的工作台和 ADR-0111 的目录范围。

## 用户契约

在对应 Bot 设置中绑定**仓库根目录**，选择「交付决策」。手机点击保存，桌面选择后立即保存。另一个 Bot、命令代批、引擎权限均不随之改变。

- **人工决策**：默认；不创建自动交付授权。缺字段、未知模式或旧版台账没有授权代次时回落人工。
- **智能托管**：常规任务通过核验后自动交付；重大设计、兼容性和较大改动在工作台请求一次性确认，确认后再次审查、验证。
- **全程托管**：授权内由总管决定是否继续、返工、合入本地 `main` 和归档。**没有最终人工确认或体验验收关卡**。缺证据、冲突、权限不足或风险不可控时保留现场。

两种托管都以绑定仓库的干净主工作区（检出 `main`）为目标。新任务由用户直接发起，使用 `dispatch_worker`、同一授权下的 `afterIds` 接力，或下面的写审协作。Host 创建同库独占工作树。托管不授予改动其他分支、远端推送、发布、部署、代批命令、强行清理的权利。用户明确只读或不要合并时，即使审查模型同意也不能自动合入。切回人工、停用或变更范围使旧授权失效；旧客户端仅改目录不带模式会退回人工。直接发送「先不要合并」撤回当前各单（含接力）的授权，不改日后派单的设置；「不要合并 item-12345678」只针对点名任务。不回滚已合入的提交。

结项看工作台近期记录：本地项目、`main@提交`、变化、手验步骤、未部署提示和反馈编号。用户自行从该版本构建、安装和体验；之后在同一 Bot 直接反馈现象或说「重开 item-… + 现象与预期」，按新任务处理，不改写既有交付证明。总管提示包含最近 6 条交付。流程变化、返工和待决事项留在工作台，不逐步唤醒聊天。

## 写审是一单，接管要点名

- 非草案 `review_loop` 或 `graph` 中一个实现者和一个依赖他的只读审查者，共用工作树、授权和轮次。以 `cg-…` 作为主任务编号。实现者交卷并空闲后，Host 把提交号交给另一会话；必须用该审查会话的本轮令牌提交对应版本的明确结论。退回修正后重新审查，双方复用会话、轮换令牌。审查者的通过只是总管的输入，不能替代独立差异审查或测试。跳过、手填结果、旧回执、单纯空闲均不能合入。结项只写一份证明、归档两会话，两边均安全关闭才尝试清理。比稿、多写者和其他复杂拓扑不走自动合并。
- 切换模式本身不追认旧任务。全程托管下用户可直接发送 `接管 item-12345678 合入本地 main`（写审组用真实 `cg-…` 编号）。仅限本版已记录用户原话、仓库和新建分支/专属工作树身份的在跑人工单，或从智能切至全程后可安全重新核验的托管单。不继承旧确认，不重放已进入发布事务的候选，不自动删除人工单原树。旁路跟踪、已结束、已撤权、共享或复用工作树、无来源记录等不接管。后台消息和模型工具均不能代用户点名授权。

## 跟进只做一次判断：用户要的结果到了吗？

托管任务有效交卷、会话空闲时，复用原来的独立审查。同一份输入里区分用户原话、阶段任务、实际提交或调研依据，以及已经排好的下一步。没有定时催办、新的编排器或逐阶段聊天。

- 「解决标题错误」：查出原因不是修复。若还有明确且授权内的缺口，在原会话、原工作树用新令牌补做；已有接力则把核过的结论交给它，不另派一遍。实施和修正共用三轮上限。若跟进后树内容未改变，换个摘要或空提交也不会继续循环。
- 「只调研标题为什么错」：工人无需制造提交。摘要给出 `相对路径:行号`，Host 从派单时的 Git 版本读取一处有限上下文给总管核对。缺出处先让原工人补，不能仅凭自报结项。只在工作树干净、基线没变且独立审查认可时给出带出处的结论；`finding` 不是 `delivery`，不会触发合并。此路径只覆盖可用仓库文本核对的调研，不代替外部事实查证。
- 智能托管的重大下一步需要单独确认，不能拿该确认直接合并。范围、风险或证据不明、授权撤回、反复无进展时留在工作台。意图判断依赖模型和保守的文字限制，不是通用自然语言证明。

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
- Host 重启不直接重放合并。核对工作区后从待决卡重新核验；目标已是所记提交时只复验与结项。目标不明、授权撤回或引用变动时保留现场。依赖激活前持久化启动标记，不能确认是否启动过时不重发。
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

手验只用临时 Host 数据和无远端的试验仓库：全程模式下对一个已有 Vitest 覆盖的模块派「修复该问题并安排写审」，不点确认，查看本地 `git log -1` 和工作台唯一结项记录、按提示自行构建后直接反馈。再改脏目标树或发「先不要合并」，检查未合并且工作树仍在。三端分别切换并重读同一 Bot、切到另一 Bot，比对命令代批与引擎权限；派「新增 note.md 说明入口」查本地提交及近期记录；智能模式派「更新兼容性说明」查一次性确认；在确认前切回人工，验证旧确认失效。用以上基线断言改 `theme.json` 比对失败退回与通过后手验；检查工作台与聊天没有重复通知。
