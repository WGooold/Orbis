package com.orbising.orbis

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Rule
import org.junit.Test

/**
 * UI & UX screenshot acceptance test for Bot multi-engine backends
 * (orbis / claude / codex / agy / pi) across Light & Dark appearances.
 */
class BotMultiEngineInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun buildMultiEngineFixture(): Pair<RemoteState, List<HostSnapshot>> {
        val engines = listOf(
            BotEngineOptionUi(kind = "orbis", label = "Orbis Bot", ready = true),
            BotEngineOptionUi(kind = "claude", label = "Claude Code", ready = true),
            BotEngineOptionUi(kind = "codex", label = "Codex", ready = true),
            BotEngineOptionUi(kind = "agy", label = "Antigravity", ready = false, reason = "待登录"),
            BotEngineOptionUi(kind = "pi", label = "Pi", ready = false, reason = "未安装"),
        )
        val bots = listOf(
            BotSummaryUi(
                id = "default",
                name = "Orbis Bot",
                specialty = "电脑常驻总管",
                avatarId = "mochi",
                enabled = true,
                status = "idle",
                engineKind = "claude",
                runtimeId = "orbis-bot",
                homeDir = "/Users/dev/.orbis/bot",
                runningCount = 1,
                needsYouCount = 0,
                isDefault = true,
                projectDirs = emptyList(),
            ),
            BotSummaryUi(
                id = "reviewer",
                name = "审查助手",
                specialty = "严查边界条件与回归",
                avatarId = "loupe",
                enabled = true,
                status = "needs_you",
                engineKind = "codex",
                runtimeId = "orbis-bot:reviewer",
                homeDir = "/Users/dev/.orbis/bots/reviewer",
                runningCount = 0,
                needsYouCount = 2,
                isDefault = false,
                projectDirs = listOf("/Projects/orbis"),
            ),
            BotSummaryUi(
                id = "design-guard",
                name = "设计规范守护",
                specialty = "跨端视觉一致性",
                avatarId = "boba",
                enabled = true,
                status = "running",
                engineKind = "orbis",
                runtimeId = "orbis-bot:design-guard",
                homeDir = "/Users/dev/.orbis/bots/design-guard",
                runningCount = 1,
                needsYouCount = 0,
                isDefault = false,
                projectDirs = listOf("/Projects/orbis-mobile", "/Projects/website"),
            ),
            BotSummaryUi(
                id = "release-ops",
                name = "发版巡检",
                specialty = "签名与构建检查",
                avatarId = "rocket",
                enabled = true,
                status = "idle",
                engineKind = "pi",
                runtimeId = "orbis-bot:release-ops",
                homeDir = "/Users/dev/.orbis/bots/release-ops",
                runningCount = 0,
                needsYouCount = 0,
                isDefault = false,
                projectDirs = listOf("/Projects/release-pipeline"),
            ),
        )
        val permMgmt = RuntimePermissionManagement(
            summary = "手动审批",
            details = "敏感工具调用前请求确认",
            tone = "restricted",
            settings = listOf(
                RuntimePermissionSetting(
                    id = "permissionMode",
                    label = "权限模式",
                    currentValue = "default",
                    options = listOf(
                        RuntimePermissionOption("default", "手动审批", "敏感工具调用前请求确认"),
                        RuntimePermissionOption("acceptEdits", "允许编辑", "自动允许工作区文件修改"),
                        RuntimePermissionOption("bypassPermissions", "跳过权限检查", "完全放行本会话工具调用"),
                    ),
                ),
            ),
        )
        val botRuntime = RuntimeSummary(
            runtimeId = "orbis-bot",
            name = "Orbis Bot",
            cwd = "/Users/dev/.orbis/bot",
            status = "idle",
            sessionId = "bot-claude-sess-1",
            agentKind = "pi",
            botRole = "foreman",
            model = RuntimeModelInfo(provider = "claude", id = "claude-sonnet-4-5", name = "Claude Sonnet 4.5"),
            thinkingLevel = "high",
            permissionManagement = permMgmt,
            domainAvailability = mapOf("permissions" to "ready"),
        )
        val caps = RuntimeCapabilities(
            commands = listOf(
                RuntimeSlashCommand(
                    name = "model",
                    description = "切换当前模型",
                    source = "builtin",
                    argument = RuntimeSlashCommandArgument(
                        kind = "select",
                        required = true,
                        options = listOf(
                            RuntimeSlashCommandOption("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                            RuntimeSlashCommandOption("claude-opus-4-5", "Claude Opus 4.5"),
                            RuntimeSlashCommandOption("claude-haiku-4-5", "Claude Haiku 4.5"),
                        ),
                    ),
                ),
                RuntimeSlashCommand(
                    name = "thinking",
                    description = "思考深度",
                    source = "builtin",
                    argument = RuntimeSlashCommandArgument(
                        kind = "select",
                        required = true,
                        options = listOf(
                            RuntimeSlashCommandOption("low", "低"),
                            RuntimeSlashCommandOption("medium", "中"),
                            RuntimeSlashCommandOption("high", "高"),
                            RuntimeSlashCommandOption("max", "极高"),
                        ),
                    ),
                ),
            ),
        )
        val snap = HostBotSnapshotUi(
            botId = "default",
            isDefault = true,
            revision = 3,
            enabled = true,
            name = "Orbis Bot",
            avatarId = "mochi",
            engineKind = "claude",
            availableEngines = engines,
            modelLabel = "Claude Sonnet 4.5",
            modelReady = true,
            thinkingLevel = "high",
            homeDir = "/Users/dev/.orbis/bot",
            runtimeId = "orbis-bot",
            sessionId = "bot-claude-sess-1",
            knownDirectories = listOf("/Projects/orbis", "/Projects/api-server", "/Projects/web-app"),
            managedRuntimeIds = setOf("orbis-bot"),
            managedSessionIds = setOf("bot-claude-sess-1"),
            soul = "你是项目总管，优先在隔离工作树中完成改动并验证。",
            memory = "当前测试项目代号为 STARLIGHT-CLAUDE-99。",
            bots = bots,
        )
        val state = RemoteState(
            hostId = "host-multi-engine",
            hostName = "工作电脑",
            e2eReady = true,
            connection = RelayConnection.ONLINE,
            path = "relay",
            supportsHostBot = true,
            selectedRuntimeId = "orbis-bot",
            conversations = mapOf("orbis-bot" to RuntimeConversation(hasLiveSnapshot = true)),
            botSnapshot = snap,
            runtimes = mapOf("orbis-bot" to botRuntime),
            capabilities = mapOf("orbis-bot" to caps),
            sessions = mapOf(
                "bot-claude-sess-1" to SessionCatalogEntry(
                    sessionId = "bot-claude-sess-1",
                    name = "Orbis Bot",
                    cwd = botRuntime.cwd,
                    modifiedAt = 20_000L,
                ),
            ),
        ).withReadyHomeFixture()
        val pairing = HostPairing(
            hostId = "host-multi-engine",
            hostName = "工作电脑",
            hostPub = "test-pub",
            pskRoot = "test-root",
            relayUrl = "wss://relay.example",
            deviceId = "dev-multi-engine",
            credential = "test-cred",
        )
        return state to listOf(HostSnapshot(pairing, state))
    }

