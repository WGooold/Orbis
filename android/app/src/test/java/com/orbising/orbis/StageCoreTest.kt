package com.orbising.orbis

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unit tests for ADR-0139 Orbis Stage Core Android models, search/grouping, feature negotiation,
 * `fence` text composition buffer, and zero-reflow local keyboard avoidance math.
 */
class StageCoreTest {
    private val json = Json { ignoreUnknownKeys = true }

    // ── 1. Feature Negotiation & Protocol Payload Compatibility ──

    @Test
    fun featureNegotiationAdvertisesStageOnlyWhenHostSupportsIt() {
        val v0136HostReady = buildJsonObject {
            put("hostFeatures", buildJsonArray {
                add(JsonPrimitive("device.features"))
                add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
            })
            put("deviceFeatures", buildJsonArray {})
        }
        val legacyRequested = requestedAgentFeatures(v0136HostReady)
        assertTrue(HOST_FEATURE_REMOTE_DESKTOP in legacyRequested)
        assertFalse(HOST_FEATURE_DESKTOP_STAGE in legacyRequested)
        assertFalse(readyAdmitsRemoteDesktopStage(v0136HostReady))

        val stageHostReady = buildJsonObject {
            put("hostFeatures", buildJsonArray {
                add(JsonPrimitive("device.features"))
                add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
                add(JsonPrimitive(HOST_FEATURE_DESKTOP_STAGE))
            })
            put("deviceFeatures", buildJsonArray {})
        }
        val stageRequested = requestedAgentFeatures(stageHostReady)
        assertTrue(HOST_FEATURE_REMOTE_DESKTOP in stageRequested)
        assertTrue(HOST_FEATURE_DESKTOP_STAGE in stageRequested)
        assertFalse(readyAdmitsRemoteDesktopStage(stageHostReady))

        val admittedReady = buildJsonObject {
            put("hostFeatures", buildJsonArray {
                add(JsonPrimitive("device.features"))
                add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
                add(JsonPrimitive(HOST_FEATURE_DESKTOP_STAGE))
            })
            put("deviceFeatures", buildJsonArray {
                add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
                add(JsonPrimitive(HOST_FEATURE_DESKTOP_STAGE))
            })
        }
        assertTrue(readyAdmitsRemoteDesktopStage(admittedReady))
    }

    @Test
    fun startAndConfigurePayloadsOmitStageFieldsWhenNullForLegacyCompatibility() {
        val sid = "orbis-desktop:test-session-1234"
        val legacyStart = buildHostDesktopStartPayload(sessionId = sid)
        assertFalse("stageMode" in legacyStart)
        assertFalse("viewportPoints" in legacyStart)
        assertFalse("targetWindowId" in legacyStart)

        val stageStart = buildHostDesktopStartPayload(
            sessionId = sid,
            stageMode = RemoteDesktopStageMode.Stage,
            viewportPoints = RemoteDesktopStageViewport(390.0, 844.0, 3.0),
            targetWindowId = "win-42",
        )
        assertEquals("stage", stageStart["stageMode"]?.jsonPrimitive?.contentOrNull)
        assertEquals("win-42", stageStart["targetWindowId"]?.jsonPrimitive?.contentOrNull)
        val vp = stageStart["viewportPoints"]?.jsonObject
        assertNotNull(vp)
        assertEquals(390.0, vp!!["width"]!!.jsonPrimitive.content.toDouble(), 0.01)
        assertEquals(844.0, vp["height"]!!.jsonPrimitive.content.toDouble(), 0.01)
        assertEquals(3.0, vp["scale"]!!.jsonPrimitive.content.toDouble(), 0.01)

        val legacyScroll = RemoteDesktopInputEvent.Mouse(
            action = "scroll",
            scrollX = 0.0,
            scrollY = -24.0,
        ).toJsonObject()
        assertFalse("scrollPhase" in legacyScroll)

        val stageScroll = RemoteDesktopInputEvent.Mouse(
            action = "scroll",
            scrollX = 0.0,
            scrollY = -24.0,
            scrollPhase = "began",
        ).toJsonObject()
        assertEquals("began", stageScroll["scrollPhase"]?.jsonPrimitive?.contentOrNull)
    }

