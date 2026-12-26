// S18 material regression: the home and drawer share the same soft base while brand identity,
// selection geometry and the host popup remain readable in both appearances.
package com.orbising.orbis

import android.graphics.Bitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class HomeMaterialInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    @Test fun lightHomeSharesTheDrawerMaterial() = exercise(false)
    @Test fun darkHomeSharesTheDrawerMaterial() = exercise(true)

    /** PW10: toggling appearance never clears card prints to null and reuses cached impressions. */
    @Test fun themeSwitchRetainsPrintsWithoutBlankFrameAndReusesCache() {
        val dark = mutableStateOf(false)
        lateinit var prints: State<CloudPrints?>
        var observedNullAfterReady = false
        var ready = false
        compose.setContent {
            OrbisTheme(darkTheme = dark.value) {
                prints = LocalCloudPrints.current
                val current = prints.value
                if (current != null) ready = true
                else if (ready) observedNullAfterReady = true
            }
        }
        compose.waitUntil { prints.value != null }
        val dayPrints = prints.value!!
        assertEquals(4, dayPrints.running.size)
        compose.runOnIdle { dark.value = true }
        compose.waitUntil { prints.value != null && prints.value !== dayPrints }
        val nightPrints = prints.value
        assertNotNull(nightPrints)
        assertNotSame(dayPrints, nightPrints)
        assertFalse(observedNullAfterReady)
        compose.runOnIdle { dark.value = false }
        compose.waitForIdle()
        assertSame(dayPrints, prints.value)
        assertFalse(observedNullAfterReady)
    }

    /** PW02: moving ink must not re-record the underlying list or the labels on a card. */
    @Test fun windMovesOnlyTheDecoration() {
        val wind = mutableStateOf(0.5f)
        lateinit var prints: State<CloudPrints?>
        var pageDraws = 0
        var labelDraws = 0
        compose.setContent {
            OrbisTheme(darkTheme = false) {
                prints = LocalCloudPrints.current
                Box(Modifier.size(320.dp, 360.dp).testTag("page").background(Color.White)
                    .cloudRhythm(CloudPlacement.Sessions, wind).drawBehind { pageDraws++ }) {
                    Box(Modifier.size(296.dp, 124.dp).testTag("running").background(Color.White)
                        .cloudEngraving(CardEngraving.Running, wind).drawBehind { labelDraws++ })
                }
            }
        }
        compose.waitUntil { prints.value != null }
        fun image(tag: String) = compose.onNodeWithTag(tag).captureToImage().asAndroidBitmap()
        val page = image("page")
        val card = image("running")
        val before = pageDraws to labelDraws
        compose.runOnIdle { wind.value = 6f }
        val after = image("page")
        assertFalse(card.sameAs(image("running")))
        fun hem(bitmap: Bitmap) = Bitmap.createBitmap(bitmap, 0, card.height, bitmap.width, bitmap.height - card.height)
        assertFalse(hem(page).sameAs(hem(after)))
        assertEquals(before, pageDraws to labelDraws)
    }

    /** YUN-08: only a visible running -> idle edge leaves a stroke. Waiting, loss of
     * visibility and the last frame all return to the exact resting impression. */
    @Test fun sessionInkDriesOnceWithoutReplayingAfterWaitingOrResume() {
        val kind = mutableStateOf(CardEngraving.Idle)
        val visible = mutableStateOf(true)
        val wind = mutableStateOf(0.5f)
        lateinit var prints: State<CloudPrints?>
        compose.setContent {
            OrbisTheme(darkTheme = false) {
                prints = LocalCloudPrints.current
                Box(Modifier.size(296.dp, 124.dp).testTag("ink").background(Color.White)
                    .cloudEngraving(kind.value, if (visible.value) wind else null, settling = true))
            }
        }
        compose.waitUntil { prints.value != null }
        compose.waitForIdle()
        compose.mainClock.autoAdvance = false
        fun frame() = compose.onNodeWithTag("ink").captureToImage().asAndroidBitmap()
        fun change(next: CardEngraving, active: Boolean = true) {
            compose.runOnIdle { kind.value = next; visible.value = active }
            compose.mainClock.advanceTimeBy(96)
        }
        val idle = frame()
        change(CardEngraving.Running)
        change(CardEngraving.Idle)
        if (android.animation.ValueAnimator.areAnimatorsEnabled()) assertFalse(idle.sameAs(frame()))
        compose.mainClock.advanceTimeBy(CloudFeedback.finishMs.toLong() + 64)
        assertTrue(idle.sameAs(frame()))
        change(CardEngraving.Running)
        change(CardEngraving.Waiting)
        change(CardEngraving.Idle)
        assertTrue(idle.sameAs(frame()))
        change(CardEngraving.Running)
        change(CardEngraving.Idle, active = false)
        change(CardEngraving.Idle)
        assertTrue(idle.sameAs(frame()))
    }

    private fun exercise(dark: Boolean) {
        val pairing = HostPairing("home-material", "Test Host", "test-public", "test-root",
            relayUrl = "wss://relay.example", deviceId = "test-device", credential = "test-only")
        val kinds = listOf("pi", "codex", "dsh", "claude")
        // Include both idle engravings, the working enamel and the pending gold corner in
        // the same material/selection captures. Neither art nor a longer status may reflow a row.
        val statuses = listOf("idle", "idle", "running", "waiting_local_interaction")
        val state = RemoteState(hostId = "home-material", connection = RelayConnection.ONLINE, e2eReady = true,
            runtimes = kinds.withIndex().associate { (index, kind) ->
                val title = if (index == 0) "Short title" else "A very long session title that must wrap and then ellipsize consistently across every home card"
                kind to RuntimeSummary(kind, title, if (index == 1) "/a/very/long/project/path/that/keeps/its/final/directory" else "/repo/workspace",
                    statuses[index], sessionId = kind, sessionName = title,
                    model = RuntimeModelInfo("test", "model-$index", "A model name that is deliberately much longer than the available card width"),
                    agentKind = kind, domainAvailability = mapOf("identity" to "ready", "execution" to "ready", "interactions" to "ready"))
            }).withReadyHomeFixture()
        val hosts = listOf(HostSnapshot(pairing, state),
            HostSnapshot(pairing.copy(hostId = "backup-material", hostName = "Backup Host"), RemoteState(hostId = "backup-material")))
        compose.setContent {
            OrbisTheme(darkTheme = dark) {
                RuntimeListScreen(state, hosts,
                    onOpenRuntime = { _, _ -> }, onCloseRuntimes = { _, _, _, _ -> emptySet() }, onOpenDownloads = {}, onUnpairHost = {},
                    onOpenSession = { _, _ -> }, onOpenHistory = { _, _ -> }, onNewSession = { _, _ -> },
                    onSetArchived = { _, _, _ -> }, onSelectHost = {}, onAddHost = {}, onOpenStatus = {}, onRequestProviders = {})
            }
        }
        compose.waitForIdle()
        val expected = orbisMaterialColors(dark).base.toArgb()
        val image = compose.onRoot().captureToImage().asAndroidBitmap()
        // The uninterrupted left gutter must use the same base as the approved drawer.
        assertEquals(expected, image.getPixel(2, image.height / 2))
        // S40 / SC61: title, path, and the shared model/status row keep home card heights consistent.
        val bounds = kinds.associateWith { compose.onNodeWithTag("home-runtime-$it").fetchSemanticsNode().boundsInRoot }
        assertEquals("Home cards reserve the same title, path, and shared model/status rows", 1, bounds.values.map { it.height }.toSet().size)
        compose.onNodeWithTag("home-runtime-claude").assertTextContains("待确认")
        capture(dark, "resting")
        for (kind in kinds) compose.onNodeWithTag("home-runtime-$kind").assertIsDisplayed()
        // The retained closed drawer has the same host name offscreen; target the home control.
        compose.onNode(hasText("Test Host") and hasAnyAncestor(hasTestTag("drawer-panel")).not()).performClick()
        compose.onNodeWithText("Backup Host").assertIsDisplayed()
        capture(dark, "hosts", compose.onNode(isPopup()))
        // Select the current host only: dismissing the popup must not perform a remote operation.
        compose.onNode(hasText("Test Host，有待确认") and hasAnyAncestor(isPopup())).performClick()
        compose.onNodeWithTag("home-runtime-pi").performTouchInput { longClick() }
        compose.onNodeWithText("已选择 1 项").assertIsDisplayed()
        for (kind in kinds) assertEquals(bounds.getValue(kind), compose.onNodeWithTag("home-runtime-$kind").fetchSemanticsNode().boundsInRoot)
        capture(dark, "selection")
        compose.onNodeWithContentDescription("退出多选").performClick()
        compose.onNodeWithContentDescription("打开会话目录").performClick()
        compose.onNodeWithText("工作目录").assertIsDisplayed()
        val drawer = compose.onNodeWithTag("drawer-panel").captureToImage().asAndroidBitmap()
        assertEquals(expected, drawer.getPixel(2, drawer.height / 2))
    }

    private fun capture(dark: Boolean, stage: String, node: SemanticsNodeInteraction = compose.onRoot()) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        File(context.getExternalFilesDir(null), "home-material-${if (dark) "dark" else "light"}-$stage.png").outputStream().use {
            node.captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }
}
