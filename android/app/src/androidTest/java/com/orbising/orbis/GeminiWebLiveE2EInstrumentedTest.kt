package com.orbising.orbis

import android.content.Context
import android.graphics.Bitmap
import android.util.Base64
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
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
class GeminiWebLiveE2EInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun waitCondition(timeoutMs: Long, message: () -> String, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            compose.waitForIdle()
            if (predicate()) return
            Thread.sleep(250)
        }
        compose.waitForIdle()
        assertTrue(message(), predicate())
    }

    private fun waitCondition(timeoutMs: Long, message: String, predicate: () -> Boolean) =
        waitCondition(timeoutMs, { message }, predicate)

    private fun capture(name: String) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        compose.waitForIdle()
        Thread.sleep(350)
        val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        val directory = File(context.getExternalFilesDir(null), "gemini-web-e2e-shots").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    @Test
    fun geminiWebPermissionPillStaysSingleLineAndUnifiedConfigExposesModeAndMcp() {
        AppLocalization.configure(ApplicationProvider.getApplicationContext())
        AppLocalization.select(AppLanguage.Chinese)

        assertEquals(
            "未能定位 Gemini 网页输入框，请检查电脑端 Chrome 中的 Gemini 页面",
            geminiWebErrorText("composer_unavailable"),
        )
        assertFalse(geminiWebErrorText("composer_unavailable")!!.contains("composer_unavailable"))

        val permissionMgmt = RuntimePermissionManagement(
            summary = "任务模式, @Orbis Windows, @Orbis Cloud",
            details = "Gemini Web 会话模式与 MCP 附带",
            tone = "restricted",
            settings = listOf(
                RuntimePermissionSetting(
                    id = "geminiWeb.mode",
                    label = "执行模式",
                    currentValue = "task",
                    options = listOf(
                        RuntimePermissionOption("task", "任务模式 (Task)"),
                        RuntimePermissionOption("chat", "普通对话 (Chat)"),
                    ),
                ),
                RuntimePermissionSetting(
                    id = "geminiWeb.mcp",
                    label = "MCP 附带",
                    currentValue = "Orbis Windows",
                    options = listOf(
                        RuntimePermissionOption("none", "不附带 MCP"),
                        RuntimePermissionOption("Orbis Windows", "@Orbis Windows"),
                        RuntimePermissionOption("all", "全部已接入 MCP"),
                    ),
                ),
            ),
        )
        val runtime = RuntimeSummary(
            runtimeId = "gemini-web:ux-fixture",
            name = "orbis-core",
            cwd = "/tmp/orbis-core",
            status = "idle",
            sessionId = "gemini-web:ux-fixture",
            agentKind = GEMINI_WEB_KIND,
            model = RuntimeModelInfo("gemini-web", "auto", "Auto"),
            thinkingLevel = null,
            permissionManagement = permissionMgmt,
        )
        val commands = listOf(
            RuntimeSlashCommand(
                name = "model",
                source = "builtin",
                argument = RuntimeSlashCommandArgument(
                    kind = "select",
                    required = true,
                    options = listOf(
                        RuntimeSlashCommandOption("auto", "Auto"),
                        RuntimeSlashCommandOption("carbon", "Carbon"),
                    ),
                ),
            ),
            RuntimeSlashCommand(
                name = "mode",
                source = "builtin",
                argument = RuntimeSlashCommandArgument(
                    kind = "select",
                    required = true,
                    options = listOf(
                        RuntimeSlashCommandOption("task", "任务模式 (Task)"),
                        RuntimeSlashCommandOption("chat", "普通对话 (Chat)"),
                    ),
                ),
            ),
            RuntimeSlashCommand(
                name = "mcp",
                source = "builtin",
                argument = RuntimeSlashCommandArgument(
                    kind = "select",
                    required = true,
                    options = listOf(
                        RuntimeSlashCommandOption("Orbis Windows", "@Orbis Windows"),
                        RuntimeSlashCommandOption("all", "全部已接入 MCP"),
                    ),
                ),
            ),
        )
        val state = RemoteState(
            hostId = "fixture-host",
            e2eReady = true,
            connection = RelayConnection.ONLINE,
            geminiWebNegotiated = true,
            selectedRuntimeId = runtime.runtimeId,
            runtimes = mapOf(runtime.runtimeId to runtime),
            capabilities = mapOf(runtime.runtimeId to RuntimeCapabilities(commands)),
        )
        val cmdResults = mutableStateOf<Map<String, CommandResult>>(emptyMap())
        val sheetOpen = mutableStateOf(false)
        val setting = mutableStateOf<String?>(null)
        var lastSlash: Pair<String, String>? = null

        compose.setContent {
            OrbisTheme(darkTheme = false) {
                Box(Modifier.width(210.dp)) {
                    RuntimePermissionsStatus(
                        permissionManagement = permissionMgmt,
                        connected = true,
                        idle = true,
                        commandResults = cmdResults.value,
                        onApply = { id, value ->
                            lastSlash = id to value
                            "perm-req-1"
                        },
                    )
                }
                if (sheetOpen.value) {
                    SessionModelConfigurationSheet(
                        state = state,
                        runtimeId = runtime.runtimeId,
                        onClose = { sheetOpen.value = false },
                        setting = setting.value,
                        onSettingChange = { setting.value = it },
                        onSelect = { name, value ->
                            lastSlash = name to value
                            "cfg-req-1"
                        },
                        onVerify = {},
                    )
                }
            }
        }
        compose.waitForIdle()

        // 1) Bottom permission pill MUST stay strictly 1-line even at narrow 210dp width!
        val layouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText("任务模式, @Orbis Windows", substring = true)
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        assertEquals("Bottom permission summary pill must never wrap to 2 lines", 1, layouts.single().lineCount)

        // 2) Tapping permission pill -> selecting option -> applying -> receiving ok CommandResult auto-closes dialog!
        compose.onNodeWithContentDescription("当前会话权限").performClick()
        compose.onNodeWithTag("permission-option-geminiWeb.mode-chat").performClick()
        compose.onNodeWithText("应用到当前会话").performClick()
        compose.runOnIdle {
            assertEquals("geminiWeb.mode" to "chat", lastSlash)
            cmdResults.value = mapOf("perm-req-1" to CommandResult(ok = true, status = "success"))
        }
        compose.waitForIdle()
        compose.onNodeWithText("应用到当前会话").assertDoesNotExist()

        // 3) Unified 会话配置 sheet exposes 模型, disabled 思考深度（任务模式不支持）, 执行模式, and MCP 附带 in 1 tap!
        compose.runOnIdle { sheetOpen.value = true }
        compose.waitForIdle()
        compose.onNodeWithText("会话配置").assertIsDisplayed()
        compose.onNodeWithTag("session-config-model").assertIsEnabled()
        compose.onNodeWithTag("session-config-thinking").assertIsNotEnabled()
        compose.onNodeWithTag("session-config-mode").performScrollTo().assertIsEnabled()
        compose.onNodeWithTag("session-config-mcp").performScrollTo().assertIsEnabled()
        capture("01-unified-session-config-sheet-ux")

        compose.onNodeWithTag("session-config-mode").performClick()
        compose.onNode(hasText("普通对话 (Chat)") and hasClickAction()).performClick()
        compose.runOnIdle {
            assertEquals("mode" to "chat", lastSlash)
            assertFalse("Sheet closes immediately after 1-tap mode switch", sheetOpen.value)
        }
    }

    @Test
    fun liveGeminiWebEndToEndWithRealChrome() {
        val arguments = InstrumentationRegistry.getArguments()
        val raw = arguments.getString("pairingPayloadBase64")?.let { encoded ->
            runCatching {
                String(Base64.decode(encoded, Base64.URL_SAFE or Base64.NO_WRAP))
            }.getOrNull()
        }
        assumeTrue("Requires pairingPayloadBase64 from live Gemini Web Chrome E2E runner", !raw.isNullOrBlank())

        val payload = Json.parseToJsonElement(raw!!).jsonObject
        val initialRelayUrl = payload.getValue("relayUrl").jsonPrimitive.content
        val relayPort = java.net.URI(initialRelayUrl).port
        val code = payload.getValue("code").jsonPrimitive.content
        val hostId = payload.getValue("hostId").jsonPrimitive.content
        val defaultWorkspace = arguments.getString("defaultWorkspace") ?: "/tmp"

        val probeClient = OkHttpClient()
        val probeErrors = mutableListOf<String>()
        var verifiedRelayUrl: String? = null
        val wsProto = "ws" + "://"
        val httpProto = "http" + "://"
        for (hostCandidate in listOf("127.0.0.1", "10.0.2.2")) {
            val testHttp = "$httpProto$hostCandidate:$relayPort/"
            val attempt = runCatching {
                probeClient.newCall(Request.Builder().url(testHttp).get().build()).execute().use { resp ->
                    resp.code
                }
            }
            if (attempt.isSuccess) {
                verifiedRelayUrl = "$wsProto$hostCandidate:$relayPort"
                break
            } else {
                val ex = attempt.exceptionOrNull()
                probeErrors.add("$hostCandidate:$relayPort -> ${ex?.javaClass?.name}: ${ex?.message}")
            }
        }
        checkNotNull(verifiedRelayUrl) { "No reachable relay from Android guest: ${probeErrors.joinToString("; ")}" }
        val finalRaw = buildJsonObject {
            for ((k, v) in payload) {
                if (k == "relayUrl") put(k, JsonPrimitive(verifiedRelayUrl)) else put(k, v)
            }
        }.toString()

        val base = ApplicationProvider.getApplicationContext<Context>()
        val app = IsolatedTestApplication(base, prefix = "gemini-web-live")
        val owner = ViewModelStore()
        lateinit var model: RemoteViewModel
        var focusManager: FocusManager? = null

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            OrbisAppModeState.select(app, OrbisAppMode.Classic)

            compose.runOnIdle {
                model = RemoteViewModel(app)
                owner.put("gemini-web-live", model)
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

            // 1) Real E2EE pairing against HostService + real Chrome 159
            compose.runOnIdle {
                model.pair(verifiedRelayUrl, code, finalRaw)
            }
            waitCondition(
                45_000,
                {
                    "E2EE pairing should complete and expose launchable geminiWeb agent (err=${model.pairingError.value}, e2e=${model.state.value.e2eReady}, hostId=${model.state.value.hostId}, neg=${model.state.value.geminiWebNegotiated}, launchable=${model.state.value.launchableAgents}, canLaunch=${model.state.value.canLaunchGeminiWeb()})"
                },
            ) {
                model.pairingError.value == null &&
                    model.state.value.e2eReady &&
                    model.state.value.hostId == hostId &&
                    model.state.value.geminiWebNegotiated &&
                    model.state.value.canLaunchGeminiWeb()
            }
            assertNull("Pairing error must be null", model.pairingError.value)
            capture("02-paired-home-ready")

            // 2) Open New Session draft card -> select Gemini Web & workspace directory -> verify Task Mode locks thinking effort!
            compose.onNodeWithTag("home-new-session").performClick()
            waitCondition(15_000, "Gemini Web agent icon should appear in SessionDraftCard") {
                compose.onAllNodes(hasTestTag("draft-agent-$GEMINI_WEB_KIND")).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithTag("draft-agent-$GEMINI_WEB_KIND").performClick()
            compose.onNodeWithTag("draft-directory").performClick()
            compose.runOnIdle {
                model.browseSessions(defaultWorkspace)
            }
            waitCondition(15_000, "Directory browser should load defaultWorkspace") {
                val browse = model.state.value.sessionBrowse
                browse != null && !browse.isLoading && browse.error == null && browse.path == defaultWorkspace
            }
            compose.onNodeWithText("使用此目录").performClick()
            waitCondition(20_000, "Gemini Web session configuration should load with 3 cross-machine MCPs and enable draft-send") {
                val cfg = model.state.value.sessionConfiguration
                val snap = cfg?.snapshot
                cfg?.requestId == null &&
                    cfg?.error == null &&
                    cfg?.cwd == defaultWorkspace &&
                    snap?.agentKind == GEMINI_WEB_KIND &&
                    snap.catalog.permissions.any { p ->
                        p.id == "geminiWeb.mcp" && p.options.any { it.value == "Orbis Windows" } && p.options.any { it.value == "Orbis Cloud" }
                    }
            }
            compose.onNodeWithText("任务模式不支持", substring = true).assertIsDisplayed()
            capture("03-draft-gemini-web-task-mode-locks-thinking")

            // 3) Launch configured Gemini Web session in Task Mode with @Orbis Windows and first message!
            compose.runOnIdle {
                model.saveSessionConfiguration(
                    SessionConfigurationValues(
                        model = "auto",
                        thinking = "auto",
                        permissions = mapOf(
                            "geminiWeb.mode" to "task",
                            "geminiWeb.mcp" to "Orbis Windows",
                        ),
                    ),
                )
            }
            compose.waitForIdle()
            val turn1Prompt = "手机模拟器第一轮任务模式联调"
            compose.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("draft-message")))
                .performTextInput(turn1Prompt)
            compose.runOnIdle { focusManager?.clearFocus(force = true) }
            compose.waitForIdle()
            waitCondition(10_000, "draft-send should become enabled once draft.cwd and configuration match") {
                runCatching { compose.onNodeWithTag("draft-send").assertIsEnabled(); true }.getOrDefault(false)
            }
            compose.onNodeWithTag("draft-send").assertIsEnabled().performSemanticsAction(SemanticsActions.OnClick)
            compose.waitForIdle()

            // 4) Wait for real Chrome 159 to auto-dismiss "Try your new agent", mount @Orbis Windows once, and return Turn 1 reply!
            var geminiRuntimeId: String? = null
            waitCondition(
                40_000,
                {
                    val st = model.state.value
                    "Real Chrome 159 should complete Task Mode Turn 1 (runtimes=${st.runtimes.values.map { "${it.runtimeId}:${it.status}" }}, launching=${st.launching}, bgLaunches=${st.backgroundLaunches.keys}, cfgErr=${st.sessionConfiguration.error}/${st.sessionConfiguration.launchError}, pending=${st.pendingSends.values.map { "${it.sessionId}:${it.state}" }}, msgs=${st.conversations.mapValues { e -> e.value.messages.map { m -> "${m.role}:${m.content.joinToString { c -> c.text.orEmpty() }}" } }})"
                },
            ) {
                val st = model.state.value
                val rt = st.runtimes.values.firstOrNull { it.agentKind == GEMINI_WEB_KIND }
                if (rt != null) geminiRuntimeId = rt.runtimeId
                val msgs = rt?.let { st.conversations[it.runtimeId]?.messages }.orEmpty()
                val hasReply = msgs.any { m ->
                    m.role == "assistant" && m.content.any {
                        it.text?.contains("已完成任务模式实测回复") == true && it.text.contains("Orbis Windows")
                    }
                }
                rt?.status == "idle" && hasReply
            }
            val rtId = checkNotNull(geminiRuntimeId)

            // Verify zero raw error codes under user bubble AND bottom permission summary pill is 1-line!
            assertTrue(
                "Pending sends must settle cleanly without composer_unavailable error",
                model.state.value.pendingSends.values.none { it.sessionId == rtId && it.state is PendingSendState.Failed },
            )
            val pillLayouts = mutableListOf<TextLayoutResult>()
            compose.onNodeWithContentDescription("当前会话权限")
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(pillLayouts) }
            assertEquals("Live bottom permission summary pill must be 1 line", 1, pillLayouts.first().lineCount)
            capture("04-live-turn1-task-mode-reply")

            // 5) Tap top header (session-model-entry) -> open unified 会话配置 -> 1-tap switch 执行模式 to 对话模式!
            compose.onNodeWithTag("session-model-entry").performClick()
            compose.waitForIdle()
            compose.onNodeWithText("会话配置").assertIsDisplayed()
            capture("05-live-unified-session-config")

            compose.onNodeWithTag("session-config-mode").performScrollTo().performClick()
            compose.onNode(hasText("对话模式") and hasClickAction()).performClick()
            waitCondition(15_000, "Mode should switch to Chat Mode and unlock thinking command") {
                val rt = model.state.value.runtimes[rtId]
                val cmds = model.state.value.capabilities[rtId]?.commands.orEmpty()
                rt?.permissionManagement?.settings?.firstOrNull { it.id == "geminiWeb.mode" }?.currentValue == "chat" &&
                    cmds.any { it.name == "thinking" }
            }

            // Also switch MCP attachment via unified 会话配置 to 全部已接入 MCP!
            compose.onNodeWithTag("session-model-entry").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("session-config-mcp").performScrollTo().performClick()
            compose.onNode(hasText("全部已接入 MCP", substring = true) and hasClickAction()).performScrollTo().performClick()
            waitCondition(15_000, "MCP setting should update to all connected MCPs") {
                val rt = model.state.value.runtimes[rtId]
                rt?.permissionManagement?.settings?.firstOrNull { it.id == "geminiWeb.mcp" }?.currentValue == "all"
            }

            // 6) Send Turn 2 in Chat Mode from Android composer and verify real Chrome replies with all 3 cross-machine MCPs!
            val turn2Prompt = "切到普通对话并带上全部跨电脑MCP"
            compose.onNode(hasSetTextAction() and !hasAnyAncestor(hasTestTag("drawer-panel")))
                .performTextInput(turn2Prompt)
            compose.waitForIdle()
            compose.onNodeWithContentDescription("发送").performClick()
            compose.runOnIdle { focusManager?.clearFocus(force = true) }

            waitCondition(40_000, "Real Chrome 159 should complete Chat Mode Turn 2 with all 3 MCPs") {
                val st = model.state.value
                val rt = st.runtimes[rtId]
                val msgs = st.conversations[rtId]?.messages.orEmpty()
                val hasChatReply = msgs.any { m ->
                    m.role == "assistant" && m.content.any {
                        val t = it.text.orEmpty()
                        t.contains("已完成普通对话模式实测回复") &&
                            t.contains("Orbis Windows") &&
                            t.contains("Orbis Cloud")
                    }
                }
                rt?.status == "idle" && hasChatReply
            }
            capture("06-live-turn2-chat-mode-all-mcps-reply")
        } finally {
            InstrumentationRegistry.getInstrumentation().runOnMainSync { owner.clear() }
            app.dispose()
        }
    }
}