    // ── 2. StageModels Parsing, Filtering & Grouping ──

    @Test
    fun parseHostDesktopStateIncludesStageBlock() {
        val raw = json.parseToJsonElement(
            """
            {
              "type": "host.desktop.state",
              "platform": "darwin",
              "policy": { "enabled": true, "allowInput": true },
              "permissions": { "screenRecording": "granted", "accessibility": "granted" },
              "displays": [],
              "supportedCodecs": ["h264"],
              "stage": {
                "mode": "stage",
                "backend": "cg_virtual_display",
                "activeWindowId": "9012",
                "activePid": 4412,
                "activeAppName": "Safari",
                "activeBundleId": "com.apple.Safari",
                "shownArea": { "x": 100, "y": 24, "width": 780, "height": 1688 }
              }
            }
            """.trimIndent(),
        ).jsonObject

        val state = parseHostDesktopStateMessage(raw)
        val stage = state.stage
        assertNotNull(stage)
        assertEquals(RemoteDesktopStageMode.Stage, stage!!.mode)
        assertEquals(RemoteDesktopStageBackend.CgVirtualDisplay, stage.backend)
        assertEquals("9012", stage.activeWindowId)
        assertEquals(4412, stage.activePid)
        assertEquals("Safari", stage.activeAppName)
        assertEquals("com.apple.Safari", stage.activeBundleId)
        assertEquals(780.0, stage.shownArea!!.width, 0.01)
    }

    @Test
    fun parseStageLauncherAndEventsWorkCleanly() {
        val launcherRaw = json.parseToJsonElement(
            """
            {
              "type": "host.desktop.stage.launcher.state",
              "requestId": "req-1",
              "sessionId": "orbis-desktop:test-session-1234",
              "windows": [
                {
                  "windowId": "w1",
                  "pid": 100,
                  "appName": "备忘录",
                  "bundleId": "com.apple.Notes",
                  "title": "项目笔记",
                  "bounds": { "x": 0, "y": 0, "width": 400, "height": 800 },
                  "isFocused": false,
                  "isMinimized": false,
                  "pinyinFull": "beiwanglu xiangmubiji",
                  "pinyinInitials": "bwl xmbj"
                },
                {
                  "windowId": "w2",
                  "pid": 100,
                  "appName": "备忘录",
                  "bundleId": "com.apple.Notes",
                  "title": "周报",
                  "bounds": { "x": 0, "y": 0, "width": 400, "height": 800 },
                  "isFocused": true,
                  "isMinimized": false,
                  "pinyinFull": "beiwanglu zhoubao",
                  "pinyinInitials": "bwl zb"
                },
                {
                  "windowId": "w3",
                  "pid": 200,
                  "appName": "Safari",
                  "bundleId": "com.apple.Safari",
                  "title": "GitHub",
                  "bounds": { "x": 0, "y": 0, "width": 400, "height": 800 },
                  "isFocused": false,
                  "isMinimized": true
                }
              ],
              "apps": [
                {
                  "appId": "com.apple.Safari",
                  "appName": "Safari",
                  "bundleId": "com.apple.Safari",
                  "pid": 200,
                  "isRunning": true,
                  "windowCount": 1,
                  "dockIndex": 2,
                  "iconPngBase64": "aWNvbg=="
                },
                {
                  "appId": "com.apple.Notes",
                  "appName": "备忘录",
                  "bundleId": "com.apple.Notes",
                  "pid": 100,
                  "isRunning": true,
                  "windowCount": 2,
                  "dockIndex": 0,
                  "pinyinFull": "beiwanglu",
                  "pinyinInitials": "bwl"
                }
              ]
            }
            """.trimIndent(),
        ).jsonObject

        val parsed = parseHostDesktopStageLauncherState(launcherRaw)
        assertNotNull(parsed)
        assertEquals(3, parsed!!.windows.size)
        assertEquals(2, parsed.apps.size)

        // Dock apps sorted by dockIndex ascending
        val dock = stageDockApps(parsed.apps)
        assertEquals(listOf("com.apple.Notes", "com.apple.Safari"), dock.map { it.appId })

        // Grouping puts active window & active app group first
        val groups = groupStageWindowsByApp(parsed.windows, parsed.apps, activeWindowId = "w3")
        assertEquals(2, groups.size)
        assertEquals("Safari", groups[0].appName)
        assertEquals("aWNvbg==", groups[0].iconPngBase64)
        assertEquals("备忘录", groups[1].appName)
        assertEquals(listOf("w2", "w1"), groups[1].windows.map { it.windowId })

        // Pinyin full & initials filtering
        assertEquals(1, filterStageLauncherWindows(parsed.windows, "xmbj").size)
        assertEquals("w1", filterStageLauncherWindows(parsed.windows, "xmbj").first().windowId)
        assertEquals(2, filterStageLauncherWindows(parsed.windows, "beiwanglu").size)
        assertEquals(1, filterStageLauncherApps(parsed.apps, "bwl").size)
        assertEquals(0, filterStageLauncherApps(parsed.apps, "nonexistent").size)

        // text_focus event parsing
        val eventRaw = json.parseToJsonElement(
            """
            {
              "type": "host.desktop.stage.event",
              "sessionId": "orbis-desktop:test-session-1234",
              "eventKind": "text_focus",
              "focused": true,
              "caretNormRect": { "x": 120, "y": 800, "width": 4, "height": 40 }
            }
            """.trimIndent(),
        ).jsonObject
        val ev = parseHostDesktopStageEvent(eventRaw)
        assertNotNull(ev)
        assertEquals(StageEventKind.TextFocus, ev!!.eventKind)
        assertEquals(true, ev.focused)
        assertEquals(820f, ev.caretNormRect!!.centerYNorm, 0.01f)
    }

