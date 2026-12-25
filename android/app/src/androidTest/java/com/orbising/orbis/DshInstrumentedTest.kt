// Orbis 测试用途（场景与判定见本文件断言）：
// - 新建会话 Agent 选择与 DSH 标准/自定义 agentPresets 会话模式选择（S20、V12、V16、V18）
// - 顶栏会话配置 / 底栏当前会话权限 / 首轮锁定 / 中英文多语言与真实 dsh web E2EE 联调（S12、S17、V05、V08、V12、V17）
package com.orbising.orbis

import android.content.Context
import android.graphics.Bitmap
import android.util.Base64
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import android.view.KeyEvent
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DshInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun waitCondition(timeoutMs: Long, message: () -> String, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            compose.waitForIdle()
            if (predicate()) return
            Thread.sleep(200)
        }
        compose.waitForIdle()
        assertTrue(message(), predicate())
    }

    private fun waitCondition(timeoutMs: Long, message: String, predicate: () -> Boolean) =
        waitCondition(timeoutMs, { message }, predicate)

    @Test fun selectsLaunchableDeepSeekBeforeBackendReadyAndCreatesSessionInChosenDirectory() {
        AppLocalization.configure(ApplicationProvider.getApplicationContext())
        AppLocalization.select(AppLanguage.Chinese)
        var created: Pair<String, String>? = null
        compose.setContent { OrbisTheme { SessionDraftCard(
            state = RemoteState(hostId = "paired-host", connection = RelayConnection.ONLINE, e2eReady = true,
                supportedAgents = setOf("pi", "codex"), launchableAgents = setOf("pi", "codex", "dsh")),
            open = true, presetCwd = "D:/orbis-deepseek-harness", onBrowse = {}, onBrowseInto = {}, onBrowseUp = {},
            onSubmit = { kind, cwd, _, _, _ -> created = kind to cwd; true },
        ) } }
        compose.onNodeWithTag("draft-agent-dsh").performClick()
        capture("dsh-new-session.png")
        compose.onNode(hasSetTextAction()).performTextInput("检查工作目录")
        compose.onNodeWithTag("draft-send").performClick()
        compose.runOnIdle { assertEquals("dsh" to "D:/orbis-deepseek-harness", created) }
    }

    @Test fun answersDeepSeekPermissionThroughSharedInteractionWorkspace() {
        AppLocalization.configure(ApplicationProvider.getApplicationContext())
        AppLocalization.select(AppLanguage.Chinese)
        var answer: String? = null
        val request = PendingInteraction("dsh-approval", "dsh", "select", "DeepSeek 工具执行审批", "pwsh", listOf(
            InteractionOption("allow-once", "Allow once"), InteractionOption("reject-once", "Reject"),
        ), null)
        compose.setContent { OrbisTheme { AgentTheme(AgentBrand.DeepSeek) { InteractionWorkspace(
            listOf(request), true, emptySet(),
            respondConfirm = { _, _ -> }, respondValue = { _, value -> answer = value }, respondValues = { _, _ -> },
            respondQuestionnaire = { _, _ -> }, onCancel = {},
        ) } } }
        compose.onNodeWithText("DeepSeek 工具执行审批").assertIsDisplayed()
        capture("dsh-permission.png")
        compose.onNodeWithText("Allow once").performClick()
        compose.runOnIdle { assertEquals("allow-once", answer) }
    }

    @Test fun dshAgentPresetsDraftSessionConfigPermissionsAndEnglishLocalization() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        AppLocalization.configure(context)
        AppLocalization.select(AppLanguage.Chinese)
        try {
            val presetOptions = listOf(
                RuntimePermissionOption("standard", "标准模式", "处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。"),
                RuntimePermissionOption("chat", "聊天模式", "接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。"),
                RuntimePermissionOption("ptc", "PTC 模式", "包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。"),
                RuntimePermissionOption("data", "数据模式", "连接数据库，用自然语言完成数据探索、SQL 编写与业务分析。"),
                RuntimePermissionOption("minimal", "极简模式", "Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。"),
                RuntimePermissionOption("cordis", "创造模式", "用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。"),
                RuntimePermissionOption("computer-use", "电脑操控", "Windows 桌面操控子智能体"),
            )
            val permPresetOptions = listOf(
                RuntimePermissionOption("workspace-write", "工作区可写"),
                RuntimePermissionOption("read-only", "只读"),
            )
            val catalog = SessionConfigurationCatalog(
                binding = "dsh:/work/demo",
                defaults = SessionConfigurationValues(
                    model = "deepseek-chat",
                    permissions = mapOf("agent-preset" to "standard", "permission-preset" to "workspace-write"),
                ),
                models = listOf(SessionConfigurationModel("deepseek-chat", "DeepSeek Chat")),
                permissions = listOf(
                    RuntimePermissionSetting(id = "agent-preset", label = "会话模式", currentValue = "standard", options = presetOptions),
                    RuntimePermissionSetting(id = "permission-preset", label = "会话权限预设", currentValue = "workspace-write", options = permPresetOptions),
                ),
            )
            val proposedState = mutableStateOf(
                SessionConfigurationValues(
                    model = "deepseek-chat",
                    permissions = mapOf("agent-preset" to "standard", "permission-preset" to "workspace-write"),
                ),
            )
            val draftOpen = mutableStateOf(false)
            val sheetMode = mutableStateOf("none") // "none" | "editable" | "busy" | "locked"
            val currentSetting = mutableStateOf<String?>(null)
            var lastSlash: Pair<String, String>? = null

            compose.setContent {
                val values = proposedState.value
                val snapshot = SessionConfigurationSnapshot(
                    agentKind = "dsh",
                    cwd = "/work/demo",
                    binding = "dsh:/work/demo",
                    revision = 1L,
                    values = catalog.defaults,
                    catalog = catalog,
                )
                val disabledReason = when (sheetMode.value) {
                    "busy" -> "会话配置正在更新或恢复，请稍后重试。"
                    "locked" -> "当前会话已开始对话，会话模式已固定；如需使用其他模式请新建会话。"
                    else -> null
                }
                val livePerm = RuntimePermissionManagement(
                    summary = "电脑操控 · 工作区可写，文件范围未知，审批策略未知",
                    details = "会话模式：电脑操控。",
                    tone = "restricted",
                    settings = listOf(
                        RuntimePermissionSetting(id = "agent-preset", label = "会话模式", currentValue = "computer-use", disabledReason = disabledReason, options = presetOptions),
                        RuntimePermissionSetting(id = "permission-preset", label = "会话权限预设", currentValue = "workspace-write", options = permPresetOptions),
                    ),
                )
                val rt = RuntimeSummary(
                    runtimeId = "dsh:s-fixture",
                    name = "DeepSeek Harness Web",
                    cwd = "/work/demo",
                    status = "idle",
                    sessionId = "dsh:s-fixture",
                    agentKind = "dsh",
                    model = RuntimeModelInfo("deepseek", "deepseek-chat", "DeepSeek Chat"),
                    permissionManagement = livePerm,
                )
                val commands = buildList {
                    add(
                        RuntimeSlashCommand(
                            name = "model",
                            source = "builtin",
                            argument = RuntimeSlashCommandArgument(
                                kind = "select",
                                required = true,
                                options = listOf(RuntimeSlashCommandOption("deepseek-chat", "DeepSeek Chat")),
                            ),
                        ),
                    )
                    if (sheetMode.value == "editable") {
                        add(
                            RuntimeSlashCommand(
                                name = "mode",
                                source = "builtin",
                                description = "会话模式",
                                argument = RuntimeSlashCommandArgument(
                                    kind = "select",
                                    required = true,
                                    options = presetOptions.map { RuntimeSlashCommandOption(it.value, it.label, it.description) },
                                ),
                            ),
                        )
                    }
                }
                val remoteState = RemoteState(
                    hostId = "paired-host",
                    connection = RelayConnection.ONLINE,
                    e2eReady = true,
                    sessionConfigurationSupported = true,
                    supportedAgents = setOf("pi", "codex", "dsh"),
                    launchableAgents = setOf("pi", "codex", "dsh"),
                    selectedRuntimeId = rt.runtimeId,
                    runtimes = mapOf(rt.runtimeId to rt),
                    capabilities = mapOf(rt.runtimeId to RuntimeCapabilities(commands)),
                    sessionConfiguration = SessionConfigurationState(
                        agentKind = "dsh",
                        cwd = "/work/demo",
                        snapshot = snapshot,
                        proposed = values,
                    ),
                )
                OrbisTheme(darkTheme = false) {
                    Column {
                        Box(Modifier.width(210.dp)) {
                            RuntimePermissionsStatus(
                                permissionManagement = livePerm,
                                connected = true,
                                idle = true,
                            )
                        }
                        SessionDraftCard(
                            state = remoteState,
                            open = draftOpen.value,
                            presetCwd = "/work/demo",
                            onBrowse = {},
                            onBrowseInto = {},
                            onBrowseUp = {},
                            onSaveConfiguration = { proposedState.value = it },
                            onSubmit = { _, _, _, _, _ -> true },
                        )
                    }
                    if (sheetMode.value != "none") {
                        SessionModelConfigurationSheet(
                            state = remoteState,
                            runtimeId = rt.runtimeId,
                            onClose = { sheetMode.value = "none"; currentSetting.value = null },
                            setting = currentSetting.value,
                            onSettingChange = { currentSetting.value = it },
                            onSelect = { name, v -> lastSlash = name to v; "cmd-1" },
                            onVerify = {},
                        )
                    }
                }
            }
            compose.waitForIdle()

            // 1) Bottom permission pill stays strictly 1-line at 210dp width
            val layouts = mutableListOf<TextLayoutResult>()
            compose.onNodeWithContentDescription("当前会话权限")
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
            assertEquals("DSH bottom permission summary pill must stay 1 line", 1, layouts.first().lineCount)

            // 2) Draft card selects DSH, opens 会话模式 picker with custom user modes, and 新会话权限 does NOT duplicate agent-preset
            compose.runOnIdle { draftOpen.value = true }
            compose.waitForIdle()
            compose.onNodeWithTag("draft-agent-dsh").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("draft-config-mode").assertIsDisplayed().performClick()
            compose.onNodeWithTag("draft-mode-option-data").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("draft-mode-option-computer-use").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("Windows 桌面操控子智能体").assertIsDisplayed()
            compose.onNodeWithTag("draft-mode-option-computer-use").performClick()
            compose.runOnIdle {
                assertEquals("computer-use", proposedState.value.permissions["agent-preset"])
            }
            compose.onNodeWithTag("draft-config-mode-value", useUnmergedTree = true).assertTextEquals("电脑操控")

            compose.onNodeWithTag("draft-config-permissions").performClick()
            compose.onNodeWithTag("permission-tab-agent-preset").assertDoesNotExist()
            compose.onNodeWithTag("permission-tab-permission-preset").assertIsDisplayed()
            compose.onNodeWithTag("permission-option-permission-preset-read-only").performClick()
            compose.onNodeWithText("应用到新会话").performClick()
            compose.runOnIdle {
                assertEquals("computer-use", proposedState.value.permissions["agent-preset"])
                assertEquals("read-only", proposedState.value.permissions["permission-preset"])
            }

            // 3) SessionModelConfigurationSheet distinguishes editable vs temporary busy vs permanently locked
            compose.runOnIdle { draftOpen.value = false; sheetMode.value = "editable" }
            compose.waitForIdle()
            compose.onNodeWithTag("session-config-mode").assertIsEnabled().assertTextContains("会话模式（电脑操控）")
            compose.onNodeWithTag("session-config-mode").performClick()
            compose.onNodeWithTag("session-config-option-data").performScrollTo().assertIsDisplayed().performClick()
            compose.runOnIdle {
                assertEquals("mode" to "data", lastSlash)
                assertEquals("none", sheetMode.value)
            }

            // Busy while idle must NOT claim "· 已固定"
            compose.runOnIdle { currentSetting.value = null; sheetMode.value = "busy" }
            compose.waitForIdle()
            compose.onNodeWithTag("session-config-mode").assertIsNotEnabled().assertTextEquals("会话模式（电脑操控）")

            // Permanently locked after turn 1 MUST display "· 已固定"
            compose.runOnIdle { sheetMode.value = "locked" }
            compose.waitForIdle()
            compose.onNodeWithTag("session-config-mode").assertIsNotEnabled().assertTextEquals("会话模式（电脑操控 · 已固定）")

            // 4) English localization translates built-in presets while preserving user-developed preset names/descriptions verbatim
            compose.runOnIdle {
                sheetMode.value = "none"
                draftOpen.value = true
                proposedState.value = proposedState.value.copy(permissions = mapOf("agent-preset" to "standard", "permission-preset" to "workspace-write"))
                AppLocalization.select(AppLanguage.English)
            }
            compose.waitForIdle()
            compose.onNodeWithTag("draft-config-mode-value", useUnmergedTree = true).assertTextEquals("Standard mode")
            compose.onNodeWithTag("draft-config-mode").performClick()
            compose.onNodeWithText("Chat mode").assertIsDisplayed()
            compose.onNodeWithTag("draft-mode-option-data").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("数据模式").assertIsDisplayed()
            compose.onNodeWithTag("draft-mode-option-computer-use").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("电脑操控").assertIsDisplayed()
            compose.onNodeWithText("Windows 桌面操控子智能体").assertIsDisplayed()
            compose.onNodeWithTag("draft-mode-option-standard").performScrollTo().performClick()

            compose.runOnIdle { draftOpen.value = false; sheetMode.value = "locked" }
            compose.waitForIdle()
            compose.onNodeWithTag("session-config-mode").assertIsNotEnabled().assertTextEquals("Session mode (电脑操控 · fixed)")
            capture("00-android-dsh-english-locked.png")
        } finally {
            AppLocalization.select(AppLanguage.Chinese)
        }
    }

    @Test fun liveDshAgentPresetsEndToEnd() {
        val arguments = InstrumentationRegistry.getArguments()
        val raw = arguments.getString("pairingPayloadBase64")?.let { encoded ->
            runCatching {
                String(Base64.decode(encoded, Base64.URL_SAFE or Base64.NO_WRAP))
            }.getOrNull()
        }
        assumeTrue("Requires pairingPayloadBase64 from live DSH E2E runner", !raw.isNullOrBlank())

        val payload = Json.parseToJsonElement(raw!!).jsonObject
        val initialRelayUrl = payload.getValue("relayUrl").jsonPrimitive.content
        val relayPort = java.net.URI(initialRelayUrl).port
        val code = payload.getValue("code").jsonPrimitive.content
        val hostId = payload.getValue("hostId").jsonPrimitive.content
        val defaultWorkspace = arguments.getString("defaultWorkspace") ?: "/tmp"

        val probeClient = OkHttpClient()
        var verifiedRelayUrl: String? = null
        for (hostCandidate in listOf("127.0.0.1", "10.0.2.2")) {
            val attempt = runCatching {
                probeClient.newCall(Request.Builder().url("http://$hostCandidate:$relayPort/").get().build()).execute().use { it.code }
            }
            if (attempt.isSuccess) {
                verifiedRelayUrl = "ws://$hostCandidate:$relayPort"
                break
            }
        }
        checkNotNull(verifiedRelayUrl) { "No reachable relay on port $relayPort" }
        val finalRaw = buildJsonObject {
            for ((k, v) in payload) {
                if (k == "relayUrl") put(k, JsonPrimitive(verifiedRelayUrl)) else put(k, v)
            }
        }.toString()

        val base = ApplicationProvider.getApplicationContext<Context>()
        val app = IsolatedTestApplication(base, prefix = "dsh-presets-live")
        val owner = ViewModelStore()
        lateinit var model: RemoteViewModel
        var focusManager: FocusManager? = null

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            OrbisAppModeState.select(app, OrbisAppMode.Classic)

            compose.runOnIdle {
                model = RemoteViewModel(app)
                owner.put("dsh-presets-live", model)
            }

            compose.setContent {
                focusManager = LocalFocusManager.current
                val state by model.state.collectAsState()
                val homeUi by model.homeUi.collectAsState()
                val pairingError by model.pairingError.collectAsState()
                val pairingInProgress by model.pairingInProgress.collectAsState()
                OrbisTheme(darkTheme = false) {
                    Box(Modifier.fillMaxSize()) {
                        RemoteApp(
                            state = state,
                            hosts = homeUi.hosts,
                            pairingError = pairingError,
                            pairingInProgress = pairingInProgress,
                            model = model,
                            homeUi = homeUi,
                        )
                    }
                }
            }
            compose.waitForIdle()

            // 1) E2EE pair against real RelayServer + HostService + real dsh web
            compose.runOnIdle {
                model.pair(verifiedRelayUrl, code, finalRaw)
            }
            waitCondition(
                45_000,
                {
                    "E2EE pairing should complete and expose launchable dsh agent (err=${model.pairingError.value}, e2e=${model.state.value.e2eReady}, hostId=${model.state.value.hostId}, launchable=${model.state.value.launchableAgents})"
                },
            ) {
                model.pairingError.value == null &&
                    model.state.value.e2eReady &&
                    model.state.value.hostId == hostId &&
                    model.state.value.launchableAgents?.contains("dsh") == true
            }
            assertNull(model.pairingError.value)
            capture("01-android-dsh-home-paired.png")

            // 2) Open New Session -> select DeepSeek -> pick defaultWorkspace -> verify all 7 agentPresets (5 built-in + 2 custom)
            compose.onNodeWithTag("home-new-session").performClick()
            waitCondition(15_000, "DeepSeek icon should appear in SessionDraftCard") {
                compose.onAllNodes(hasTestTag("draft-agent-dsh")).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithTag("draft-agent-dsh").performClick()
            compose.onNodeWithTag("draft-directory").performClick()
            compose.runOnIdle { model.browseSessions(defaultWorkspace) }
            waitCondition(15_000, "Directory browser should load defaultWorkspace") {
                val browse = model.state.value.sessionBrowse
                browse != null && !browse.isLoading && browse.error == null && browse.path == defaultWorkspace
            }
            compose.onNodeWithText("使用此目录").performClick()

            waitCondition(
                25_000,
                {
                    val cfg = model.state.value.sessionConfiguration
                    "DSH sessionConfiguration should load 7 agent-preset options (req=${cfg.requestId}, err=${cfg.error}, snap=${cfg.snapshot?.catalog?.permissions?.map { "${it.id}:${it.options.map { o -> o.value }}" }})"
                },
            ) {
                val cfg = model.state.value.sessionConfiguration
                val snap = cfg.snapshot
                val modeSetting = snap?.catalog?.permissions?.firstOrNull { it.id == "agent-preset" }
                cfg.requestId == null &&
                    cfg.error == null &&
                    cfg.cwd == defaultWorkspace &&
                    snap?.agentKind == "dsh" &&
                    modeSetting?.options?.map { it.value } == listOf(
                        "standard", "chat", "ptc", "data", "minimal", "cordis", "computer-use",
                    )
            }
            compose.onNodeWithTag("draft-config-mode-value", useUnmergedTree = true).assertTextEquals("标准模式")

            // Open draft mode picker, verify custom modes 数据模式 & 电脑操控, and pick 电脑操控
            compose.onNodeWithTag("draft-config-mode").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("draft-mode-option-data").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("draft-mode-option-computer-use").performScrollTo().assertIsDisplayed()
            capture("02-android-dsh-draft-mode-picker.png")
            compose.onNodeWithTag("draft-mode-option-computer-use").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("draft-config-mode-value", useUnmergedTree = true).assertTextEquals("电脑操控")

            // Open draft 新会话权限 and verify agent-preset is NOT duplicated there
            compose.onNodeWithTag("draft-config-permissions").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("permission-tab-agent-preset").assertDoesNotExist()
            compose.onNodeWithTag("permission-tab-permission-preset").assertIsDisplayed()
            compose.onNodeWithText("收起").performClick()
            compose.waitForIdle()
            capture("03-android-dsh-draft-ready-computer-use.png")

            // 3) Launch blank DSH session in custom user mode 电脑操控
            compose.runOnIdle { focusManager?.clearFocus(force = true) }
            waitCondition(10_000, "draft-send should be enabled for blank DSH launch") {
                runCatching { compose.onNodeWithTag("draft-send").assertIsEnabled(); true }.getOrDefault(false)
            }
            compose.onNodeWithTag("draft-send").performSemanticsAction(SemanticsActions.OnClick)

            var dshRuntimeId: String? = null
            waitCondition(
                35_000,
                {
                    val st = model.state.value
                    "Blank DSH session should launch in computer-use mode (selected=${st.selectedRuntimeId}, runtimes=${st.runtimes.values.map { "${it.runtimeId}:${it.status}:${it.permissionManagement?.summary}" }}, launchErr=${st.sessionConfiguration.launchError})"
                },
            ) {
                val st = model.state.value
                val rt = st.runtimes[st.selectedRuntimeId]?.takeIf { it.agentKind == "dsh" }
                if (rt != null) dshRuntimeId = rt.runtimeId
                val preset = rt?.permissionManagement?.settings?.firstOrNull { it.id == "agent-preset" }
                val cmds = rt?.let { st.capabilities[it.runtimeId]?.commands }.orEmpty()
                rt?.status == "idle" &&
                    preset?.currentValue == "computer-use" &&
                    preset.disabledReason == null &&
                    rt.permissionManagement?.summary?.startsWith("电脑操控 · ") == true &&
                    cmds.any { it.name == "mode" }
            }
            val rtId = checkNotNull(dshRuntimeId)

            val pillLayouts = mutableListOf<TextLayoutResult>()
            compose.onNodeWithContentDescription("当前会话权限")
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(pillLayouts) }
            assertEquals("Live DSH bottom permission summary pill must stay 1 line", 1, pillLayouts.first().lineCount)
            capture("04-android-dsh-blank-session-computer-use.png")

            // 4) Pre-Turn-1 Switch 1: top-bar 会话配置 -> 会话模式（电脑操控） -> switch to custom 数据模式 via /mode
            compose.onNodeWithTag("session-model-entry").performClick()
            compose.waitForIdle()
            compose.onNodeWithText("会话配置").assertIsDisplayed()
            compose.onNodeWithTag("session-config-mode").performScrollTo().assertIsEnabled()
                .assertTextEquals("会话模式（电脑操控）")
            compose.onNodeWithTag("session-config-mode").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("session-config-option-data").performScrollTo().assertIsDisplayed()
            capture("05-android-dsh-session-config-modes.png")
            compose.onNodeWithTag("session-config-option-data").performClick()

            waitCondition(20_000, "Live /mode switch to custom 数据模式 should update dsh web and permission summary") {
                val rt = model.state.value.runtimes[rtId]
                rt?.permissionManagement?.settings?.firstOrNull { it.id == "agent-preset" }?.currentValue == "data" &&
                    rt.permissionManagement?.summary?.startsWith("数据模式 · ") == true
            }

            // 5) Pre-Turn-1 Switch 2: bottom 当前会话权限 -> switch to built-in PTC 模式 via permissions.update
            compose.onNodeWithContentDescription("当前会话权限").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("permission-tab-agent-preset").assertIsDisplayed()
            compose.onNodeWithTag("permission-option-agent-preset-ptc").performScrollTo().performClick()
            compose.onNodeWithText("应用到当前会话").performClick()

            waitCondition(20_000, "Live permissions.update switch to PTC 模式 should update dsh web and auto-close sheet") {
                val rt = model.state.value.runtimes[rtId]
                val sheetGone = compose.onAllNodesWithText("应用到当前会话").fetchSemanticsNodes().isEmpty()
                sheetGone &&
                    rt?.permissionManagement?.settings?.firstOrNull { it.id == "agent-preset" }?.currentValue == "ptc" &&
                    rt.permissionManagement?.summary?.startsWith("PTC 模式 · ") == true
            }
            capture("06-android-dsh-switched-to-ptc.png")

            // 6) Send Turn 1 message -> real dsh web executes against loopback SSE LLM -> locks agentPresetSelectable = false
            compose.onNode(hasSetTextAction() and !hasAnyAncestor(hasTestTag("drawer-panel")))
                .performTextInput("测试首轮对话后锁定会话模式")
            compose.waitForIdle()
            compose.onNodeWithContentDescription("发送").performClick()
            compose.runOnIdle { focusManager?.clearFocus(force = true) }

            waitCondition(
                40_000,
                {
                    val st = model.state.value
                    val rt = st.runtimes[rtId]
                    val msgs = st.conversations[rtId]?.messages.orEmpty()
                    "Real dsh web should finish Turn 1 and lock agentPresetSelectable (status=${rt?.status}, preset=${rt?.permissionManagement?.settings?.firstOrNull { it.id == "agent-preset" }}, msgs=${msgs.map { "${it.role}:${it.content.joinToString { c -> c.text.orEmpty() }}" }})"
                },
            ) {
                val st = model.state.value
                val rt = st.runtimes[rtId]
                val msgs = st.conversations[rtId]?.messages.orEmpty()
                val hasReply = msgs.any { m ->
                    m.role == "assistant" && m.content.any { it.text?.contains("DSH_LIVE_PRESET_OK") == true }
                }
                val preset = rt?.permissionManagement?.settings?.firstOrNull { it.id == "agent-preset" }
                val cmds = st.capabilities[rtId]?.commands.orEmpty()
                rt?.status == "idle" &&
                    hasReply &&
                    preset?.currentValue == "ptc" &&
                    preset.disabledReason == "当前会话已开始对话，会话模式已固定；如需使用其他模式请新建会话。" &&
                    cmds.none { it.name == "mode" }
            }
            capture("07-android-dsh-turn1-reply.png")

            // 7) Verify Post-Turn-1 Lock in both top-bar 会话配置 and bottom 当前会话权限
            compose.onNodeWithTag("session-model-entry").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("session-config-mode").performScrollTo()
                .assertIsNotEnabled()
                .assertTextEquals("会话模式（PTC 模式 · 已固定）")
            capture("08-android-dsh-post-turn-config-locked.png")
            InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
            compose.waitForIdle()

            compose.onNodeWithContentDescription("当前会话权限").performClick()
            compose.waitForIdle()
            compose.onNodeWithText("当前不可修改").assertIsDisplayed()
            compose.onNodeWithContentDescription("查看当前不可修改说明").performClick()
            compose.waitForIdle()
            compose.onNodeWithText("当前会话已开始对话，会话模式已固定", substring = true).assertIsDisplayed()
            compose.onNodeWithText("知道了").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("permission-option-agent-preset-standard").assertIsNotEnabled()
            // Meanwhile permission-preset tab remains editable!
            compose.onNodeWithTag("permission-tab-permission-preset").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("permission-option-permission-preset-read-only").assertIsEnabled()
            capture("09-android-dsh-post-turn-permissions-locked.png")
            compose.onNodeWithText("收起").performClick()
            compose.waitForIdle()
        } finally {
            AppLocalization.select(AppLanguage.Chinese)
            InstrumentationRegistry.getInstrumentation().runOnMainSync { owner.clear() }
            app.dispose()
        }
    }

    private fun capture(name: String) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        compose.waitForIdle()
        Thread.sleep(300)
        val root = File(instrumentation.targetContext.getExternalFilesDir(null), "dsh-verification").apply { mkdirs() }
        val fileName = if (name.endsWith(".png")) name else "$name.png"
        instrumentation.uiAutomation.takeScreenshot()?.useBitmap { bitmap ->
            File(root, fileName).outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
    }

    private inline fun Bitmap.useBitmap(block: (Bitmap) -> Unit) {
        try {
            block(this)
        } finally {
            recycle()
        }
    }
}