    @Test
    fun botMultiEngineUiAndUxAcceptanceLightAndDark() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "bot-multi-engine")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app).also { owner.put("remote", it) }
        val (baseState, baseHosts) = buildMultiEngineFixture()
        var darkMode by mutableStateOf(false)
        var liveState by mutableStateOf(baseState)
        var liveHosts by mutableStateOf(baseHosts)

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            OrbisAppModeState.select(app, OrbisAppMode.Bot)

            compose.setContent {
                OrbisTheme(darkTheme = darkMode) {
                    Box(Modifier.fillMaxSize()) {
                        RemoteApp(
                            state = liveState,
                            hosts = liveHosts,
                            pairingError = null,
                            pairingInProgress = false,
                            model = model,
                        )
                    }
                }
            }
            compose.waitForIdle()

            // 1. Light & Dark: Bot Chat TopBar (Claude Code badge) + Composer permission pill
            compose.onNodeWithTag("orbis-bot-topbar-title").assertIsDisplayed()
            capture("android-01-chat-claude-badge-and-permissions-light", wholeWindow = true)
            compose.onNode(
                hasTestTag("orbis-bot-engine-badge-claude") and hasAnyAncestor(hasTestTag("orbis-bot-topbar-title")),
                useUnmergedTree = true,
            ).assertIsDisplayed()
            val permNode = compose.onNodeWithContentDescription("当前会话权限")
            permNode.assertIsDisplayed()

            compose.runOnIdle { darkMode = true }
            compose.waitForIdle()
            capture("android-01-chat-claude-badge-and-permissions-dark", wholeWindow = true)
            compose.runOnIdle { darkMode = false }
            compose.waitForIdle()

            // 2. Tap permission pill -> native permissions sheet
            permNode.performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("permission-tab-permissionMode").assertIsDisplayed()
            compose.onNodeWithTag("permission-option-permissionMode-acceptEdits").assertIsDisplayed()
            capture("android-02-chat-permissions-sheet-light", wholeWindow = true)
            InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
            compose.waitForIdle()

            // 3. Tap TopBar title -> native Model & Thinking configuration sheet
            compose.onNodeWithTag("orbis-bot-topbar-title").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("session-model-configuration").assertIsDisplayed()
            compose.onNodeWithTag("session-config-model").assertIsDisplayed()
            compose.onNodeWithTag("session-config-thinking").assertIsDisplayed()
            capture("android-03-chat-model-thinking-sheet-light", wholeWindow = true)
            compose.onNodeWithTag("session-config-model").performClick()
            compose.waitForIdle()
            compose.onNodeWithText("Claude Opus 4.5").assertIsDisplayed()
            capture("android-03b-chat-model-options-light", wholeWindow = true)
            InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
            compose.waitForIdle()

            // 4. Open Drawer -> multi-engine badges (Light & Dark)
            compose.onNodeWithTag("orbis-bot-drawer-btn").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-drawer").assertIsDisplayed()
            compose.onNode(
                hasTestTag("orbis-bot-engine-badge-codex") and hasAnyAncestor(hasTestTag("orbis-bot-drawer-item-reviewer")),
                useUnmergedTree = true,
            ).assertIsDisplayed()
            compose.onNode(
                hasTestTag("orbis-bot-engine-badge-pi") and hasAnyAncestor(hasTestTag("orbis-bot-drawer-item-release-ops")),
                useUnmergedTree = true,
            ).assertIsDisplayed()
            capture("android-04-drawer-multi-engine-badges-light", wholeWindow = true)

            compose.runOnIdle { darkMode = true }
            compose.waitForIdle()
            capture("android-04-drawer-multi-engine-badges-dark", wholeWindow = true)

            // 5. Open Create Project Bot Dialog -> 5-way engine picker (Dark & Light)
            compose.onNodeWithTag("orbis-bot-drawer-create-btn").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-create-dialog").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-engine-orbis").performScrollTo().assertIsDisplayed().assertIsEnabled()
            compose.onNodeWithTag("orbis-bot-engine-claude").performScrollTo().assertIsDisplayed().assertIsEnabled()
            compose.onNodeWithTag("orbis-bot-engine-codex").performScrollTo().assertIsDisplayed().assertIsEnabled()
            compose.onNodeWithTag("orbis-bot-engine-agy").performScrollTo().assertIsDisplayed().assertIsNotEnabled()
            compose.onNodeWithTag("orbis-bot-engine-pi").performScrollTo().assertIsDisplayed().assertIsNotEnabled()
            compose.onNodeWithTag("orbis-bot-engine-codex").performClick()
            compose.waitForIdle()
            capture("android-05-create-dialog-5-engines-dark", wholeWindow = true)

            compose.runOnIdle { darkMode = false }
            compose.waitForIdle()
            capture("android-05-create-dialog-5-engines-light", wholeWindow = true)

            compose.onNodeWithText("取消").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-drawer").performTouchInput { swipeLeft() }
            compose.waitForIdle()

            // 6. Open Bot Settings -> 5-way engine picker + confirmation dialog on save
            compose.onNodeWithTag("bot-session-actions").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings-sheet").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-engine-pi").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-engine-codex").performScrollTo().assertIsDisplayed().performClick()
            compose.waitForIdle()
            capture("android-06-settings-engine-picker-light", wholeWindow = true)

            compose.runOnIdle { darkMode = true }
            compose.waitForIdle()
            capture("android-06-settings-engine-picker-dark", wholeWindow = true)

            compose.runOnIdle { darkMode = false }
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-save").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-engine-switch-confirm").assertIsDisplayed()
            compose.onNodeWithText("切换底座将开启新对话，记忆与工作台任务会保留。").assertIsDisplayed()
            capture("android-07-confirm-engine-switch-light", wholeWindow = true)

            compose.onNodeWithText("取消").performClick()
            compose.waitForIdle()
        } finally {
            OrbisAppModeState.select(app, OrbisAppMode.DEFAULT)
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    private fun capture(name: String, wholeWindow: Boolean = false) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        compose.waitForIdle()
        if (wholeWindow) Thread.sleep(350)
        val bitmap = if (wholeWindow) checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        else compose.onRoot().captureToImage().asAndroidBitmap()
        val directory = File(context.getExternalFilesDir(null), "bot-multi-engine-qa").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use {
            bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
        }
    }
}