    // ── 3. StageTextComposition `fence` Logic ──

    @Test
    fun textCompositionTracksDeltaAndEnforcesReturnTabFence() {
        var comp = StageTextComposition()

        // Normal commit appends with 0 backspaces
        val (c1, d1) = comp.commitText("hello world")
        comp = c1
        assertNotNull(d1)
        assertEquals(0, d1!!.backspacesBefore)
        assertEquals("hello world", d1.text)
        assertEquals(0, comp.fenceUtf16)

        // Dictation / post-commit edit revises trailing word with exact backspace count
        val (c2, d2) = comp.applyExternalTextEdit("hello orbis")
        comp = c2
        assertNotNull(d2)
        assertEquals(5, d2!!.backspacesBefore)
        assertEquals("orbis", d2.text)

        // Return advances fence watermark to end of buffer
        val (c3, d3) = comp.commitSpecialKey(StageTextSpecialKey.ReturnKey)
        comp = c3
        assertEquals("\n", d3.text)
        assertEquals(comp.committedBuffer.length, comp.fenceUtf16)

        // Attempt to edit BEFORE the fence is safely rejected (null delta)
        val (c4, d4) = comp.applyExternalTextEdit("hello changed\n")
        assertNull(d4)
        assertEquals(comp.committedBuffer, c4.committedBuffer)

        // Commit new line after fence, then revise only the post-fence text
        val (c5, _) = comp.commitText("你好世界")
        comp = c5
        val (c6, d6) = comp.applyExternalTextEdit("hello orbis\n你好Orbis")
        comp = c6
        assertNotNull(d6)
        assertEquals(2, d6!!.backspacesBefore) // "世界" = 2 grapheme clusters
        assertEquals("Orbis", d6.text)

        // deleteBeforeCursor stops cleanly at fenceUtf16
        val (c7, absorbed) = comp.deleteBeforeCursor(20)
        assertEquals(7, absorbed) // "你好Orbis" = 7 clusters; never deletes across '\n' fence
        assertEquals("hello orbis\n", c7.committedBuffer)
    }

