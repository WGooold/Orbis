# ADR-0149 Windows 上可选接入 Claude Desktop 的本地 Code 会话

提案 · 2026-12-30 · `CLAUDE-DESKTOP-01`

## 用户能看到什么

手机沿用 **Claude Code** 入口。开启后，配对设备可以接入 Claude Desktop **Code** 页的本地交互会话，新建或恢复时由桌面应用打开相应的对话。普通 Chat、Cowork、托管工作区、远程项目和 WSL 均不在本提案范围内。手机和 Relay 沿用现有协议。

## 试用与退出

1. 使用包含本改动的 Windows GUI Host 和内置的 `orbis-host-session-link` 0.1.16。保留现有 Claude Code 接入开关和插件登记流程。登记插件仍需要兼容的 Claude Code CLI。开发目录中直接启动的 Host 不会自动登记插件。
2. 在 Claude Desktop 的 Code 页用过一个本地项目，确认该目录受信任。使用默认 `~/.claude` 目录、唯一的 Desktop 配置和 Windows 应用执行别名 `claude-desktop.exe`。不要同时加载另一个接管同一会话的插件。
3. 退出正在运行的 Orbis Host。在新包所在目录的 PowerShell 中运行下列命令，仅给这一次启动设置环境变量。

   ```powershell
   $env:ORBIS_CLAUDE_DESKTOP = "1"
   .\OrbisHost.exe
   ```

4. 重新打开本地 Code 会话让插件加载。手机从 Claude Code 进入，选用过的项目新建，等桌面版显示同一条对话后发送消息。再从手机打开另一条已关闭的本地 Code 历史，核对旧消息和后续回复都在原会话中。
5. 退出 Host，关闭上述 PowerShell 窗口，从常规快捷方式重新启动 Host 即可回到默认终端路径。现有账号、配对和项目授权保持原样。

## 接入选择

- 沿用 [ADR-0033](0033-claude-code-tui-mods-integration.md) 的 Mods 桥接与命令确认机制。普通终端继续走原来的注册接口。电脑上的 CLI 设置和打开按钮以及 Host 的后台任务继续使用原启动器。
- 在现有带令牌认证的本机 HTTP 服务上增加 `/v1/claude/mods/desktop/hello`。插件先发仅含 `type=probe` 的能力查询。旧 Host 返回 404，未开启的新版返回 503。两种情况都不会收到桌面会话内容。旧插件没有桌面注册能力。
- 有些本地引擎启动时尚未填入 `surface`。仅当 Host 核对了本地交互引擎的存活登记、版本、会话 ID、工作目录和 Desktop 会话记录，才允许接入。插件不会把桌面应用的进程交给 Host 终止。
- 新建时 Host 在已使用且受信任的项目目录中独占创建全新的本地记录，只含创建事件和标题。通过 `claude://resume?session=<uuid>` 导入。恢复时要求原会话记录唯一，使用 `claude://code/continue?session=local_<uuid>`。桌面 ID 可以与 Claude Code ID 不同。不会用恢复命令导入一份终端历史来代替缺失的桌面对话。
- 链接只携带经过格式检查的标识符。Host 在内存中匹配启动请求和实际注册，保留原有的去重和超时处理。协议中的 `tui` 表示前台交互模式。服务端等目标会话上线后才确认就绪。手机启动失败时不会再另开终端，也不会代为信任目录、切换供应商或写入凭据。

## 限制和验证

这是基于 Windows Desktop 本地文件布局与深链接的实验性适配。布局变化、存在多份配置、目录经联接或符号链接重定向、项目未确认、记录已归档或有歧义时，手机可能无法打开。桌面应用未接收新建请求时，磁盘上可能留下只含创建信息的空记录。Host 不会自动删除原生文件。请先检查桌面端和会话列表，避免重复新建。

原型在 Windows 使用第三方 API 配置的本地 Code 上做过手机联调。当前实现用合成数据测试，官方订阅登录、其他桌面版本以及跨账号场景仍需实机验证。多配置时会拒绝自动选择。

- [启动器及原生记录测试](../../packages/host/src/claude-desktop.test.ts) 覆盖新建、恢复、重复请求、权限边界和命令投递。
- [插件测试](../../packages/claude-mod/tests/desktop.test.ts) 覆盖旧版兼容、延迟注册、会话切换与审批。
- 在仓库根目录可运行 `npx vitest run packages/host/src/claude-desktop.test.ts --maxWorkers=1` 与 `claude plugin test ./packages/claude-mod`。兼容策略见 [ADR-0064](0064-protocol-compatibility.md)。
