# ADR-0124：统一双模语音交互、工作区代码符号对齐与独立可选云语音（VOICE-V2）

日期：2026-12-22

Status: accepted

关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)。

## 背景与问题

现有移动端语音输入在聊天页（Chat Composer）与远程桌面页（Remote Desktop）之间存在明显的操作割裂与识别短板：

1. **双场景手势与 UI 割裂**：远程桌面已支持长按即说（`<64pt/dp` 松手上屏、`>=64pt/dp` 滑开取消）与轻点（`<=340ms`）锁定免提，而聊天页仍停留在“点一下开始、再点一下结束”的纯开关模式，缺乏取消出口、无实时麦克风音量波形反馈、录音期间锁死输入框（`allowsHitTesting(false)`）且每次追录强制插入 `\n` 换行，顶部裸文字状态行还会造成输入区高度跳变（Android 甚至在输入框外重复渲染两行转写文本）。
2. **远程桌面胶囊小屏拥挤**：免提态单行堆叠 8 个元素，375pt 窄屏下实时转写文本被严重挤压；事后 3.6s 回执胶囊同时展示功能重叠的多个退格/剪贴板芯片。
3. **中英代码混输与工作区符号失准**：系统原生 `SFSpeechRecognizer` / `android.speech.SpeechRecognizer` 绑定单一语种（Android 端此前亦未向系统 `RecognizerIntent` 注入 `EXTRA_BIASING_STRINGS` 偏置词表），常将口述文件名与分支（如“voice input controller 点 swift”、“feat 斜杠 voice 杠 pipeline”）转写为零散小写词组。
4. **资源与计费信任边界**：桌面 Host 严守轻量常驻内存预算（ADR-0104），不宜打包或常驻数 GB 的本地语音/大语言模型；同时语音输入在默认状态下必须保持 **¥0 完全免费且开箱即用**，严禁静默复用用户为聊天 Agent 配置的付费 Provider 密钥。

## 决策

### 1. 零成本默认底座（¥0 · 0 MB 本地模型增量）

- **Host 工作区脱敏符号摘要（`voice.workspace.v1`）**：
  - 设备在 `device.features` 中声明 `voice.workspace.v1` 后，Host 在 `device.ready` 中回显该特性并受理 `voice.workspace.request`（仅按已注册 `runtimeId` 的权威 `cwd` 或当前活跃会话工作区读取，不接受手机端传入任意路径）。
  - Host 通过无 `GIT_*` 污染的子进程提取当前工作区最多 40 个高信噪比活跃文件名、最多 24 个本地 Git 分支名以及包管理器类型（`pnpm` / `yarn` / `bun` / `npm`），带 15 秒内存缓存。
  - **严格敏感路径过滤**：凡路径或文件名匹配 `.env*`、`*secret*`、`*key*`、`*token*`、`*credential*`、`*password*`、`*.pem`、`*.p12`、`*.pfx`、`*.kdbx`、`*.keychain*`、`id_rsa*`、`id_ed25519*`，一律在 Host 侧剔除，且绝不读取任何文件内容。
- **仅作用于语音通道的确定性符号对齐器（`VoiceWorkspaceAligner`）**：
  - 双端在语音定稿后执行 `<0.5ms` 的本地确定性对齐：消除独立语气词、规整口述代码后缀与操作符（`点 swift` → `.swift`、`斜杠` → `/`、`杠杠` → `--`）、大小写与分词无关地对齐当前工作区活跃文件名（如 `voice input controller.swift` → `VoiceInputController.swift`）、按归一化编辑相似度（`>= 0.75`）模糊对齐当前 Git 分支名，并按项目锁文件归一 `pnpm test` 等常用命令。
  - **严格触发边界**：仅对 Orbis 语音录入的文本执行自动对齐，**绝不修改用户手打或系统键盘输入的字符**；聊天页一旦发生口癖清洗或代码符号对齐，内联提供一键 `还原识别原文` 芯片。
- **系统免费识别增强**：Android 13+（API 33+）向 `RecognizerIntent` 注入 `EXTRA_BIASING_STRINGS` 工作区偏置词表，并平滑提取 `onRmsChanged` 实时音量包络；iOS 从 `AVAudioPCMBuffer` 实时采样归一化 RMS 音量包络并注入动态工作区 `contextualStrings`。

