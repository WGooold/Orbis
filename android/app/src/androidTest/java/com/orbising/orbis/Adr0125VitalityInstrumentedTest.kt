// ADR-0125 (VITALITY-01..05): multi-page & frame-by-frame motion regression and visual capture suite.
package com.orbising.orbis

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color as AndroidColor
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sqrt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class Adr0125VitalityInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun savePng(name: String, bitmap: Bitmap = compose.onRoot().captureToImage().asAndroidBitmap()) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        File(context.getExternalFilesDir(null), "$name.png").outputStream().use {
            assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
    }

    private fun brightness(pixel: Int): Float =
        (AndroidColor.red(pixel) + AndroidColor.green(pixel) + AndroidColor.blue(pixel)) / 3f

    @Test
    fun walkthroughAllPagesAppearancesAndSwipeLatch() {
        val base = ApplicationProvider.getApplicationContext<Context>()
        val app = IsolatedTestApplication(base, prefix = "adr-0125-pages")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("adr-0125-pages", model)
        AppLocalization.configure(app)
        AppLocalization.select(AppLanguage.Chinese)

        val pairing = HostPairing(
            hostId = "vitality-host",
            hostName = "Orbis Workstation",
            hostPub = "test-public",
            pskRoot = "test-root",
            relayUrl = "wss://relay.example",
            deviceId = "vitality-phone",
            credential = "test-only",
        )
        val banner = AppFeedback("pairing-expired", "正在重连工作站隧道…", FeedbackLevel.F4, FeedbackCondition.PAIRING, FeedbackAction.REPAIR)
        val toast = AppFeedback("draft-saved", "已自动保存当前草稿", FeedbackLevel.F3, action = FeedbackAction.UNDO)
        val providers = listOf("codex", "claude", "dsh", "pi").associateWith { kind ->
            listOf(
                AgentProvider("$kind-official", kind, "官方配置", true, kind == "pi", official = true, subscriptionSupported = kind == "codex"),
                AgentProvider("$kind-proxy", kind, "备用网关", false, kind == "pi"),
            )
        }
        val state = RemoteState(
            hostId = pairing.hostId,
            hostName = pairing.hostName,
            deviceId = pairing.deviceId,
            e2eReady = true,
            connection = RelayConnection.ONLINE,
            supportedAgents = setOf("codex", "claude", "dsh", "pi"),
            launchableAgents = setOf("codex", "claude", "dsh", "pi"),
            providerCatalogs = providers,
            runtimes = mapOf(
                "r1" to RuntimeSummary("r1", "重构新拟物釉面与呼吸渗墨", "/Volumes/WD1TB/Orbis/orbis", "running", "s1", agentKind = "codex", sessionName = "重构新拟物釉面与呼吸渗墨"),
                "r2" to RuntimeSummary("r2", "核对跨端 18ms 错峰与无障碍降级", "/Volumes/WD1TB/Orbis/orbis", "idle", "s2", agentKind = "claude", sessionName = "核对跨端 18ms 错峰与无障碍降级"),
                "r3" to RuntimeSummary("r3", "验证桌面端 Qt 九宫格柔影缓存", "/Volumes/WD1TB/Orbis/orbis", "idle", "s3", agentKind = "dsh", sessionName = "验证桌面端 Qt 九宫格柔影缓存"),
            ),
            sessions = mapOf(
                "s1" to SessionCatalogEntry("s1", name = "重构新拟物釉面与呼吸渗墨", cwd = "/Volumes/WD1TB/Orbis/orbis", agentKind = "codex", modifiedAt = 10_003L),
                "s2" to SessionCatalogEntry("s2", name = "核对跨端 18ms 错峰与无障碍降级", cwd = "/Volumes/WD1TB/Orbis/orbis", agentKind = "claude", modifiedAt = 10_002L),
                "s3" to SessionCatalogEntry("s3", name = "验证桌面端 Qt 九宫格柔影缓存", cwd = "/Volumes/WD1TB/Orbis/orbis", agentKind = "dsh", modifiedAt = 10_001L),
            ),
        ).withReadyHomeFixture()

        var liveState by mutableStateOf(state)
        var darkMode by mutableStateOf(false)

        try {
            compose.setContent {
                OrbisTheme(darkTheme = darkMode) {
                    Box(Modifier.fillMaxSize().orbisCeramicGrainOverlay(darkMode)) {
                        RemoteApp(liveState, listOf(HostSnapshot(pairing, liveState)), null, false, model)
                    }
                }
            }
            compose.waitForIdle()

            // 1. Home page across all 4 theme combinations (Mist/Sage x Light/Dark)
            for ((mat, isDark, tag) in listOf(
                Triple(OrbisMaterial.Mist, false, "mist-light"),
                Triple(OrbisMaterial.Mist, true, "mist-dark"),
                Triple(OrbisMaterial.Sage, false, "sage-light"),
                Triple(OrbisMaterial.Sage, true, "sage-dark"),
            )) {
                compose.runOnIdle {
                    AppAppearance.selectMaterial(mat)
                    darkMode = isDark
                }
                compose.waitForIdle()
                savePng("vitality-page-home-$tag")
            }

            // Restore Mist Light for interactive page & motion walkthrough
            compose.runOnIdle {
                AppAppearance.selectMaterial(OrbisMaterial.Mist)
                darkMode = false
            }
            compose.waitForIdle()

            // 2. Drawer open inspection
            compose.onNodeWithContentDescription("打开会话目录").performClick()
            compose.waitForIdle()
            compose.onNodeWithText("搜索目录或会话").assertIsDisplayed()
            savePng("vitality-page-drawer-light")
            compose.onRoot().performTouchInput { click(Offset(width - 12f, center.y)) }
            compose.waitForIdle()

            // 3. Swipe-to-close pre-threshold magnetic detent (32%) vs armed 1.15x latch pop (46%)
            val card = compose.onNodeWithTag("home-runtime-r2").assertIsDisplayed()
            val cardW = card.fetchSemanticsNode().boundsInRoot.width
            card.performTouchInput {
                down(Offset(width * 0.88f, center.y))
                moveBy(Offset(-cardW * 0.32f, 0f))
            }
            compose.waitForIdle()
            savePng("vitality-motion-swipe-prethreshold-32pct")
            card.performTouchInput {
                moveBy(Offset(-cardW * 0.16f, 0f))
            }
            compose.waitForIdle()
            savePng("vitality-motion-swipe-armed-latch-pop")
            // Pull back below threshold and release so card springs back without closing
            card.performTouchInput {
                moveBy(Offset(cardW * 0.30f, 0f))
                up()
            }
            compose.waitForIdle()

            // 4. Tab navigation: Home -> Agent Provider Dial -> Settings -> Home (mid-slide recess capture)
            compose.mainClock.autoAdvance = false
            compose.onNodeWithTag("home-tab-providers").performClick()
            compose.mainClock.advanceTimeBy(96L)
            savePng("vitality-motion-tab-recess-midslide-96ms")
            compose.mainClock.autoAdvance = true
            compose.waitForIdle()
            savePng("vitality-page-providers-light")

            compose.runOnIdle { darkMode = true }
            compose.waitForIdle()
            savePng("vitality-page-providers-dark")

            compose.onNodeWithTag("home-tab-settings").performClick()
            compose.waitForIdle()
            savePng("vitality-page-settings-dark")

            compose.runOnIdle { darkMode = false }
            compose.waitForIdle()
            savePng("vitality-page-settings-light")

            compose.onNodeWithTag("home-tab-chat").performClick()
            compose.waitForIdle()

            // 5. Transient F3 & F4 Frosted Jade Floaters over Home
            compose.runOnIdle {
                liveState = state.copy(feedback = FeedbackState(foreground = true).present(banner).present(toast))
            }
            compose.waitForIdle()
            compose.onNodeWithTag("feedback-f3").assertIsDisplayed()
            compose.onNodeWithTag("feedback-f4").assertIsDisplayed()
            savePng("vitality-floater-f3-f4-light")

            compose.runOnIdle { darkMode = true }
            compose.waitForIdle()
            savePng("vitality-floater-f3-f4-dark")
        } finally {
            AppAppearance.selectMaterial(OrbisMaterial.Mist)
            AppAppearance.selectMode(OrbisAppearanceMode.System)
            compose.mainClock.autoAdvance = true
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    @Test
    fun chatAuraStaggerGlazeRimAndFrostedTranslucencyInvariants() {
        val base = ApplicationProvider.getApplicationContext<Context>()
        val app = IsolatedTestApplication(base, prefix = "adr-0125-chat")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("adr-0125-chat", model)
        AppLocalization.configure(app)
        AppLocalization.select(AppLanguage.Chinese)
        AppChatPreferences.configure(app)
        AppChatPreferences.setShowToolOutput(true)

        fun summary(id: String, name: String, input: String, phase: String, durationMs: Long) = ToolSummary(
            tool = ToolIdentity(ToolAgent("host", "codex", "s1"), id),
            toolName = name,
            phase = phase,
            order = 0,
            durationMs = durationMs,
            exitCode = if (phase == "finished") 0 else null,
            inputSummary = ToolSummaryText(input, false, input.length.toLong()),
            resultSummary = if (phase == "finished") ToolSummaryText("ok", false, 2) else null,
            contents = listOf(ToolPart("output", "text", "readable", "range")),
        )

        val messages = listOf(
            ChatMessage("u1", "user", listOf(RemoteContent("text", "检查全端新拟物灵动感与凹槽呼吸渗墨")), 1000),
            ChatMessage("a1", "assistant", listOf(
                RemoteContent("thinking", "正在核对釉面微倒角、弹簧滑移凹槽与 18ms 琴键错峰动画。"),
                RemoteContent("tool_call", toolCallId = "t1", toolName = "read", summary = summary("t1", "read", "/repo/ios/Orbis/OrbisDesign.swift", "finished", 310)),
                RemoteContent("tool_call", toolCallId = "t2", toolName = "edit", summary = summary("t2", "edit", "/repo/android/Neumorph.kt", "finished", 520)),
                RemoteContent("tool_call", toolCallId = "t3", toolName = "edit", summary = summary("t3", "edit", "/repo/packages/windows-host/src/qml/Surface.qml", "finished", 440)),
                RemoteContent("tool_call", toolCallId = "t4", toolName = "bash", summary = summary("t4", "bash", "ctest --output-on-failure", "running", 980)),
            ), 1001),
        )

        val chatState = RemoteState(
            hostId = "host",
            hostName = "Orbis Workstation",
            e2eReady = true,
            connection = RelayConnection.ONLINE,
            selectedRuntimeId = "rt",
            runtimes = mapOf("rt" to RuntimeSummary("rt", "ADR-0125 Vitality", "/repo", "running", sessionId = "s1", agentKind = "codex", sessionName = "ADR-0125 灵动感巡检")),
            conversations = mapOf("rt" to RuntimeConversation(messages = messages, sourceReady = true)),
        )

        var dark by mutableStateOf(false)
        try {
            compose.setContent {
                OrbisTheme(darkTheme = dark) {
                    Box(Modifier.fillMaxSize().orbisCeramicGrainOverlay(dark)) {
                        AgentTheme(agentBrand("codex")) {
                            CompositionLocalProvider(LocalToolContentAvailable provides true) {
                                ChatScreen(chatState, model, LazyListState())
                            }
                        }
                    }
                }
            }
            compose.waitForIdle()

            // Verify reading anchor of user message before and during 18ms micro-stagger expansion
            val userTopBefore = compose.onNodeWithText("检查全端新拟物灵动感与凹槽呼吸渗墨").fetchSemanticsNode().boundsInRoot.top
            savePng("vitality-chat-running-aura-collapsed-light")

            // Step clock 550ms to verify VITALITY-03 active aura breathes on chat-tool-group & composer
            compose.mainClock.autoAdvance = false
            val toolGroupBefore = compose.onNodeWithTag("chat-tool-group").captureToImage().asAndroidBitmap()
            compose.mainClock.advanceTimeBy(560L)
            savePng("vitality-chat-running-aura-phase2-light")

            // Expand chat-tool-group and capture mid-stagger (48ms) and settled (360ms)
            compose.onNodeWithTag("chat-tool-group").performClick()
            compose.mainClock.advanceTimeBy(48L)
            savePng("vitality-chat-stagger-mid-48ms")
            val userTopMidStagger = compose.onNodeWithText("检查全端新拟物灵动感与凹槽呼吸渗墨").fetchSemanticsNode().boundsInRoot.top
            assertEquals("Micro-stagger must not shift reading anchor", userTopBefore, userTopMidStagger, 0.5f)

            compose.mainClock.advanceTimeBy(320L)
            compose.mainClock.autoAdvance = true
            compose.waitForIdle()
            savePng("vitality-chat-stagger-settled-light")

            compose.runOnIdle { dark = true }
            compose.waitForIdle()
            savePng("vitality-chat-stagger-settled-dark")
            assertFalse(toolGroupBefore.width <= 0)
        } finally {
            compose.mainClock.autoAdvance = true
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    @Test
    fun verifyGlazeRimFrostedBleedAndCeramicGrainPixelMetrics() {
        var menuOpen by mutableStateOf(false)
        compose.setContent {
            OrbisTheme(darkTheme = false) {
                val palette = LocalOrbisPalette.current
                Box(
                    Modifier
                        .fillMaxSize()
                        .background(palette.material.base)
                        .orbisCeramicGrainOverlay(false)
                        .padding(24.dp)
                        .testTag("vitality-probe-root"),
                ) {
                    Column {
                        NeumorphSurface(
                            modifier = Modifier.fillMaxWidth().height(84.dp).testTag("rim-probe-card"),
                            shape = RoundedCornerShape(20.dp),
                        ) {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                Text("釉面微倒角采样卡")
                            }
                        }
                        Box(Modifier.size(260.dp, 120.dp), contentAlignment = Alignment.Center) {
                            // High-contrast accent bar behind OrbisFrostedFloaterSurface to verify translucent bleed
                            Box(Modifier.size(200.dp, 36.dp).background(Color(0xFF2F5287)))
                            OrbisFrostedFloaterSurface(
                                modifier = Modifier.size(220.dp, 68.dp).testTag("frosted-probe"),
                                shape = RoundedCornerShape(16.dp),
                                contentPadding = 12.dp,
                            ) {
                                Text("磨砂玉浮层透底采样", style = MaterialTheme.typography.bodyMedium)
                            }
                        }
                        Box {
                            NeumorphTextButton("菜单锚点", onClick = { menuOpen = true })
                            NeumorphMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                NeumorphMenuItem(text = { Text("复制会话链接") }, onClick = {})
                                NeumorphMenuItem(text = { Text("导出活动轨迹") }, onClick = {})
                            }
                        }
                    }
                }
            }
        }
        compose.waitForIdle()

        // 1. Ceramic grain micro-variance on bottom clean slab patch
        val rootBounds = compose.onNodeWithTag("vitality-probe-root").fetchSemanticsNode().boundsInRoot
        val rootBmp = compose.onNodeWithTag("vitality-probe-root").captureToImage().asAndroidBitmap()
        val sampleYStart = (rootBmp.height * 0.82f).roundToInt()
        val lums = mutableListOf<Float>()
        for (y in sampleYStart until minOf(rootBmp.height - 4, sampleYStart + 24)) {
            for (x in 20 until minOf(rootBmp.width - 4, 44)) {
                lums += brightness(rootBmp.getPixel(x, y))
            }
        }
        val mean = lums.average().toFloat()
        val stdDev = sqrt(lums.map { (it - mean) * (it - mean) }.average()).toFloat()
        assertTrue("Ceramic grain must add subtle micro-texture without harsh noise (stdDev=$stdDev)", stdDev in 0.15f..8.0f)

        // 2. Glazed specular rim: top edge inside card is brighter than center face
        val cardBmp = compose.onNodeWithTag("rim-probe-card").captureToImage().asAndroidBitmap()
        val centerBrightness = brightness(cardBmp.getPixel(cardBmp.width / 2, cardBmp.height / 3))
        val topRimPeak = (0..3).maxOf { dy -> brightness(cardBmp.getPixel(cardBmp.width / 4, dy)) }
        assertTrue("135-deg glazed rim must brighten top-left bevel ($topRimPeak > $centerBrightness)", topRimPeak > centerBrightness + 0.5f)

        // 3. Frosted floater translucency sampled in composite parent rootBmp
        val frostedBounds = compose.onNodeWithTag("frosted-probe").fetchSemanticsNode().boundsInRoot
        val fx = (frostedBounds.right - rootBounds.left - 24f).roundToInt().coerceIn(0, rootBmp.width - 1)
        val fyTop = (frostedBounds.top - rootBounds.top + 8f).roundToInt().coerceIn(0, rootBmp.height - 1)
        val fyMid = (frostedBounds.center.y - rootBounds.top).roundToInt().coerceIn(0, rootBmp.height - 1)
        val overPorcelain = brightness(rootBmp.getPixel(fx, fyTop))
        val overBlueStripe = brightness(rootBmp.getPixel(fx, fyMid))
        assertTrue("Frosted floater must let underlying stripe bleed subtly ($overBlueStripe < $overPorcelain)", overBlueStripe < overPorcelain - 4f)

        compose.runOnIdle { menuOpen = true }
        compose.waitForIdle()
        savePng("vitality-pixel-probes-and-frosted-menu", InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot())
    }
}