    @Test
    fun textCompositionCountsEmojiGraphemeClustersAndSegmentsCleanly() {
        assertEquals(1, countExtendedGraphemeClusters("👋"))
        assertEquals(3, countExtendedGraphemeClusters("a👋中"))

        val segments = stageImeSegments("abc\ndef\tghi").toList()
        assertEquals(listOf("abc", "\n", "def", "\t", "ghi"), segments)

        val commits = mutableListOf<String>()
        val markedHistory = mutableListOf<String>()
        val editor = StageImeEditor(
            onMarked = { markedHistory.add(it) },
            onCommit = {
                commits.add(it)
                true
            },
        )
        assertTrue(editor.compose("nihao"))
        assertEquals(listOf("nihao"), markedHistory)
        assertTrue(commits.isEmpty())
        editor.close()
        // Closing/restarting editor must NOT commit marked text
        assertTrue(commits.isEmpty())
        assertFalse(editor.commit("ignored"))
    }

    // ── 4. Zero-Reflow Local Keyboard Avoidance (`computeStageImePanY`) ──

    @Test
    fun computeStageImePanYZeroWhenClosedOrUnoccluded() {
        // IME closed
        assertEquals(
            0f,
            computeStageImePanY(
                canvasHeightPx = 2400f,
                imeBottomPx = 0f,
                keyRowHeightPx = 132f,
                focusNormY = 850f,
                breathingMarginPx = 144f,
            ),
            0.01f,
        )
        // Unknown focus
        assertEquals(
            0f,
            computeStageImePanY(
                canvasHeightPx = 2400f,
                imeBottomPx = 900f,
                keyRowHeightPx = 132f,
                focusNormY = null,
                breathingMarginPx = 144f,
            ),
            0.01f,
        )
        // Upper screen input already above occlusion ceiling (2400 - 900 - 132 - 144 = 1224; focusY = 480)
        assertEquals(
            0f,
            computeStageImePanY(
                canvasHeightPx = 2400f,
                imeBottomPx = 900f,
                keyRowHeightPx = 132f,
                focusNormY = 200f,
                breathingMarginPx = 144f,
            ),
            0.01f,
        )
    }

    @Test
    fun computeStageImePanYShiftsOccludedInputAboveModifierBarAndClampsBottom() {
        val canvasHeight = 2400f
        val imeBottom = 900f
        val keyRow = 132f
        val margin = 144f
        val targetMaxY = canvasHeight - imeBottom - keyRow - margin // 1224f

        // Input at 80% down screen (focusY = 1920f) -> should shift by 1224 - 1920 = -696f
        val panY = computeStageImePanY(
            canvasHeightPx = canvasHeight,
            imeBottomPx = imeBottom,
            keyRowHeightPx = keyRow,
            focusNormY = 800f,
            breathingMarginPx = margin,
        )
        assertEquals(-696f, panY, 0.5f)
        assertEquals(targetMaxY, 1920f + panY, 0.5f)

        // Input at very bottom edge (focusNormY = 1000f -> focusY = 2400f) is clamped smoothly
        val bottomPanY = computeStageImePanY(
            canvasHeightPx = canvasHeight,
            imeBottomPx = imeBottom,
            keyRowHeightPx = keyRow,
            focusNormY = 1000f,
            breathingMarginPx = margin,
        )
        assertTrue(bottomPanY < 0f)
        val expectedMaxShift = imeBottom + keyRow + margin * 0.5f // 1104f
        assertEquals(-expectedMaxShift, bottomPanY, 0.5f)
        // Focused bottom edge still sits cleanly above the modifier bar top (2400 - 1104 = 1296 < 1368)
        assertTrue(canvasHeight + bottomPanY < canvasHeight - imeBottom - keyRow)
    }

