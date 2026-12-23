package com.orbising.orbis

import android.content.ComponentName
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color as AndroidColor
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.ParcelFileDescriptor
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pinch
import androidx.compose.ui.test.swipe
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class RemoteDesktopFullscreenZoomInstrumentedTest {
    @get:Rule val compose = createEmptyComposeRule()

    private fun encodeTestH264Keyframe(width: Int = 640, height: Int = 360): ByteArray {
        val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
            setInteger(MediaFormat.KEY_BIT_RATE, 2_000_000)
            setInteger(MediaFormat.KEY_FRAME_RATE, 30)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        }
        val encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        try {
            encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            encoder.start()
            val inIdx = encoder.dequeueInputBuffer(500_000L)
            check(inIdx >= 0)
            val image = encoder.getInputImage(inIdx)
            if (image != null) {
                val yPlane = image.planes[0]
                val uPlane = image.planes[1]
                val vPlane = image.planes[2]
                val cx0 = width / 2 - 40
                val cx1 = width / 2 + 40
                val cy0 = height / 2 - 40
                val cy1 = height / 2 + 40
                for (y in 0 until height) {
                    for (x in 0 until width) {
                        val isCenter = x in cx0 until cx1 && y in cy0 until cy1
                        val yVal = if (isCenter) 82 else 35
                        yPlane.buffer.put(y * yPlane.rowStride + x * yPlane.pixelStride, yVal.toByte())
                        if (y % 2 == 0 && x % 2 == 0) {
                            val uvX = x / 2
                            val uvY = y / 2
                            uPlane.buffer.put(uvY * uPlane.rowStride + uvX * uPlane.pixelStride, (if (isCenter) 90 else 160).toByte())
                            vPlane.buffer.put(uvY * vPlane.rowStride + uvX * vPlane.pixelStride, (if (isCenter) 240 else 110).toByte())
                        }
                    }
                }
                encoder.queueInputBuffer(inIdx, 0, width * height * 3 / 2, 0L, MediaCodec.BUFFER_FLAG_KEY_FRAME)
            }
            val out = ByteArrayOutputStream()
            val info = MediaCodec.BufferInfo()
            var gotFrame = false
            val deadline = System.currentTimeMillis() + 3_000L
            while (!gotFrame && System.currentTimeMillis() < deadline) {
                val outIdx = encoder.dequeueOutputBuffer(info, 100_000L)
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val outFmt = encoder.outputFormat
                    outFmt.getByteBuffer("csd-0")?.let { csd0 ->
                        val b = ByteArray(csd0.remaining()); csd0.duplicate().get(b); out.write(b)
                    }
                    outFmt.getByteBuffer("csd-1")?.let { csd1 ->
                        val b = ByteArray(csd1.remaining()); csd1.duplicate().get(b); out.write(b)
                    }
                } else if (outIdx >= 0) {
                    val outBuf: ByteBuffer = encoder.getOutputBuffer(outIdx)!!
                    val slice = ByteArray(info.size)
                    outBuf.position(info.offset); outBuf.get(slice); out.write(slice)
                    if ((info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0 && info.size > 0) gotFrame = true
                    encoder.releaseOutputBuffer(outIdx, false)
                }
            }
            check(gotFrame)
            return out.toByteArray()
        } finally {
            runCatching { encoder.stop() }
            runCatching { encoder.release() }
        }
    }

    private fun countRedPixels(bmp: Bitmap): Int {
        var redCount = 0
        for (y in 0 until bmp.height step 2) {
            for (x in 0 until bmp.width step 2) {
                val c = bmp.getPixel(x, y)
                if (AndroidColor.red(c) > 150 && AndroidColor.red(c) > AndroidColor.blue(c) + 60) redCount++
            }
        }
        return redCount
    }

    @Test
    fun fullscreenPinchZoomSurvivesBackgroundResumeReconnectAndControls() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val h264Bytes = encodeTestH264Keyframe(640, 360)
        val sentControls = CopyOnWriteArrayList<JsonObject>()
        val controllerScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
        val stateFlow = MutableStateFlow(
            RemoteState(
                hostId = "host-zoom-reg",
                hostName = "Workstation",
                e2eReady = true,
                connection = RelayConnection.ONLINE,
                supportsRemoteDesktop = true,
                desktopCapabilitiesConfirmed = true,
                lastConfirmedRemoteDesktop = true,
                runtimes = mapOf("rt1" to RuntimeSummary("rt1", "Orbis", "/repo", "idle", sessionId = "s1", agentKind = "codex")),
            ).withReadyHomeFixture(),
        )

        val intent = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val controller = RemoteDesktopController(
            scope = controllerScope,
            hostId = "host-zoom-reg",
            sendControl = { msg ->
                sentControls.add(msg)
                true
            },
            isReady = { stateFlow.value.e2eReady && stateFlow.value.supportsRemoteDesktop },
        )

        try {
            ActivityScenario.launch<MainActivity>(intent).use { scenario ->
                scenario.onActivity { act ->
                    act.setContentView(
                        ComposeView(act).apply {
                            setContent {
                                val st by stateFlow.collectAsState()
                                OrbisTheme(manageWindow = false) {
                                    val rdOpen = remember { mutableStateOf(true) }
                                    val rdImmersive = remember { mutableStateOf(true) }
                                    val miniOpen = remember { mutableStateOf(true) }
                                    OrbisPageHost(
                                        onBack = { rdOpen.value = false },
                                        open = rdOpen.value,
                                        contentKey = HomeOverlay.RemoteDesktop,
                                        canNavigateBack = !(rdImmersive.value && miniOpen.value),
                                        animateEnter = true,
                                        underlay = { Box(Modifier.fillMaxSize()) },
                                    ) {
                                        RemoteDesktopScreen(
                                            state = st,
                                            controller = controller,
                                            onBack = { rdOpen.value = false },
                                            immersiveOpen = rdImmersive.value,
                                            onImmersiveOpenChange = { rdImmersive.value = it },
                                            miniWindowOpen = rdImmersive.value && miniOpen.value,
                                            onMiniWindowOpenChange = { miniOpen.value = it },
                                            miniWindowContent = {
                                                Box(Modifier.fillMaxSize()) { Text("MiniChat") }
                                            },
                                        )
                                    }
                                }
                            }
                        },
                    )
                }

                fun awaitSessionAndPushFrames() {
                    val deadline = System.currentTimeMillis() + 6_000L
                    var sid: String? = null
                    while (System.currentTimeMillis() < deadline) {
                        sid = controller.uiState.value.sessionId
                        if (sid != null) break
                        Thread.sleep(50L)
                    }
                    val activeSid = checkNotNull(sid) { "Expected active RemoteDesktop sessionId" }
                    controller.consumeControlMessage(
                        buildJsonObject {
                            put("type", "host.desktop.state")
                            put("protocolVersion", PROTOCOL_VERSION)
                            put("platform", "darwin")
                            put("activeSessionId", activeSid)
                            put("activeDisplayId", "disp-1")
                            put("activeCodec", "h264")
                            put("controlEnabled", true)
                            put("audioEnabled", false)
                            put("transportMode", "e2ee")
                            put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                            put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                            put("displays", buildJsonArray {
                                add(buildJsonObject { put("id", "disp-1"); put("name", "Main"); put("width", 1920); put("height", 1080); put("isPrimary", true) })
                            })
                            put("supportedCodecs", buildJsonArray { add(JsonPrimitive("h264")) })
                        },
                    )
                    repeat(6) { idx ->
                        val orbd = encodeRemoteDesktopMediaFrame(
                            RemoteDesktopMediaFrame("h264", true, 640, 360, 100, (idx + 1).toLong(), ((idx + 1) * 16).toLong(), h264Bytes),
                        )
                        controller.consumeBinaryFrame(ArtifactChunkFrame(REMOTE_DESKTOP_BINARY_RUNTIME_ID, activeSid, 0L, orbd))
                        Thread.sleep(35L)
                    }
                }

                compose.waitForIdle()
                Thread.sleep(500L)
                awaitSessionAndPushFrames()
                Thread.sleep(450L)

                // Close floating Chat mini-window via side rail toggle so full desktop canvas is unobstructed
                assertTrue(compose.onAllNodesWithTag("remote-desktop-floating-mini-window").fetchSemanticsNodes().isNotEmpty())
                compose.onNodeWithTag("remote-desktop-fab-chat").performClick()
                compose.waitForIdle()
                assertTrue(compose.onAllNodesWithTag("remote-desktop-floating-mini-window").fetchSemanticsNodes().isEmpty())

                val baseRed = countRedPixels(instrumentation.uiAutomation.takeScreenshot())
                assertTrue("Expected rendered H.264 center square ($baseRed)", baseRed > 1_000)

                // 1. Pinch-to-zoom BEFORE backgrounding (keep zoomed > 1.0x!)
                compose.onNodeWithTag("remote-desktop-viewport").performTouchInput {
                    val c = center
                    pinch(
                        start0 = c + Offset(-90f, 0f),
                        end0 = c + Offset(-200f, 0f),
                        start1 = c + Offset(90f, 0f),
                        end1 = c + Offset(200f, 0f),
                        durationMillis = 280L,
                    )
                }
                compose.waitForIdle()
                Thread.sleep(350L)
                val preBgZoomRed = countRedPixels(instrumentation.uiAutomation.takeScreenshot())
                assertTrue("Expected zoom reset pill before background", compose.onAllNodesWithTag("remote-desktop-zoom-reset").fetchSemanticsNodes().isNotEmpty())
                assertTrue("Expected visual magnification before background ($baseRed -> $preBgZoomRed)", preBgZoomRed > baseRed * 2)

                // 2. Simulate interrupted bottom-up swipe + background Home + Relay reconnect cycle
                compose.onNodeWithTag("remote-desktop-viewport").performTouchInput {
                    down(Offset(center.x, bottom - 6f))
                    moveTo(Offset(center.x, center.y))
                    cancel()
                }
                ParcelFileDescriptor.AutoCloseInputStream(
                    instrumentation.uiAutomation.executeShellCommand("input keyevent KEYCODE_HOME"),
                ).bufferedReader().use { it.readText() }
                stateFlow.value = stateFlow.value.markReconnecting()
                Thread.sleep(900L)

                val resumeCmd = "am start -W -n ${ComponentName(context, MainActivity::class.java).flattenToString()} -f 0x20000000"
                ParcelFileDescriptor.AutoCloseInputStream(
                    instrumentation.uiAutomation.executeShellCommand(resumeCmd),
                ).bufferedReader().use { it.readText() }
                Thread.sleep(260L)
                stateFlow.value = stateFlow.value.copy(
                    e2eReady = true,
                    connection = RelayConnection.ONLINE,
                    supportsRemoteDesktop = true,
                    desktopCapabilitiesConfirmed = true,
                )
                compose.waitForIdle()
                awaitSessionAndPushFrames()
                Thread.sleep(500L)
                compose.waitForIdle()

                // 3. Continue pinching to zoom FURTHER right after returning from background (without portrait toggle!)
                compose.onNodeWithTag("remote-desktop-viewport").performTouchInput {
                    val c = center
                    pinch(
                        start0 = c + Offset(-80f, 0f),
                        end0 = c + Offset(-250f, 0f),
                        start1 = c + Offset(80f, 0f),
                        end1 = c + Offset(250f, 0f),
                        durationMillis = 300L,
                    )
                }
                compose.waitForIdle()
                Thread.sleep(350L)
                awaitSessionAndPushFrames()
                Thread.sleep(250L)
                val postBgFurtherRed = countRedPixels(instrumentation.uiAutomation.takeScreenshot())
                assertTrue("Expected zoom pill after resuming from background", compose.onAllNodesWithTag("remote-desktop-zoom-reset").fetchSemanticsNodes().isNotEmpty())
                assertTrue(
                    "Expected continued visual magnification after background resume ($preBgZoomRed -> $postBgFurtherRed)",
                    postBgFurtherRed > preBgZoomRed,
                )

                // 4. Reset zoom -> 1.0x and pinch-to-zoom again
                compose.onNodeWithTag("remote-desktop-zoom-reset").performClick()
                compose.waitForIdle()
                Thread.sleep(300L)
                assertTrue("Expected zoom pill to hide at 1.0x", compose.onAllNodesWithTag("remote-desktop-zoom-reset").fetchSemanticsNodes().isEmpty())
                val resetRed = countRedPixels(instrumentation.uiAutomation.takeScreenshot())
                assertTrue("Expected visual reset to 1.0x ($resetRed vs $preBgZoomRed)", resetRed < preBgZoomRed)

                compose.onNodeWithTag("remote-desktop-viewport").performTouchInput {
                    val c = center
                    pinch(
                        start0 = c + Offset(-70f, 0f),
                        end0 = c + Offset(-220f, 0f),
                        start1 = c + Offset(70f, 0f),
                        end1 = c + Offset(220f, 0f),
                        durationMillis = 280L,
                    )
                }
                compose.waitForIdle()
                Thread.sleep(300L)
                assertTrue("Expected zoom pill on fresh pinch after reset", compose.onAllNodesWithTag("remote-desktop-zoom-reset").fetchSemanticsNodes().isNotEmpty())

                // 5. Non-regression check: 1-finger trackpad move + tap click still emit host.desktop.input mouse events
                sentControls.clear()
                compose.onNodeWithTag("remote-desktop-viewport").performTouchInput {
                    swipe(start = center, end = center + Offset(120f, 60f), durationMillis = 160L)
                }
                compose.waitForIdle()
                compose.onNodeWithTag("remote-desktop-viewport").performClick()
                compose.waitForIdle()
                Thread.sleep(200L)
                val mouseActions = sentControls
                    .filter { it["type"]?.jsonPrimitive?.content == "host.desktop.input" }
                    .flatMap { it["events"]?.jsonArray.orEmpty() }
                    .mapNotNull { it.jsonObject["action"]?.jsonPrimitive?.content }
                assertTrue("Expected trackpad move & click input events ($mouseActions)", "move" in mouseActions && "click" in mouseActions)

                // 6. Non-regression check: expand HUD -> exit fullscreen (portrait) -> re-enter fullscreen (landscape)
                compose.onNodeWithTag("remote-desktop-hud-more").performClick()
                compose.waitForIdle()
                compose.onNodeWithContentDescription(L10n.tr("退出全屏")).performClick()
                compose.waitForIdle()
                Thread.sleep(350L)
                assertFalse(compose.onAllNodesWithTag("remote-desktop-edge-quick-rail").fetchSemanticsNodes().isNotEmpty())
                compose.onNodeWithContentDescription(L10n.tr("全屏")).performClick()
                compose.waitForIdle()
                Thread.sleep(350L)
                assertTrue(compose.onAllNodesWithTag("remote-desktop-edge-quick-rail").fetchSemanticsNodes().isNotEmpty())
            }
        } finally {
            controller.close()
            controllerScope.cancel()
        }
    }
}