### 2. 独立自愿的可选云语音通道（Isolated Cloud Voice BYOK）

- 在设置页「对话」分组提供极简入口 `语音输入`（默认显示 `系统免费识别`）。
- 用户可自愿开启**完全独立于聊天 Agent Provider** 的专用云语音识别配置（密钥仅保存在本机 iOS Keychain `orbis.cloudVoiceAPI.v1` / Android Keystore 加密存储 `orbis-cloud-voice.v1`，绝不读取或挪用任何 Agent 供应商凭据）。
- 内置中立预设（Groq `whisper-large-v3-turbo`、SiliconFlow `Qwen/Qwen3-ASR-1.7B`、OpenAI `gpt-transcribe` 及自定义 OpenAI 兼容 `/audio/transcriptions` 接口），复用 Keep-Alive HTTPS 连接池传输内存中生成的 16 kHz 单声道音频（零磁盘持久化录音文件）。
- **智能按需口误消解与防抢答熔断**：默认仅执行单次声学转写 + 本地 `0.3ms` 工作区符号对齐（端到端约 `250–350ms`）；仅当用户开启智能改口消解且转写文本命中明确口误改口词（`不对` / `哦不是` / `算了改成` / `说错了`）时才调用极速清洗接口，并强制 `<raw_transcript>` 边界隔离、`temperature=0` 与 `[0.22, 1.80]` 长度比例熔断。
- **25 KB 内存瞬时重转（防白说兜底）**：云语音若因弱网波动超时，内存中暂存最近一条语音音频缓冲（上屏成功或开始下次录音即刻清零释放），胶囊内直接提供 `重转` 与 `改用本机识别` 快捷恢复，避免长段口述丢失。

### 3. 全场景手势统一与同心胶囊 UI（遵循 ADR-0070 `CAPSULE-OPTICAL-01`）

- **聊天页与远程桌面 1:1 统一双模手势**：
  - **长按即说（`>340ms`）**：按住立即收音，按钮附近（`<64pt/dp`）松手安全落字（绝不自动发送或自动敲回车），向外滑开（`>=64pt/dp`）伴随触觉反馈切换危险红 `松手取消`，松手即完整丢弃本次语音。
  - **轻点免提（`<=340ms` 且位移 `<24pt/dp`）**：锁定免提模式，胶囊展示实时 4 柱声波条、语言切换徽章 `[中/EN/Auto]` 以及清晰的取消/完成动作；无障碍激活保持标准单击开关兼容。
- **聊天页不锁框、光标锚点拼接与运行期预草稿**：
  - 语音录入不再禁用输入框触控，也不在输入框外重复堆叠多行裸文本；支持在当前光标/选区位置智能拼接（中英文词界自动补单空格，不再强制插入 `\n`），且允许在 Agent 运行期间用语音预写下一条草稿。
  - 状态提示收敛为紧凑同心胶囊条（`voice-input-status`），内置 4 柱实时音量波形（遵循系统减少动画设置）。
- **远程桌面双层减负胶囊**：
  - Hold 模式隐藏不可交互的语言芯片；免提模式由拥挤的单行 8 元素改为清晰的上下双层结构（上层：实时 4 柱声波 + 舒展双行转写预览 + 语言徽章；下层：左 `取消 / 先编辑`、右 `⌫ / 上屏 / ↵`），保留既有全部无障碍与自动化测试标识。

## 代码与验证指针

- Host：`packages/host/src/voice-workspace.ts`、`packages/host/src/voice-workspace.test.ts`、`packages/host/src/host-service.ts`
- iOS：`ios/Orbis/Orbis/VoiceTextCleanup.swift`、`ios/Orbis/Orbis/VoiceInputController.swift`、`ios/Orbis/Orbis/ChatComposerView.swift`、`ios/Orbis/Orbis/RemoteDesktopView.swift`、`ios/Orbis/Orbis/StatusViews.swift`、`ios/Orbis/Orbis/SecureStore.swift`
- Android：`android/app/src/main/java/com/orbising/orbis/VoiceTextCleanup.kt`、`android/app/src/main/java/com/orbising/orbis/VoiceInputController.kt`、`android/app/src/main/java/com/orbising/orbis/MainActivity.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteDesktopScreen.kt`、`android/app/src/main/java/com/orbising/orbis/DesignSettings.kt`