    @Test
    fun buildsAndParsesStageMenuPrivacyCoverAndVirtualDisplayCursorMatch() {
        val listPayload = buildHostDesktopStageMenuListPayload(
            sessionId = "orbis-desktop:test-1234",
            requestId = "req-menu-1",
            pid = 4201,
            parentPath = listOf(1),
            query = "xinjian",
        )
        assertEquals("host.desktop.stage.menu.list", (listPayload["type"] as? JsonPrimitive)?.content)

        val invokePayload = buildHostDesktopStageMenuInvokePayload(
            sessionId = "orbis-desktop:test-1234",
            menuPath = listOf(1, 0),
            requestId = "req-menu-2",
        )
        assertEquals("host.desktop.stage.menu.invoke", (invokePayload["type"] as? JsonPrimitive)?.content)

        val parsedMenu = parseHostDesktopStageMenuState(
            buildJsonObject {
                put("type", "host.desktop.stage.menu.state")
                put("requestId", "req-menu-1")
                put("sessionId", "orbis-desktop:test-1234")
                put("pid", 4201)
                put("appName", "Finder")
                put(
                    "items",
                    kotlinx.serialization.json.buildJsonArray {
                        add(
                            buildJsonObject {
                                put("title", "新建访达窗口")
                                put(
                                    "menuPath",
                                    kotlinx.serialization.json.buildJsonArray {
                                        add(JsonPrimitive(1))
                                        add(JsonPrimitive(0))
                                    },
                                )
                                put("enabled", true)
                                put("hasSubmenu", false)
                                put("shortcut", "⌘N")
                            },
                        )
                    },
                )
            },
        )
        assertEquals(1, parsedMenu?.items?.size)
        assertEquals("⌘N", parsedMenu?.items?.first()?.shortcut)

        val privacyEv = parseHostDesktopStageEvent(
            buildJsonObject {
                put("type", "host.desktop.stage.event")
                put("sessionId", "orbis-desktop:test-1234")
                put("eventKind", "privacy_cover_changed")
                put("privacyCoverActive", false)
            },
        )
        assertEquals(StageEventKind.PrivacyCoverChanged, privacyEv?.eventKind)
        assertEquals(false, privacyEv?.privacyCoverActive)

        val stageCursor = RemoteDesktopCursorStateUi(
            displayId = "virtual-stage-99",
            normX = 500f,
            normY = 500f,
            visible = true,
            shape = "ibeam",
        )
        assertTrue(
            cursorMatchesActiveDisplay(
                stageCursor,
                activeDisplayId = "1",
                hostActiveDisplayId = "virtual-stage-99",
                isStageModeActive = true,
            ),
        )
    }

    @Test
    fun windowsSuperStageParsingTouchAndSnapSplit() {
        val parsed = parseRemoteDesktopStageState(
            buildJsonObject {
                put("mode", "stage")
                put("backend", "win_idd_virtual_display")
                put("activeWindowId", "hwnd-0x1024")
                put("activePid", 4320)
                put("activeAppName", "Chrome")
                put("secondaryWindowId", "hwnd-0x2048")
                put("secondaryPid", 5120)
                put("secondaryAppName", "Notepad")
                put("splitRatio", 0.5)
                put("dpiScalePercent", 225)
                put("refreshRate", 120)
                put("nativeTouch", true)
            },
        )
        assertNotNull(parsed)
        assertEquals(RemoteDesktopStageBackend.WinIddVirtualDisplay, parsed!!.backend)
        assertEquals("hwnd-0x2048", parsed.secondaryWindowId)
        assertEquals("Notepad", parsed.secondaryAppName)
        assertEquals(0.5, parsed.splitRatio)
        assertEquals(225, parsed.dpiScalePercent)
        assertEquals(120, parsed.refreshRate)
        assertEquals(true, parsed.nativeTouch)

        val winUi = RemoteDesktopUiState(
            stageNegotiated = true,
            stageMode = RemoteDesktopStageMode.Stage,
            hostState = HostDesktopStateUi(
                platform = "win32",
                stage = parsed,
            ),
        )
        assertTrue(winUi.isStageSupported)
        assertTrue(winUi.isStageModeActive)
        assertTrue(winUi.supportsNativeStageTouch)
        assertTrue(winUi.supportsStageSnapSplit)
        assertTrue(winUi.hasStageSecondaryWindow)
        assertEquals("Chrome + Notepad", winUi.activeStageDisplayTitle)

        val snapPayload = buildHostDesktopStageWindowActionPayload(
            sessionId = "orbis-desktop:win-1",
            action = StageWindowActionKind.SnapSecondary,
            requestId = "req-snap-1",
            windowId = "hwnd-0x2048",
            pid = 5120,
            appName = "Notepad",
            splitRatio = 0.5,
        )
        assertEquals("snap_secondary", snapPayload["action"]?.jsonPrimitive?.content)
        assertEquals("hwnd-0x2048", snapPayload["windowId"]?.jsonPrimitive?.content)
        assertEquals(0.5, snapPayload["splitRatio"]?.jsonPrimitive?.content?.toDouble())

        val touchPayload = buildHostDesktopInputPayload(
            sessionId = "orbis-desktop:win-1",
            events = listOf(
                RemoteDesktopInputEvent.Touch(
                    action = "down",
                    displayId = "sudovda-stage-1",
                    touches = listOf(
                        RemoteDesktopTouchPoint(id = 0, normX = 220.0, normY = 380.0, pressure = 0.6, pointerType = "touch"),
                        RemoteDesktopTouchPoint(id = 1, normX = 720.0, normY = 640.0, pressure = 0.85, tiltX = 10, tiltY = -6, pointerType = "pen"),
                    ),
                ),
            ),
        )
        assertEquals("host.desktop.input", touchPayload["type"]?.jsonPrimitive?.content)
        val firstEvent = (touchPayload["events"] as kotlinx.serialization.json.JsonArray).first() as kotlinx.serialization.json.JsonObject
        assertEquals("touch", firstEvent["kind"]?.jsonPrimitive?.content)
        assertEquals("down", firstEvent["action"]?.jsonPrimitive?.content)
        val touches = firstEvent["touches"] as kotlinx.serialization.json.JsonArray
        assertEquals(2, touches.size)
    }

    @Test
    fun controllerPreservesStageModeOnWin32HostAcrossPreStartReadAndToggle() {
        val sent = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-win-stage",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.setStageFeatureNegotiated(true)
            assertEquals(RemoteDesktopStageMode.Stage, controller.uiState.value.stageMode)

            // Pre-session host.desktop.state.read from win32 (activeSessionId = null, stage.mode = desktop)
            // must NOT clobber the user's Stage preference to Desktop before host.desktop.start runs.
            val preStartState = json.parseToJsonElement(
                """
                {
                  "type": "host.desktop.state",
                  "protocolVersion": 19,
                  "requestId": "req-pre-read",
                  "platform": "win32",
                  "policy": { "enabled": true, "allowInput": true, "mcpMode": "observe" },
                  "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                  "displays": [{ "id": "DISPLAY1", "name": "Main", "width": 2560, "height": 1440, "scaleFactor": 1.0, "isPrimary": true }],
                  "supportedCodecs": ["h264"],
                  "activeSessionId": null,
                  "activeDisplayId": null,
                  "activeCodec": null,
                  "stage": { "mode": "desktop", "backend": "desktop", "activeWindowId": null }
                }
                """.trimIndent(),
            ).jsonObject
            controller.consumeControlMessage(preStartState)
            assertEquals(RemoteDesktopStageMode.Stage, controller.uiState.value.stageMode)
            assertTrue(controller.uiState.value.isStageSupported)
            assertTrue(controller.uiState.value.isStageModeActive)

            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)
            val deadline = System.currentTimeMillis() + 1_500L
            while (System.currentTimeMillis() < deadline &&
                synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } }
            ) {
                Thread.sleep(20L)
            }
            val startMsg = synchronized(sent) {
                sent.lastOrNull { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            }
            assertNotNull(startMsg)
            assertEquals("stage", startMsg!!["stageMode"]?.jsonPrimitive?.content)

            val winStageAck = json.parseToJsonElement(
                """
                {
                  "type": "host.desktop.state",
                  "protocolVersion": 19,
                  "requestId": "${startMsg["requestId"]!!.jsonPrimitive.content}",
                  "platform": "win32",
                  "policy": { "enabled": true, "allowInput": true, "mcpMode": "observe" },
                  "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                  "displays": [{ "id": "sudovda-stage-1", "name": "Stage", "width": 1179, "height": 2556, "scaleFactor": 2.25, "isPrimary": false }],
                  "supportedCodecs": ["h264"],
                  "activeSessionId": "$sid",
                  "activeDisplayId": "sudovda-stage-1",
                  "activeCodec": "h264",
                  "stage": {
                    "mode": "stage",
                    "backend": "win_idd_virtual_display",
                    "activeWindowId": "132512",
                    "activePid": 12580,
                    "activeAppName": "Gemini",
                    "refreshRate": 120,
                    "nativeTouch": true
                  }
                }
                """.trimIndent(),
            ).jsonObject
            controller.consumeControlMessage(winStageAck)
            assertEquals(RemoteDesktopStageMode.Stage, controller.uiState.value.stageMode)
            assertTrue(controller.uiState.value.isStageModeActive)
            assertTrue(controller.uiState.value.supportsNativeStageTouch)

            // Toggle Desktop -> Stage and simulate an older RTT state.read arriving before configure ack.
            controller.setStageMode(RemoteDesktopStageMode.Desktop)
            val toDesktopReq = sent.last { it["type"]?.jsonPrimitive?.content == "host.desktop.configure" }
            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "protocolVersion": 19,
                      "requestId": "${toDesktopReq["requestId"]!!.jsonPrimitive.content}",
                      "platform": "win32",
                      "policy": { "enabled": true, "allowInput": true, "mcpMode": "observe" },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [{ "id": "DISPLAY1", "name": "Main", "width": 2560, "height": 1440, "scaleFactor": 1.0, "isPrimary": true }],
                      "supportedCodecs": ["h264"],
                      "activeSessionId": "$sid",
                      "activeDisplayId": "DISPLAY1",
                      "activeCodec": "h264",
                      "stage": { "mode": "desktop", "backend": "desktop", "activeWindowId": null }
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertEquals(RemoteDesktopStageMode.Desktop, controller.uiState.value.stageMode)

            controller.setStageMode(RemoteDesktopStageMode.Stage)
            assertEquals(RemoteDesktopStageMode.Stage, controller.uiState.value.stageMode)
            val staleRttRead = json.parseToJsonElement(
                """
                {
                  "type": "host.desktop.state",
                  "protocolVersion": 19,
                  "requestId": "rtt-ping-stale",
                  "platform": "win32",
                  "policy": { "enabled": true, "allowInput": true, "mcpMode": "observe" },
                  "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                  "displays": [{ "id": "DISPLAY1", "name": "Main", "width": 2560, "height": 1440, "scaleFactor": 1.0, "isPrimary": true }],
                  "supportedCodecs": ["h264"],
                  "activeSessionId": "$sid",
                  "activeDisplayId": "DISPLAY1",
                  "activeCodec": "h264",
                  "stage": { "mode": "desktop", "backend": "desktop", "activeWindowId": null }
                }
                """.trimIndent(),
            ).jsonObject
            controller.consumeControlMessage(staleRttRead)
            assertEquals(RemoteDesktopStageMode.Stage, controller.uiState.value.stageMode)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun prefersStageOrientationByDefaultAcrossPortraitAndLandscapeAndAutoUpgradesOnLateNegotiation() {
        val initialUi = RemoteDesktopUiState()
        assertEquals(RemoteDesktopStageMode.Stage, initialUi.stageMode)
        assertTrue(initialUi.prefersStageOrientation)

        val linuxUi = initialUi.copy(hostState = HostDesktopStateUi(platform = "linux"))
        assertFalse(linuxUi.prefersStageOrientation)

        val sent = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-late-stage",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            // Start session BEFORE stageNegotiated arrives -> prefersStageOrientation stays true (zero 90° spin!)
            assertTrue(controller.uiState.value.prefersStageOrientation)
            controller.updateStageViewport(393f, 852f, 3f)
            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)
            val deadline = System.currentTimeMillis() + 1_500L
            while (System.currentTimeMillis() < deadline &&
                synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } }
            ) {
                Thread.sleep(20L)
            }

            // Late feature negotiation arrives -> automatically configures active session into Stage mode!
            controller.setStageFeatureNegotiated(true)
            assertTrue(controller.uiState.value.isStageModeActive)
            assertTrue(controller.uiState.value.prefersStageOrientation)
            val upgradeCfg = synchronized(sent) {
                sent.firstOrNull {
                    it["type"]?.jsonPrimitive?.content == "host.desktop.configure" &&
                        it["stageMode"]?.jsonPrimitive?.content == "stage"
                }
            }
            assertNotNull(upgradeCfg)
        } finally {
            controller.close()
            scope.cancel()
        }
    }
}
