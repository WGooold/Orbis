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

        // text_focus event parsing (including ADR-0147 secure & tap settlement fields)
        val eventRaw = json.parseToJsonElement(
            """
            {
              "type": "host.desktop.stage.event",
              "sessionId": "orbis-desktop:test-session-1234",
              "eventKind": "text_focus",
              "focused": true,
              "secure": true,
              "tapTriggered": true,
              "tapHitEditable": true,
              "caretNormRect": { "x": 120, "y": 800, "width": 4, "height": 40 }
            }
            """.trimIndent(),
        ).jsonObject
        val ev = parseHostDesktopStageEvent(eventRaw)
        assertNotNull(ev)
        assertEquals(StageEventKind.TextFocus, ev!!.eventKind)
        assertEquals(true, ev.focused)
        assertEquals(true, ev.secure)
        assertEquals(true, ev.tapTriggered)
        assertEquals(true, ev.tapHitEditable)
        assertEquals(820f, ev.caretNormRect!!.centerYNorm, 0.01f)

        assertEquals(
            StageTapKeyboardAction.None,
            resolveStageTapKeyboardAction(tapTriggered = false, focused = true, tapHitEditable = true, manualKeyboardOpen = false),
        )
        assertEquals(
            StageTapKeyboardAction.OpenAuto,
            resolveStageTapKeyboardAction(tapTriggered = true, focused = true, tapHitEditable = true, manualKeyboardOpen = false),
        )
        assertEquals(
            StageTapKeyboardAction.None,
            resolveStageTapKeyboardAction(tapTriggered = true, focused = true, tapHitEditable = false, manualKeyboardOpen = false),
        )
        assertEquals(
            StageTapKeyboardAction.DismissAuto,
            resolveStageTapKeyboardAction(tapTriggered = true, focused = false, tapHitEditable = false, manualKeyboardOpen = false),
        )
        assertEquals(
            StageTapKeyboardAction.None,
            resolveStageTapKeyboardAction(tapTriggered = true, focused = false, tapHitEditable = false, manualKeyboardOpen = true),
        )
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
        val expectedMaxShift = imeBottom + keyRow // 1032f (flush with modifier bar top, no black gap)
        assertEquals(-expectedMaxShift, bottomPanY, 0.5f)
        // Focused bottom edge sits flush at the modifier bar top (2400 - 1032 = 1368 == 2400 - 900 - 132)
        assertEquals(canvasHeight - imeBottom - keyRow, canvasHeight + bottomPanY, 0.5f)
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
        assertEquals("pen", firstEvent["pointerType"]?.jsonPrimitive?.content)
        val points = firstEvent["points"] as kotlinx.serialization.json.JsonArray
        assertEquals(2, points.size)
        assertFalse("pointerType" in points.first().jsonObject)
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

    @Test
    fun sendTouchInputCoalescesMovesAndDrainsWithoutSpinLoop() {
        val sent = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        var fakeClockMs = 1_000L
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-win-touch-coalesce",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
            clockMs = { fakeClockMs },
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)
            val deadline = System.currentTimeMillis() + 1_500L
            while (System.currentTimeMillis() < deadline &&
                synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } }
            ) {
                Thread.sleep(20L)
            }
            sent.clear()

            controller.sendTouchInput(
                action = "down",
                touches = listOf(RemoteDesktopTouchPoint(id = 0, normX = 300.0, normY = 400.0, pressure = 0.7, pointerType = "touch")),
                displayId = "DISPLAY315",
            )
            // First move sends immediately, second move 2ms later is coalesced, discrete `up` cancels trailing move cleanly.
            controller.sendTouchInput(
                action = "move",
                touches = listOf(RemoteDesktopTouchPoint(id = 0, normX = 310.0, normY = 410.0, pressure = 0.7, pointerType = "touch")),
                displayId = "DISPLAY315",
            )
            fakeClockMs += 2L
            controller.sendTouchInput(
                action = "move",
                touches = listOf(RemoteDesktopTouchPoint(id = 0, normX = 320.0, normY = 420.0, pressure = 0.7, pointerType = "touch")),
                displayId = "DISPLAY315",
            )
            fakeClockMs += 2L
            controller.sendTouchInput(
                action = "up",
                touches = listOf(RemoteDesktopTouchPoint(id = 0, normX = 325.0, normY = 425.0, pressure = 0.0, pointerType = "touch")),
                displayId = "DISPLAY315",
            )

            val inputActions = synchronized(sent) {
                sent.filter { it["type"]?.jsonPrimitive?.content == "host.desktop.input" }
                    .mapNotNull { pkt ->
                        val ev = (pkt["events"] as? kotlinx.serialization.json.JsonArray)?.firstOrNull()?.jsonObject
                        ev?.get("action")?.jsonPrimitive?.content
                    }
            }
            assertEquals(listOf("down", "move", "up"), inputActions)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun stageImeEditorSurvivesDismissAndReopenWithoutBrickingInputConnection() {
        val commits = mutableListOf<String>()
        val markedHistory = mutableListOf<String>()
        val editor = StageImeEditor(
            onMarked = { markedHistory.add(it) },
            onCommit = {
                commits.add(it)
                true
            },
        )
        // 1. Open IME & type first phrase
        assertTrue(editor.compose("nihao"))
        assertTrue(editor.commit("你好"))
        assertEquals(listOf("你好"), commits)

        // 2. Start composing "shijie", then user closes IME (or taps another remote input box):
        //    discardMarked() clears uncommitted Pinyin WITHOUT closing the reused InputConnection,
        //    and a teardown finishComposingText() -> commit() must NOT commit stale "shijie".
        assertTrue(editor.compose("shijie"))
        editor.discardMarked()
        assertEquals("", editor.marked)
        assertTrue(editor.commit()) // teardown finishComposingText() no-op
        assertEquals(listOf("你好"), commits)
        assertFalse(editor.closed)

        // 3. Reopen IME on the SAME Android InputConnection -> composing & committing MUST still work!
        assertTrue(editor.compose("zaicishuru"))
        assertTrue(editor.commit("再次输入成功"))
        assertEquals(listOf("你好", "再次输入成功"), commits)
    }

    @Test
    fun deleteUtf16AndCodePointsBeforeCursorPreserveSurrogatePairsAndFence() {
        var comp = StageTextComposition()
        comp = comp.commitText("a🚀").first
        assertEquals("a🚀", comp.editablePreviewText)

        // Gboard calls deleteSurroundingText(2, 0) (2 UTF-16 code units) for a single emoji "🚀":
        // must absorb 1 grapheme cluster (not 2!) with 0 remaining raw Backspaces, leaving "a" intact.
        val (afterEmoji, absorbedEmoji, remEmoji) = comp.deleteUtf16BeforeCursor(2)
        assertEquals("a", afterEmoji.committedBuffer)
        assertEquals(1, absorbedEmoji)
        assertEquals(0, remEmoji)

        // Code-point deletion after Return fence must stop at fence and forward remaining Backspaces.
        val (fenced, _) = afterEmoji.commitSpecialKey(StageTextSpecialKey.ReturnKey)
        assertEquals("", fenced.editablePreviewText)
        val withPostFence = fenced.commitText("测🚀").first
        assertEquals("测🚀", withPostFence.editablePreviewText)
        val (afterCp, absorbedCp, remCp) = withPostFence.deleteCodePointsBeforeCursor(3)
        assertEquals(fenced.committedBuffer, afterCp.committedBuffer)
        assertEquals(2, absorbedCp)
        assertEquals(1, remCp)
    }

    @Test
    fun desktopModePrivacyCoverTogglesSurvivesModeSwitchesAndResetsOnBreakGlass() {
        val sent = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        var fakeClockMs = 5_000L
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-desk-privacy",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
            clockMs = { fakeClockMs },
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.setStageMode(RemoteDesktopStageMode.Desktop)
            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)
            val deadline = System.currentTimeMillis() + 1_500L
            while (System.currentTimeMillis() < deadline &&
                synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } }
            ) {
                Thread.sleep(20L)
            }
            val startMsg = synchronized(sent) { sent.last { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } }
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("requestId", startMsg["requestId"]!!.jsonPrimitive.content)
                    put("platform", "win32")
                    put("activeSessionId", sid)
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put("stage", buildJsonObject { put("mode", "desktop"); put("backend", "desktop") })
                },
            )
            assertEquals(RemoteDesktopStageMode.Desktop, controller.uiState.value.stageMode)

            // Toggle privacy cover ON in Desktop Mode; stale in-flight state must not flicker it off
            sent.clear()
            controller.setStagePrivacyCover(true)
            assertEquals(true, controller.uiState.value.stagePrivacyCover)
            val privacyCfg = synchronized(sent) { sent.last { it["type"]?.jsonPrimitive?.content == "host.desktop.configure" } }
            assertEquals("true", privacyCfg["privacyCover"]?.jsonPrimitive?.content)

            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("requestId", "stale-rtt-1")
                    put("platform", "win32")
                    put("activeSessionId", sid)
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put("stage", buildJsonObject { put("mode", "desktop"); put("backend", "desktop") })
                },
            )
            assertEquals(true, controller.uiState.value.stagePrivacyCover)

            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("requestId", privacyCfg["requestId"]!!.jsonPrimitive.content)
                    put("platform", "win32")
                    put("activeSessionId", sid)
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put(
                        "stage",
                        buildJsonObject {
                            put("mode", "desktop")
                            put("backend", "desktop")
                            put("privacyCoverActive", true)
                        },
                    )
                },
            )
            assertEquals(true, controller.uiState.value.stagePrivacyCover)

            // Switching Stage <-> Desktop preserves privacy cover
            controller.setStageMode(RemoteDesktopStageMode.Stage)
            assertEquals(true, controller.uiState.value.stagePrivacyCover)
            controller.setStageMode(RemoteDesktopStageMode.Desktop)
            assertEquals(true, controller.uiState.value.stagePrivacyCover)
            val backToDeskCfg = synchronized(sent) { sent.last { it["type"]?.jsonPrimitive?.content == "host.desktop.configure" } }
            assertEquals("true", backToDeskCfg["privacyCover"]?.jsonPrimitive?.content)

            // Break-glass event in Desktop Mode resets toggle and surfaces notice
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.stage.event")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("sessionId", sid)
                    put("eventKind", "privacy_cover_changed")
                    put("privacyCoverActive", false)
                },
            )
            assertEquals(false, controller.uiState.value.stagePrivacyCover)
            assertEquals(L10n.tr("隐私黑屏已在电脑端解除"), controller.uiState.value.stageNotice)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun stageDockCustomizationPinsUnpinsHidesRestoresAndSerializes() {
        val finder = StageLauncherAppUi(
            appId = "com.apple.finder",
            appName = "Finder",
            bundleId = "com.apple.finder",
            pid = 101,
            isRunning = true,
            windowCount = 1,
            dockIndex = 0,
        )
        val safari = StageLauncherAppUi(
            appId = "com.apple.Safari",
            appName = "Safari",
            bundleId = "com.apple.Safari",
            pid = 102,
            isRunning = true,
            windowCount = 1,
            dockIndex = 1,
        )
        val wechat = StageLauncherAppUi(
            appId = "com.tencent.xinWeChat",
            appName = "WeChat",
            bundleId = "com.tencent.xinWeChat",
            isRunning = false,
            windowCount = 0,
        )
        val cursor = StageLauncherAppUi(
            appId = "com.todesktop.cursor",
            appName = "Cursor",
            bundleId = "com.todesktop.cursor",
            isRunning = false,
            windowCount = 0,
        )
        val allApps = listOf(finder, safari, wechat, cursor)

        // Default: host dock apps only
        assertEquals(listOf("com.apple.finder", "com.apple.Safari"), stageDockApps(allApps).map { it.appId })
        assertTrue(isAppInStageDock(finder))
        assertFalse(isAppInStageDock(wechat))

        // Pin WeChat & Cursor from All Apps
        val (s1, added1) = toggleStageDockApp(wechat, StageDockCustomState())
        assertTrue(added1)
        val (s2, added2) = toggleStageDockApp(cursor, s1)
        assertTrue(added2)
        assertEquals(
            listOf("com.apple.finder", "com.apple.Safari", "com.tencent.xinWeChat", "com.todesktop.cursor"),
            stageDockApps(allApps, s2).map { it.appId },
        )

        // Hide host-docked Safari
        val (s3, added3) = toggleStageDockApp(safari, s2)
        assertFalse(added3)
        assertFalse(isAppInStageDock(safari, s3))
        assertEquals(
            listOf("com.apple.finder", "com.tencent.xinWeChat", "com.todesktop.cursor"),
            stageDockApps(allApps, s3).map { it.appId },
        )

        // Restore Safari -> back in original host dock order
        val (s4, added4) = toggleStageDockApp(safari, s3)
        assertTrue(added4)
        assertTrue(isAppInStageDock(safari, s4))
        assertEquals(
            listOf("com.apple.finder", "com.apple.Safari", "com.tencent.xinWeChat", "com.todesktop.cursor"),
            stageDockApps(allApps, s4).map { it.appId },
        )

        // Unpin WeChat
        val (s5, added5) = toggleStageDockApp(wechat, s4)
        assertFalse(added5)
        assertFalse(isAppInStageDock(wechat, s5))
        assertEquals(
            listOf("com.apple.finder", "com.apple.Safari", "com.todesktop.cursor"),
            stageDockApps(allApps, s5).map { it.appId },
        )

        // JSON encode / decode roundtrip
        val encoded = encodeStageDockCustomState(s3)
        assertEquals(s3, decodeStageDockCustomState(encoded))
        assertEquals(StageDockCustomState(), decodeStageDockCustomState(null))
        assertEquals(StageDockCustomState(), decodeStageDockCustomState("{invalid"))
    }

    @Test
    fun virtualMicrophoneEncodes48kHzMonoAdpcmRoutesFramesPausesForDictationAndAutoMutesOnStop() {
        // 1. Verify 20ms @ 48kHz mono IMA ADPCM roundtrip fidelity (960 frames -> 500B ORBA packet)
        val monoSine = ShortArray(960) { i ->
            (kotlin.math.sin(2.0 * Math.PI * 440.0 * i / 48_000.0) * 18_000.0).toInt().toShort()
        }
        val adpcmBytes = encodeImaAdpcmMonoPayload(monoSine)
        assertEquals(4 + 480, adpcmBytes.size)
        val orbaBytes = encodeRemoteDesktopAudioPacket(
            RemoteDesktopAudioPacket(
                codec = "adpcm_ima",
                channels = 1,
                sampleRate = 48_000,
                sampleFrames = 960,
                seq = 7,
                timestampMs = 140L,
                data = adpcmBytes,
            ),
        )
        assertEquals(500, orbaBytes.size)
        val parsedPacket = decodeRemoteDesktopAudioPacket(orbaBytes)
        assertEquals(1, parsedPacket.channels)
        assertEquals(48_000, parsedPacket.sampleRate)
        val decodedPcm = decodeAudioPacketPcm16(parsedPacket)
        assertEquals(960, decodedPcm.size)
        var maxErr = 0
        for (i in 32 until 960) {
            val err = kotlin.math.abs(monoSine[i].toInt() - decodedPcm[i].toInt())
            if (err > maxErr) maxErr = err
        }
        assertTrue("Expected clean ADPCM sine fidelity, got maxErr=$maxErr", maxErr < 1_800)

        // 2. Verify ORBU kind=9 encrypted UDP mic packet layout (`"ORBU"` + `0x09` + `0,0,0` + 12B nonce + sealed)
        val key = ByteArray(32) { (it + 3).toByte() }
        val tok = "orbis-mic-token-1234".toByteArray(Charsets.UTF_8)
        val nonce = ByteArray(12) { (it + 9).toByte() }
        val orbuMic = encodeOrbuMicAudioPacket(key, tok, orbaBytes, nonce)
        assertEquals('O'.code.toByte(), orbuMic[0])
        assertEquals('R'.code.toByte(), orbuMic[1])
        assertEquals('B'.code.toByte(), orbuMic[2])
        assertEquals('U'.code.toByte(), orbuMic[3])
        assertEquals(ORBU_KIND_MIC_AUDIO.toByte(), orbuMic[4])
        val opened = Crypto.openAead(
            key,
            orbuMic.copyOfRange(8, 20),
            orbuMic.copyOfRange(0, 8),
            orbuMic.copyOfRange(20, orbuMic.size),
        )
        assertTrue(opened.copyOfRange(0, tok.size).contentEquals(tok))
        assertTrue(opened.copyOfRange(tok.size, opened.size).contentEquals(orbaBytes))

        // 3. Verify controller lifecycle: start -> enable mic -> emit frame -> pause for dictation -> view-only auto-mute
        val sent = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        var backendRunning = false
        var backendPaused = false
        var emitPacket: ((ByteArray) -> Unit)? = null
        val fakeMic = object : RemoteDesktopMicBackend {
            override fun start(
                onOrbaPacket: (ByteArray) -> Unit,
                onLevelChanged: (Float) -> Unit,
                onError: (String) -> Unit,
            ): Boolean {
                backendRunning = true
                emitPacket = onOrbaPacket
                onLevelChanged(0.65f)
                return true
            }
            override fun setPausedForDictation(paused: Boolean) {
                backendPaused = paused
            }
            override fun stop() {
                backendRunning = false
            }
            override fun close() {
                backendRunning = false
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-virtual-mic-test",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
            micBackend = fakeMic,
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)
            val deadline = System.currentTimeMillis() + 1_500L
            while (System.currentTimeMillis() < deadline &&
                synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } }
            ) {
                Thread.sleep(20L)
            }

            // Host advertises virtual mic support ("BlackHole 2ch")
            controller.consumeControlMessage(
                kotlinx.serialization.json.buildJsonObject {
                    put("type", kotlinx.serialization.json.JsonPrimitive("host.desktop.state"))
                    put("platform", kotlinx.serialization.json.JsonPrimitive("darwin"))
                    put("activeSessionId", kotlinx.serialization.json.JsonPrimitive(sid!!))
                    put("micSupported", kotlinx.serialization.json.JsonPrimitive(true))
                    put("micDeviceName", kotlinx.serialization.json.JsonPrimitive("BlackHole 2ch"))
                    put("micEnabled", kotlinx.serialization.json.JsonPrimitive(false))
                    put(
                        "policy",
                        kotlinx.serialization.json.buildJsonObject {
                            put("enabled", kotlinx.serialization.json.JsonPrimitive(true))
                            put("allowInput", kotlinx.serialization.json.JsonPrimitive(true))
                        },
                    )
                    put(
                        "permissions",
                        kotlinx.serialization.json.buildJsonObject {
                            put("screenRecording", kotlinx.serialization.json.JsonPrimitive("granted"))
                            put("accessibility", kotlinx.serialization.json.JsonPrimitive("granted"))
                        },
                    )
                    put("displays", kotlinx.serialization.json.JsonArray(emptyList()))
                },
            )
            assertTrue(controller.uiState.value.isMicSupported)
            assertEquals("BlackHole 2ch", controller.uiState.value.micDeviceName)

            sent.clear()
            assertTrue(controller.setMicEnabled(true))
            assertTrue(backendRunning)
            assertTrue(controller.uiState.value.micEnabled)
            assertEquals(0.65f, controller.uiState.value.micLevel, 0.01f)
            assertTrue(
                synchronized(sent) {
                    sent.any {
                        it["type"]?.jsonPrimitive?.content == "host.desktop.configure" &&
                            it["micEnabled"]?.jsonPrimitive?.content == "true"
                    }
                },
            )

            // Emit 1 captured ORBA packet -> routes via E2EE `host.desktop.mic.frame` when UDP is inactive
            emitPacket?.invoke(orbaBytes)
            val micFrameMsg = synchronized(sent) {
                sent.firstOrNull { it["type"]?.jsonPrimitive?.content == "host.desktop.mic.frame" }
            }
            assertNotNull(micFrameMsg)
            assertEquals(java.util.Base64.getEncoder().encodeToString(orbaBytes), micFrameMsg!!["dataBase64"]?.jsonPrimitive?.content)

            // Hold-to-Talk dictation pauses hardware AudioRecord without losing micEnabled state
            controller.setVoiceCaptureDucking(true)
            assertTrue(backendPaused)
            controller.setVoiceCaptureDucking(false)
            assertFalse(backendPaused)

            // Switching to View-Only immediately stops mic backend and resets micEnabled=false
            controller.setControlEnabled(false)
            assertFalse(backendRunning)
            assertFalse(controller.uiState.value.micEnabled)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun polarRadialDialResolvesBoundedSectorsClampedCenterAndStrictOutsideCancel() {
        // Center hub dead-zone (< 36dp) cancels
        val dead = resolveStageRadialFanHit(dxDp = 0f, dyDp = -22f, isLandscape = false)
        assertTrue(dead.inDeadZone)
        assertFalse(dead.isOutside)
        assertNull(dead.action)

        fun polarHit(deg: Float, radius: Float, landscape: Boolean): StageRadialFanHit {
            val rad = Math.toRadians(deg.toDouble())
            return resolveStageRadialFanHit(
                dxDp = (kotlin.math.cos(rad) * radius).toFloat(),
                dyDp = (kotlin.math.sin(rad) * radius).toFloat(),
                isLandscape = landscape,
            )
        }

        // Portrait 5 inner sectors (-150°, -120°, -90°, -60°, -30° at radius 78dp)
        assertEquals(StageRadialFanAction.Undo, polarHit(-150f, 78f, false).action)
        assertEquals(StageRadialFanAction.CopySync, polarHit(-120f, 78f, false).action)
        assertEquals(StageRadialFanAction.Paste, polarHit(-90f, 78f, false).action)
        assertEquals(StageRadialFanAction.RightClick, polarHit(-60f, 78f, false).action)
        assertEquals(StageRadialFanAction.MiddleClick, polarHit(-30f, 78f, false).action)
        // Portrait outer 2nd-ring crown (126..174dp inside ±35°) -> PasteFromPhone
        assertEquals(StageRadialFanAction.PasteFromPhone, polarHit(-90f, 150f, false).action)

        // Strict outside cancel: moving past outer radius (no infinite ray-line selection!)
        val pastUndoOuter = polarHit(-150f, 138f, false)
        assertNull(pastUndoOuter.action)
        assertTrue(pastUndoOuter.isOutside)
        val pastCrownOuter = polarHit(-90f, 188f, false)
        assertNull(pastCrownOuter.action)
        assertTrue(pastCrownOuter.isOutside)
        assertNull(polarHit(90f, 80f, false).action)

        // Landscape 5 inner sectors (top-to-bottom leftward: 240°, 210°, 180°, 150°, 120°)
        assertEquals(StageRadialFanAction.Undo, polarHit(240f, 78f, true).action)
        assertEquals(StageRadialFanAction.CopySync, polarHit(210f, 78f, true).action)
        assertEquals(StageRadialFanAction.Paste, polarHit(180f, 78f, true).action)
        assertEquals(StageRadialFanAction.RightClick, polarHit(150f, 78f, true).action)
        assertEquals(StageRadialFanAction.MiddleClick, polarHit(120f, 78f, true).action)
        assertEquals(StageRadialFanAction.PasteFromPhone, polarHit(180f, 150f, true).action)
        assertNull(polarHit(240f, 138f, true).action)
        assertNull(polarHit(180f, 188f, true).action)
        assertNull(polarHit(0f, 80f, true).action)

        // Clamped visual dial center aligns 1:1 with workspace touch hit-testing
        val (cx, cy) = clampStageRadialFanCenter(
            anchorXDp = 290f,
            anchorYDp = 768f,
            viewportWidthDp = 360f,
            viewportHeightDp = 780f,
            isLandscape = false,
        )
        assertEquals(220f, cx, 0.01f)
        assertEquals(738f, cy, 0.01f)
        val clampedPasteHit = resolveStageRadialFanTouchHit(
            anchorXDp = 290f,
            anchorYDp = 768f,
            fingerXDp = cx,
            fingerYDp = cy - 78f,
            viewportWidthDp = 360f,
            viewportHeightDp = 780f,
            isLandscape = false,
        )
        assertEquals(StageRadialFanAction.Paste, clampedPasteHit.action)
    }

    @Test
    fun desktopNotificationsNegotiationToggleSyncAndPushDelivery() {
        // 1. Legacy host does not negotiate desktop notifications
        val legacyReady = buildJsonObject {
            put(
                "hostFeatures",
                kotlinx.serialization.json.buildJsonArray {
                    add(JsonPrimitive("device.features"))
                    add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
                },
            )
            put("deviceFeatures", kotlinx.serialization.json.JsonArray(emptyList()))
        }
        assertFalse(HOST_FEATURE_DESKTOP_NOTIFICATIONS in requestedAgentFeatures(legacyReady))
        assertFalse(readyAdmitsDesktopNotifications(legacyReady))

        // 2. Modern host advertising host.desktop.notifications.v1 negotiates & admits cleanly
        val modernUnnegotiated = buildJsonObject {
            put(
                "hostFeatures",
                kotlinx.serialization.json.buildJsonArray {
                    add(JsonPrimitive("device.features"))
                    add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
                    add(JsonPrimitive(HOST_FEATURE_DESKTOP_NOTIFICATIONS))
                },
            )
            put("deviceFeatures", kotlinx.serialization.json.JsonArray(emptyList()))
        }
        val requested = requestedAgentFeatures(modernUnnegotiated)
        assertTrue(HOST_FEATURE_REMOTE_DESKTOP in requested)
        assertTrue(HOST_FEATURE_DESKTOP_NOTIFICATIONS in requested)

        val modernAdmitted = buildJsonObject {
            put(
                "hostFeatures",
                kotlinx.serialization.json.buildJsonArray {
                    add(JsonPrimitive("device.features"))
                    add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
                    add(JsonPrimitive(HOST_FEATURE_DESKTOP_NOTIFICATIONS))
                },
            )
            put(
                "deviceFeatures",
                kotlinx.serialization.json.buildJsonArray {
                    add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
                    add(JsonPrimitive(HOST_FEATURE_DESKTOP_NOTIFICATIONS))
                },
            )
        }
        assertTrue(readyAdmitsDesktopNotifications(modernAdmitted))

        // 3. Controller toggle sync & inbound host.desktop.notification delivery
        val sent = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        val receivedNotifications = java.util.Collections.synchronizedList(ArrayList<HostDesktopNotificationEvent>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-notif-test",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
            onDesktopNotification = { ev -> receivedNotifications.add(ev) },
        )
        try {
            // Ignored before feature negotiation
            assertFalse(controller.setDesktopNotificationsEnabled(true))
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.notification")
                    put("notificationId", "mac-nc:unnegotiated")
                    put("title", "Should drop")
                    put("createdAt", 1_798_372_500_000L)
                },
            )
            assertTrue(receivedNotifications.isEmpty())

            controller.setNotificationsFeatureNegotiated(true)
            assertTrue(controller.uiState.value.desktopNotificationsEnabled)

            // Toggle OFF and back ON from mobile Settings -> optimistic update + outbound host.desktop.notifications.set
            assertTrue(controller.setDesktopNotificationsEnabled(false))
            assertFalse(controller.uiState.value.desktopNotificationsEnabled)
            assertTrue(controller.setDesktopNotificationsEnabled(true))
            assertTrue(controller.uiState.value.desktopNotificationsEnabled)
            val deadline = System.currentTimeMillis() + 1_500L
            while (System.currentTimeMillis() < deadline &&
                synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.notifications.set" } }
            ) {
                Thread.sleep(20L)
            }
            val setMsg = synchronized(sent) {
                sent.last { it["type"]?.jsonPrimitive?.content == "host.desktop.notifications.set" }
            }
            assertEquals("true", setMsg["enabled"]?.jsonPrimitive?.content)

            // Inbound desktop notification routes to notifier callback
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.notification")
                    put("protocolVersion", 19)
                    put("notificationId", "win-toast:108")
                    put("appName", "微信")
                    put("appId", "Tencent.WeChat")
                    put("title", "张三")
                    put("body", "今晚发版检查已完成")
                    put("createdAt", 1_798_372_600_000L)
                },
            )
            assertEquals(1, receivedNotifications.size)
            assertEquals("win-toast:108", receivedNotifications.first().notificationId)
            assertEquals("微信", receivedNotifications.first().appName)
            assertEquals("今晚发版检查已完成", receivedNotifications.first().body)

            // Desktop Host toggles OFF -> host.desktop.state syncs switch back to false
            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "protocolVersion": 19,
                      "platform": "win32",
                      "policy": { "enabled": true, "allowInput": true, "mcpMode": "full_control", "forwardNotifications": false },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [],
                      "supportedCodecs": ["h264"],
                      "activeSessionId": null,
                      "activeDisplayId": null,
                      "activeCodec": null
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertFalse(controller.uiState.value.desktopNotificationsEnabled)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun copySelectionReadsRemoteClipboardAndWriteAndPasteWaitsForAck() {
        val sent = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-clip-sync",
            sendControl = { payload ->
                sent.add(payload)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.onScreenStarted()
            controller.onConnectionReady()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", JsonPrimitive("host.desktop.state"))
                    put("platform", JsonPrimitive("darwin"))
                    put("activeSessionId", JsonPrimitive(sid!!))
                    put("controlEnabled", JsonPrimitive(true))
                    put(
                        "policy",
                        buildJsonObject {
                            put("enabled", JsonPrimitive(true))
                            put("allowInput", JsonPrimitive(true))
                        },
                    )
                    put(
                        "permissions",
                        buildJsonObject {
                            put("screenRecording", JsonPrimitive("granted"))
                            put("accessibility", JsonPrimitive("granted"))
                        },
                    )
                    put("displays", kotlinx.serialization.json.JsonArray(emptyList()))
                },
            )

            sent.clear()
            var syncedText: String? = null
            controller.copyRemoteSelectionAndRead(delayBeforeReadMs = 0L) { res ->
                syncedText = res.getOrNull()
            }
            val keyMsg = synchronized(sent) {
                sent.firstOrNull { it["type"]?.jsonPrimitive?.content == "host.desktop.input" }
            }
            val readMsg = synchronized(sent) {
                sent.firstOrNull {
                    it["type"]?.jsonPrimitive?.content == "host.desktop.clipboard" &&
                        it["action"]?.jsonPrimitive?.content == "read"
                }
            }
            assertNotNull(keyMsg)
            assertNotNull(readMsg)
            val readReqId = readMsg!!["requestId"]!!.jsonPrimitive.content
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", JsonPrimitive("host.desktop.clipboard.result"))
                    put("requestId", JsonPrimitive(readReqId))
                    put("sessionId", JsonPrimitive(sid))
                    put("ok", JsonPrimitive(true))
                    put("text", JsonPrimitive("synced-from-host"))
                },
            )
            assertEquals("synced-from-host", syncedText)

            // writeRemoteClipboardAndPaste must NOT dispatch Cmd+V until clipboard.result { ok = true } arrives
            sent.clear()
            var pasteDone = false
            controller.writeRemoteClipboardAndPaste("from-phone") { res ->
                pasteDone = res.isSuccess
            }
            assertEquals(1, sent.size)
            assertEquals("write", sent[0]["action"]?.jsonPrimitive?.content)
            val writeReqId = sent[0]["requestId"]!!.jsonPrimitive.content
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", JsonPrimitive("host.desktop.clipboard.result"))
                    put("requestId", JsonPrimitive(writeReqId))
                    put("sessionId", JsonPrimitive(sid))
                    put("ok", JsonPrimitive(true))
                },
            )
            assertTrue(pasteDone)
            assertTrue(
                synchronized(sent) {
                    sent.any { it["type"]?.jsonPrimitive?.content == "host.desktop.input" }
                },
            )

            // commitStageText with multi-char '\n' payload (IME clipboard paste) routes via clipboard write + Cmd+V
            sent.clear()
            controller.commitStageText("ls -la\n", backspacesBefore = 0)
            assertEquals(1, sent.size)
            assertEquals("host.desktop.clipboard", sent[0]["type"]?.jsonPrimitive?.content)
            assertEquals("write", sent[0]["action"]?.jsonPrimitive?.content)
            assertEquals("ls -la\n", sent[0]["text"]?.jsonPrimitive?.content)
            val stagePasteReqId = sent[0]["requestId"]!!.jsonPrimitive.content
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", JsonPrimitive("host.desktop.clipboard.result"))
                    put("requestId", JsonPrimitive(stagePasteReqId))
                    put("sessionId", JsonPrimitive(sid))
                    put("ok", JsonPrimitive(true))
                },
            )
            assertEquals("host.desktop.input", sent.last()["type"]?.jsonPrimitive?.content)
            val stagePasteEvents = sent.last()["events"] as kotlinx.serialization.json.JsonArray
            val stagePasteEv = stagePasteEvents[0] as JsonObject
            assertEquals("v", stagePasteEv["key"]?.jsonPrimitive?.content)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun backgroundRunningAppsFilterExcludesShellsSupportsPinyinAndQuitAppOptimisticallyRemovesTarget() {
        val finder = StageLauncherAppUi(
            appId = "com.apple.finder",
            appName = "访达",
            bundleId = "com.apple.finder",
            pid = 301,
            isRunning = true,
            windowCount = 0,
            dockIndex = 0,
            pinyinFull = "fangda",
            pinyinInitials = "fd",
        )
        val explorer = StageLauncherAppUi(
            appId = "C:\\Windows\\explorer.exe",
            appName = "File Explorer",
            bundleId = "C:\\Windows\\explorer.exe",
            pid = 302,
            isRunning = true,
            windowCount = 0,
            dockIndex = 1,
        )
        val qqTray = StageLauncherAppUi(
            appId = "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
            appName = "QQ",
            bundleId = "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
            pid = 4100,
            isRunning = true,
            windowCount = 0,
            dockIndex = 2,
            pinyinFull = "qq",
            pinyinInitials = "qq",
        )
        val clashTray = StageLauncherAppUi(
            appId = "D:\\ClashVerge\\clash-verge.exe",
            appName = "Clash Verge",
            bundleId = "D:\\ClashVerge\\clash-verge.exe",
            pid = 5200,
            isRunning = true,
            windowCount = 0,
            pinyinFull = "clash verge",
            pinyinInitials = "cv",
        )
        val safariWindowed = StageLauncherAppUi(
            appId = "com.apple.Safari",
            appName = "Safari",
            bundleId = "com.apple.Safari",
            pid = 6100,
            isRunning = true,
            windowCount = 1,
            dockIndex = 3,
        )
        val safariWin = StageLauncherWindowUi(
            windowId = "w-safari-1",
            pid = 6100,
            appName = "Safari",
            bundleId = "com.apple.Safari",
            title = "Orbis Stage",
            bounds = RemoteDesktopStageRect(0.0, 0.0, 900.0, 700.0),
            isFocused = true,
            isMinimized = false,
        )

        assertTrue(isStageProtectedShellApp("com.apple.finder", null, "访达"))
        assertTrue(isStageProtectedShellApp("C:\\Windows\\explorer.exe", null, "File Explorer"))
        assertTrue(isStageProtectedShellApp("com.orbis.host", null, "OrbisHost"))
        assertFalse(isStageProtectedShellApp(qqTray.bundleId, qqTray.appId, qqTray.appName))

        val allApps = listOf(finder, explorer, qqTray, clashTray, safariWindowed)
        assertEquals(listOf("QQ", "Clash Verge"), stageBackgroundRunningApps(allApps, listOf(safariWin)).map { it.appName })
        assertEquals(listOf("Clash Verge"), stageBackgroundRunningApps(allApps, listOf(safariWin), "cv").map { it.appName })

        // Unified All Apps ordering surfaces background-running tray apps first, then other running apps, then idle apps
        val idleApp = StageLauncherAppUi(
            appId = "com.apple.Notes",
            appName = "Notes",
            bundleId = "com.apple.Notes",
            isRunning = false,
            windowCount = 0,
        )
        val displayOrdered = stageAllAppsForDisplay(
            apps = listOf(idleApp, safariWindowed, qqTray, clashTray),
            windows = listOf(safariWin),
        )
        assertEquals(listOf("QQ", "Clash Verge", "Safari", "Notes"), displayOrdered.map { it.appName })
        // Searching preserves filter order cleanly
        assertEquals(
            listOf("Clash Verge"),
            stageAllAppsForDisplay(apps = listOf(idleApp, safariWindowed, qqTray, clashTray), windows = listOf(safariWin), query = "cv").map { it.appName },
        )
        // Compact QuickPeek height keeps safe margins without leaking below-the-fold sections
        assertEquals(286f, computeStageLauncherPeekHeightDp(hasWindows = true, showDock = true, isWideCard = false, navBottomDp = 0f), 0.01f)
        assertEquals(304f, computeStageLauncherPeekHeightDp(hasWindows = true, showDock = true, isWideCard = false, navBottomDp = 34f), 0.01f)
        assertEquals(256f, computeStageLauncherPeekHeightDp(hasWindows = false, showDock = true, isWideCard = false, navBottomDp = 0f), 0.01f)

        // Legacy macOS drop-shadow framing trim: trims symmetrical white/gray halo, leaves flush/white/asymmetric images untouched
        val trimShadowed = computeStageThumbnailTrimInsets(width = 120, height = 200) { x, y ->
            when {
                x < 10 || x >= 110 || y < 6 || y >= 186 -> 0xFFFFFF
                x < 14 || x >= 106 || y < 10 || y >= 180 -> 0xCCCCCC
                else -> 0x181A1F
            }
        }
        assertEquals(StageThumbnailTrimInsets(left = 15, top = 11, right = 15, bottom = 21), trimShadowed)
        assertTrue(computeStageThumbnailTrimInsets(120, 200) { _, _ -> 0x181A1F }.isEmpty)
        assertTrue(computeStageThumbnailTrimInsets(120, 200) { _, _ -> 0xFFFFFF }.isEmpty)
        assertTrue(computeStageThumbnailTrimInsets(120, 200) { x, _ -> if (x < 12) 0xFFFFFF else 0x181A1F }.isEmpty)

        val sent = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-quit-app-test",
            sendControl = { payload ->
                sent.add(payload)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.onScreenStarted()
            controller.onConnectionReady()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)

            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.stage.launcher.state",
                      "requestId": "req-bg-list",
                      "sessionId": "$sid",
                      "windows": [
                        {
                          "windowId": "w-safari-1",
                          "pid": 6100,
                          "appName": "Safari",
                          "bundleId": "com.apple.Safari",
                          "title": "Orbis Stage",
                          "bounds": { "x": 0, "y": 0, "width": 900, "height": 700 },
                          "isFocused": true,
                          "isMinimized": false
                        }
                      ],
                      "apps": [
                        {
                          "appId": "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
                          "appName": "QQ",
                          "bundleId": "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
                          "pid": 4100,
                          "isRunning": true,
                          "windowCount": 0,
                          "dockIndex": 2
                        },
                        {
                          "appId": "com.apple.Safari",
                          "appName": "Safari",
                          "bundleId": "com.apple.Safari",
                          "pid": 6100,
                          "isRunning": true,
                          "windowCount": 1,
                          "dockIndex": 3
                        }
                      ]
                    }
                    """.trimIndent(),
                ).jsonObject,
            )

            sent.clear()
            controller.performStageWindowAction(
                action = StageWindowActionKind.QuitApp,
                pid = 4100,
                bundleId = "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
                appId = "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
                appName = "QQ",
            )
            val quitMsg = synchronized(sent) {
                sent.lastOrNull { it["type"]?.jsonPrimitive?.content == "host.desktop.stage.window.action" }
            }
            assertNotNull(quitMsg)
            assertEquals("quit_app", quitMsg!!["action"]?.jsonPrimitive?.content)
            assertEquals(4100, quitMsg["pid"]?.jsonPrimitive?.content?.toInt())
            assertFalse(controller.uiState.value.stageLauncher.apps.first { it.appName == "QQ" }.isRunning)

            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", JsonPrimitive("host.desktop.stage.window.action.result"))
                    put("requestId", quitMsg["requestId"]!!)
                    put("sessionId", JsonPrimitive(sid!!))
                    put("ok", JsonPrimitive(true))
                    put("action", JsonPrimitive("quit_app"))
                    put("pid", JsonPrimitive(4100))
                },
            )
            assertTrue(controller.uiState.value.stageNotice.orEmpty().contains("QQ"))
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun launcherSingleSurfaceKinematicsTrackOneToOneAndResolveDetentsCleanly() {
        val peekPx = 960f
        val fullPx = 2200f
        val stepV = 1000f
        val fastV = 3800f
        val minPull = 48f

        // 1:1 linear tracking across [0, fullPx] with gentle bounded rubber-band above fullPx
        assertEquals(0f, clampStageSheetHeight(-20f, fullPx), 0.01f)
        assertEquals(0f, clampStageSheetHeight(0f, fullPx), 0.01f)
        assertEquals(420f, clampStageSheetHeight(420f, fullPx), 0.01f)
        assertEquals(peekPx, clampStageSheetHeight(peekPx, fullPx), 0.01f)
        assertEquals(fullPx, clampStageSheetHeight(fullPx, fullPx), 0.01f)
        val overH = clampStageSheetHeight(fullPx + 400f, fullPx)
        assertTrue(overH > fullPx && overH <= fullPx + 28.5f)

        // Monotonic backdrop scrim alpha
        assertEquals(0f, computeStageLauncherScrimAlpha(0f, peekPx, fullPx), 0.001f)
        assertEquals(0.28f, computeStageLauncherScrimAlpha(peekPx, peekPx, fullPx), 0.001f)
        assertEquals(0.42f, computeStageLauncherScrimAlpha(fullPx, peekPx, fullPx), 0.001f)

        // Detent resolution: slow drag, reversal, step flick, and fast fling
        assertEquals(
            StageLauncherPresentation.Hidden,
            resolveStageLauncherDetent(120f, 0f, peekPx, fullPx, StageLauncherPresentation.Hidden, stepV, fastV, minPull),
        )
        assertEquals(
            StageLauncherPresentation.QuickPeek,
            resolveStageLauncherDetent(420f, 0f, peekPx, fullPx, StageLauncherPresentation.Hidden, stepV, fastV, minPull),
        )
        assertEquals(
            StageLauncherPresentation.Full,
            resolveStageLauncherDetent(1700f, 0f, peekPx, fullPx, StageLauncherPresentation.Hidden, stepV, fastV, minPull),
        )
        assertEquals(
            StageLauncherPresentation.QuickPeek,
            resolveStageLauncherDetent(120f, stepV * 1.3f, peekPx, fullPx, StageLauncherPresentation.Hidden, stepV, fastV, minPull),
        )
        assertEquals(
            StageLauncherPresentation.Full,
            resolveStageLauncherDetent(120f, fastV * 1.1f, peekPx, fullPx, StageLauncherPresentation.Hidden, stepV, fastV, minPull),
        )
        assertEquals(
            StageLauncherPresentation.Full,
            resolveStageLauncherDetent(peekPx + 40f, stepV * 1.2f, peekPx, fullPx, StageLauncherPresentation.QuickPeek, stepV, fastV, minPull),
        )
        assertEquals(
            StageLauncherPresentation.QuickPeek,
            resolveStageLauncherDetent(fullPx - 120f, -stepV * 1.2f, peekPx, fullPx, StageLauncherPresentation.Full, stepV, fastV, minPull),
        )
        assertEquals(
            StageLauncherPresentation.Hidden,
            resolveStageLauncherDetent(fullPx - 120f, -fastV * 1.1f, peekPx, fullPx, StageLauncherPresentation.Full, stepV, fastV, minPull),
        )
    }

    @Test
    fun activeStageDocumentPathParsesUpdatesLiveAndClearsOnNonDocumentFocusOrClose() {
        assertNull(stageActiveDocumentDisplayName(null))
        assertNull(stageActiveDocumentDisplayName("   "))
        assertEquals("/", stageActiveDocumentDisplayName("/"))
        assertEquals("C:\\", stageActiveDocumentDisplayName("c:\\"))
        assertEquals("report.pdf", stageActiveDocumentDisplayName("/Users/demo/Desktop/report.pdf"))
        assertEquals("Downloads", stageActiveDocumentDisplayName("/Users/demo/Downloads/"))
        assertEquals("spec.docx", stageActiveDocumentDisplayName("D:\\Projects\\Orbis\\spec.docx"))

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-stage-doc-test",
            sendControl = { true },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.onScreenStarted()
            controller.onConnectionReady()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)

            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "platform": "darwin",
                      "activeSessionId": "$sid",
                      "policy": { "enabled": true, "allowInput": true },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [{ "id": "1", "name": "Built-in", "width": 1512, "height": 982, "scaleFactor": 2.0, "isPrimary": true }],
                      "supportedCodecs": ["h264"],
                      "stage": {
                        "mode": "stage",
                        "backend": "cg_virtual_display",
                        "activeWindowId": "w-preview-1",
                        "activePid": 701,
                        "activeAppName": "Preview",
                        "activeBundleId": "com.apple.Preview",
                        "activeDocumentPath": "/Users/demo/Documents/architecture.pdf"
                      }
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertEquals("/Users/demo/Documents/architecture.pdf", controller.uiState.value.activeStageDocumentPath)

            // Document-only layout_updated (e.g. Finder navigating to a subfolder without window resize)
            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.stage.event",
                      "sessionId": "$sid",
                      "eventKind": "layout_updated",
                      "windowId": "w-preview-1",
                      "activeDocumentPath": "/Users/demo/Documents/v23-notes.md"
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertEquals("/Users/demo/Documents/v23-notes.md", controller.uiState.value.activeStageDocumentPath)

            // focus_changed to a non-document window explicitly clears activeDocumentPath via JSON null
            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.stage.event",
                      "sessionId": "$sid",
                      "eventKind": "focus_changed",
                      "windowId": "w-safari-2",
                      "pid": 802,
                      "appName": "Safari",
                      "bundleId": "com.apple.Safari",
                      "activeDocumentPath": null
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertNull(controller.uiState.value.activeStageDocumentPath)

            // focus_changed to Finder folder sets directory path, then window_closed clears it
            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.stage.event",
                      "sessionId": "$sid",
                      "eventKind": "focus_changed",
                      "windowId": "w-finder-3",
                      "pid": 301,
                      "appName": "Finder",
                      "bundleId": "com.apple.finder",
                      "activeDocumentPath": "/Users/demo/Desktop"
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertEquals("/Users/demo/Desktop", controller.uiState.value.activeStageDocumentPath)

            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.stage.event",
                      "sessionId": "$sid",
                      "eventKind": "window_closed",
                      "windowId": "w-finder-3"
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertNull(controller.uiState.value.activeStageDocumentPath)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun multiDeviceFoldableAndTabletStageLayoutAdaptsAcrossPhonesFoldablesAndTablets() {
        // 1. Standard phone portrait (393x852) & short landscape (852x393)
        val phonePort = resolveStageAndroidAdaptiveLayout(393f, 852f)
        assertEquals(StageAndroidChromeMode.BottomBar, phonePort.chromeMode)
        assertEquals(StageAndroidFoldPosture.Flat, phonePort.foldPosture)
        assertFalse(phonePort.isLargeFormat)
        assertNull(phonePort.bottomBarMaxWidthDp)
        assertFalse(phonePort.showBottomBarPointerToggle)
        assertEquals(4, computeStageLauncherGridColumns(393f))

        val phoneLand = resolveStageAndroidAdaptiveLayout(852f, 393f)
        assertEquals(StageAndroidChromeMode.VerticalRail, phoneLand.chromeMode)
        assertTrue(phoneLand.railCompact)

        // 2. Foldable Half-Open Tabletop / Laptop Posture (hinge 105°, rotated 90°, 841x701)
        val foldTabletop = resolveStageAndroidAdaptiveLayout(
            containerWidthDp = 841f,
            containerHeightDp = 701f,
            hingeAngleDeg = 105f,
            displayRotation = android.view.Surface.ROTATION_90,
            isInMultiWindow = false,
            tabletopDeckCollapsed = false,
        )
        assertEquals(StageAndroidFoldPosture.TabletopHorizontal, foldTabletop.foldPosture)
        assertEquals(StageAndroidChromeMode.TabletopDeck, foldTabletop.chromeMode)

        val foldTabletopCollapsed = resolveStageAndroidAdaptiveLayout(
            containerWidthDp = 841f,
            containerHeightDp = 701f,
            hingeAngleDeg = 105f,
            displayRotation = android.view.Surface.ROTATION_90,
            isInMultiWindow = false,
            tabletopDeckCollapsed = true,
        )
        assertEquals(StageAndroidChromeMode.VerticalRail, foldTabletopCollapsed.chromeMode)

        // 3. Foldable Half-Open Book Posture (hinge 105°, rotation 0°, 701x841)
        val foldBook = resolveStageAndroidAdaptiveLayout(
            containerWidthDp = 701f,
            containerHeightDp = 841f,
            hingeAngleDeg = 105f,
            displayRotation = android.view.Surface.ROTATION_0,
            isInMultiWindow = false,
        )
        assertEquals(StageAndroidFoldPosture.BookVertical, foldBook.foldPosture)

        // 4. Tablet Portrait (800x1280) & Tablet Landscape (1280x800)
        val tabletPort = resolveStageAndroidAdaptiveLayout(800f, 1280f)
        assertTrue(tabletPort.isLargeFormat)
        assertEquals(StageAndroidChromeMode.BottomBar, tabletPort.chromeMode)
        assertEquals(560f, tabletPort.bottomBarMaxWidthDp!!, 0.01f)
        assertTrue(tabletPort.showBottomBarPointerToggle)
        assertEquals(6, computeStageLauncherGridColumns(720f))

        val tabletLand = resolveStageAndroidAdaptiveLayout(1280f, 800f)
        assertTrue(tabletLand.isLargeFormat)
        assertTrue(tabletLand.canToggleHalfScreenDeck)
        assertEquals(StageAndroidChromeMode.VerticalRail, tabletLand.chromeMode)
        assertFalse(tabletLand.railCompact)

        // Manual 1-tap Half-Screen Laptop C-Deck on flat Tablet Landscape (1280x800)
        val tabletLandHalfDeck = resolveStageAndroidAdaptiveLayout(
            containerWidthDp = 1280f,
            containerHeightDp = 800f,
            manualHalfScreenDeck = true,
        )
        assertEquals(StageAndroidChromeMode.TabletopDeck, tabletLandHalfDeck.chromeMode)

        // 5. 6-Row Porcelain ANSI C-Deck matrix balances all 5 main rows to 14.5 units & aligns Inverted-T ↑ over ↓
        for (isMac in listOf(true, false)) {
            val fnRow = stageAndroidCDeckFunctionRowSpecs(isMac)
            assertTrue(fnRow.any { it.primary == "Esc" })
            assertTrue(fnRow.any { it.primary == "F12" })
            val rows = stageAndroidCDeckAnsiRows(isMac)
            assertEquals(5, rows.size)
            for (row in rows) {
                val sum = row.sumOf { it.weight.toDouble() }.toFloat()
                assertEquals(14.5f, sum, 0.001f)
            }
            val r4 = rows[3]
            val upIdx = r4.indexOfFirst { it.id == "r4_up" }
            assertTrue(upIdx >= 0)
            val upStart = r4.take(upIdx).sumOf { it.weight.toDouble() }.toFloat()
            assertEquals(12.5f, upStart, 0.001f)

            val r5 = rows[4]
            val downIdx = r5.indexOfFirst { it.id == "r5_down" }
            assertTrue(downIdx >= 0)
            val downStart = r5.take(downIdx).sumOf { it.weight.toDouble() }.toFloat()
            assertEquals(12.5f, downStart, 0.001f)
        }
    }

    @Test
    fun adr0151OnDemandLauncherAndSingleRequestRehandshakeLeaseContinuity() {
        var fakeClockMs = 10_000L
        val sent = mutableListOf<JsonObject>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-adr0151-test",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { true },
            isTransportVerified = { true },
            clockMs = { fakeClockMs },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.onScreenStarted()
            controller.onConnectionReady()
            val sid1 = controller.uiState.value.sessionId!!
            val startDeadlineNs = System.nanoTime() + 1_500_000_000L
            while (sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } && System.nanoTime() < startDeadlineNs) {
                Thread.sleep(10L)
            }
            assertTrue(sent.any { it["type"]?.jsonPrimitive?.content == "host.desktop.start" })

            // 1. No eager launcher thumbnail dump before drawer is opened
            assertFalse(sent.any { it["type"]?.jsonPrimitive?.content == "host.desktop.stage.launcher.list" })

            // Opening drawer before Host commits `activeSessionId == sid1` automatically loads once committed
            sent.clear()
            controller.setStageLauncherOpen(true)
            assertEquals(0, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.stage.launcher.list" })

            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "platform": "win32",
                      "activeSessionId": "$sid1",
                      "activeDisplayId": "DISPLAY1",
                      "policy": { "enabled": true, "allowInput": true },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [
                        { "id": "DISPLAY1", "name": "LG UltraGear (DISPLAY1)", "width": 2560, "height": 1440, "scaleFactor": 1.25, "isPrimary": true }
                      ],
                      "supportedCodecs": ["h264"],
                      "stage": {
                        "mode": "stage",
                        "backend": "win_idd_virtual_display",
                        "activeWindowId": "hwnd-101",
                        "activePid": 4200,
                        "activeAppName": "Code"
                      }
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertEquals("DISPLAY1", controller.uiState.value.selectedDisplayId)
            assertEquals(1, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.stage.launcher.list" })

            // Closing drawer suppresses background launcher fetches on split-screen actions
            controller.setStageLauncherOpen(false)
            sent.clear()
            controller.consumeStageMessage(
                "host.desktop.stage.window.action.result",
                json.parseToJsonElement(
                    """{"type":"host.desktop.stage.window.action.result","requestId":"act-snap","sessionId":"$sid1","ok":true,"action":"snap_secondary"}""",
                ).jsonObject,
            )
            assertEquals(0, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.stage.launcher.list" })

            // 2. Real in-socket RelayClient `hs_reset` notifies `onE2eStateChanged(false -> true)` -> merges viewport into ONE resume configure
            class FakeRelaySocket(val listener: RelaySocketListener) : RelaySocketConnection {
                val wireSent = mutableListOf<String>()
                override fun start() { listener.onOpen(this) }
                override fun queueSize(): Long = 0L
                override fun send(text: String): Boolean { wireSent.add(text); return true }
                override fun close(code: Int, reason: String?): Boolean = true
                override fun cancel() {}
            }
            val hostId = "host-adr0151-test"
            val deviceId = "device-adr0151-test"
            val pskRoot = ByteArray(32) { (it + 7).toByte() }
            val sockets = mutableListOf<FakeRelaySocket>()
            val relayClient = RelayClient(socketFactory = { _, l -> FakeRelaySocket(l).also(sockets::add) })
            val e2eEvents = mutableListOf<Boolean>()
            relayClient.onE2eStateChanged = { ready ->
                e2eEvents.add(ready)
                if (!ready) controller.onTransportRehandshaking() else controller.onConnectionReady()
            }
            relayClient.connect(
                device = DeviceCredential("wss://relay.example", deviceId, "cred"),
                onMessage = { _, _ -> },
                onOpen = {},
                onClosed = {},
                e2eOptions = E2eConnectOptions(
                    hostId = hostId,
                    deviceId = deviceId,
                    deviceKeyPair = X25519KeyPair.generate(),
                    pskRoot = pskRoot,
                ),
            )
            val sock = sockets.single()
            fun hsFrames(): List<JsonObject> = sock.wireSent.mapNotNull { raw ->
                val frame = runCatching { E2eJson.decode<V2Frame>(raw, "v2") }.getOrNull() ?: return@mapNotNull null
                if (frame.envelope.hdr.k != "hs") return@mapNotNull null
                val bodyText = Crypto.fromBase64Url(frame.envelope.ct, "hs").toString(Charsets.UTF_8)
                E2eJson.json.parseToJsonElement(bodyText).jsonObject
            }
            fun pushHs(body: JsonObject) {
                val env = EnvelopeV2(
                    v = EnvelopeV2Contract.VERSION,
                    hdr = RoutingHeaderV2(k = "hs", room = hostId, from = hostId, to = deviceId, n = 0L),
                    ct = Crypto.toBase64Url(body.toString().toByteArray(Charsets.UTF_8)),
                )
                sock.listener.onMessage(sock, E2eJson.json.encodeToString(V2Frame.serializer(), V2Frame("v2.frame", PROTOCOL_VERSION, env)))
            }
            fun completeHandshake(hs1Index: Int, gen: Int): SessionKeys {
                val hs1 = hsFrames().filter { it["type"]?.jsonPrimitive?.content == "hs1" }[hs1Index]
                val ePubDRaw = Crypto.fromBase64UrlFixed(hs1["ePubD"]!!.jsonPrimitive.content, 32, "ePubD")
                val hostEph = X25519KeyPair.generate()
                val shared = Crypto.deriveSharedSecret(hostEph.privateRaw, ePubDRaw)
                val keys = HandshakeE2e.deriveSessionKeys(shared, pskRoot, hostEph.publicRaw, ePubDRaw)
                val macH = Crypto.toBase64Url(HandshakeE2e.handshakeMacFromHost(keys, hostEph.publicRaw, ePubDRaw))
                pushHs(kotlinx.serialization.json.buildJsonObject {
                    put("type", kotlinx.serialization.json.JsonPrimitive("hs2"))
                    put("ePubH", kotlinx.serialization.json.JsonPrimitive(Crypto.toBase64Url(hostEph.publicRaw)))
                    put("macH", kotlinx.serialization.json.JsonPrimitive(macH))
                })
                val hostChannel = E2eChannel(keys, E2eChannel.ROLE_HOST)
                val readyBytes = kotlinx.serialization.json.buildJsonObject {
                    put("type", kotlinx.serialization.json.JsonPrimitive("device.ready"))
                    put("protocolVersion", kotlinx.serialization.json.JsonPrimitive(PROTOCOL_VERSION))
                    put("deviceId", kotlinx.serialization.json.JsonPrimitive(deviceId))
                    put("gen", kotlinx.serialization.json.JsonPrimitive(gen))
                }.toString().toByteArray(Charsets.UTF_8)
                val readyEnv = hostChannel.seal("data", hostId, hostId, deviceId, readyBytes, "ctl")
                sock.listener.onMessage(sock, E2eJson.json.encodeToString(V2Frame.serializer(), V2Frame("v2.frame", PROTOCOL_VERSION, readyEnv)))
                return keys
            }

            val keys1 = completeHandshake(0, 1)
            e2eEvents.clear()
            sent.clear()
            fakeClockMs += 1_500L
            // Inject real in-socket active `hs_reset` -> MUST emit `onE2eStateChanged(false)`!
            val activeMac1 = Crypto.toBase64Url(Crypto.hmacSha256(keys1.kHostToDevice, "hs-reset-active-v1|", hostId, "|", deviceId))
            pushHs(kotlinx.serialization.json.buildJsonObject {
                put("type", kotlinx.serialization.json.JsonPrimitive("hs_reset"))
                put("mode", kotlinx.serialization.json.JsonPrimitive("active"))
                put("macH", kotlinx.serialization.json.JsonPrimitive(activeMac1))
            })
            assertEquals(listOf(false), e2eEvents)
            assertEquals(sid1, controller.uiState.value.sessionId)

            // Update viewport during re-handshake -> must fold into the SINGLE resume configure upon handshake completion
            controller.updateStageViewport(412f, 892f, 2.75f)
            sent.clear()
            fakeClockMs += 400L
            completeHandshake(1, 2)
            assertEquals(listOf(false, true), e2eEvents)
            assertEquals(sid1, controller.uiState.value.sessionId)
            assertEquals(0, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.start" })
            val resumeCfgs = sent.filter { it["type"]?.jsonPrimitive?.content == "host.desktop.configure" }
            assertEquals(1, resumeCfgs.size)
            assertEquals(412.0, resumeCfgs.first()["viewportPoints"]!!.jsonObject["width"]!!.jsonPrimitive.content.toDouble(), 0.01)
            val resumeReqId = resumeCfgs.first()["requestId"]!!.jsonPrimitive.content

            // If Host lease expired / restarted (`unknown_desktop_session`), client cold-starts once (`sid2`)
            sent.clear()
            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "requestId": "$resumeReqId",
                      "platform": "win32",
                      "activeSessionId": null,
                      "error": "unknown_desktop_session",
                      "policy": { "enabled": true, "allowInput": true },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [
                        { "id": "DISPLAY1", "name": "LG UltraGear (DISPLAY1)", "width": 2560, "height": 1440, "scaleFactor": 1.25, "isPrimary": true }
                      ],
                      "supportedCodecs": ["h264"]
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            val sid2 = controller.uiState.value.sessionId
            assertNotNull(sid2)
            assertFalse(sid1 == sid2)

            // Late `unknown_desktop_session` reply from ANY old non-resume configure never disrupts `sid2`
            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "requestId": "ordinary-stale-vp-req-from-sid1",
                      "platform": "win32",
                      "activeSessionId": null,
                      "error": "unknown_desktop_session",
                      "policy": { "enabled": true, "allowInput": true },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [
                        { "id": "DISPLAY1", "name": "LG UltraGear (DISPLAY1)", "width": 2560, "height": 1440, "scaleFactor": 1.25, "isPrimary": true }
                      ],
                      "supportedCodecs": ["h264"]
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertEquals(sid2, controller.uiState.value.sessionId)
            assertEquals(null, controller.uiState.value.error)
            relayClient.disconnect()
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun perHostPersistentStageIconDiskCacheIsolatesHostsSurvivesColdRestartAndPurgesOnUnpair() {
        val tempRoot = java.nio.file.Files.createTempDirectory("orbis-android-stage-icons-").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val fakePngA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        val fakePngB = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

        val chromeExe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
        val vscodeExe = "C:\\Users\\demo\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"
        val chromeExeJsonEscaped = "C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe"

        fun bootController(
            hostId: String,
            sentOut: MutableList<JsonObject>,
            activeBundleIdJson: String = chromeExeJsonEscaped,
        ): RemoteDesktopController {
            val ctrl = RemoteDesktopController(
                scope = scope,
                hostId = hostId,
                sendControl = { payload ->
                    sentOut.add(payload)
                    true
                },
                isReady = { true },
                isTransportVerified = { true },
                ioDispatcher = Dispatchers.Unconfined,
                callbackDispatcher = Dispatchers.Unconfined,
                clockMs = { 10_000L },
                iconCacheRootDir = tempRoot,
            )
            StageHostIconDiskStore.flushDiskIoForTesting()
            ctrl.setStageFeatureNegotiated(true)
            ctrl.onScreenStarted()
            ctrl.onConnectionReady()
            val sid = ctrl.uiState.value.sessionId
            assertNotNull(sid)
            val startDeadline = System.nanoTime() + 1_500_000_000L
            while (sentOut.none { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.start" } && System.nanoTime() < startDeadline) {
                Thread.sleep(10L)
            }
            ctrl.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "platform": "win32",
                      "activeSessionId": "$sid",
                      "policy": { "enabled": true, "allowInput": true },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [
                        { "id": "DISPLAY1", "name": "Primary", "width": 1920, "height": 1080, "scaleFactor": 1.0, "isPrimary": true }
                      ],
                      "supportedCodecs": ["h264"],
                      "stage": {
                        "mode": "stage",
                        "backend": "win_idd_virtual_display",
                        "activeWindowId": "hwnd-1",
                        "activeAppName": "Google Chrome",
                        "activeBundleId": "$activeBundleIdJson"
                      }
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            return ctrl
        }

        try {
            // 1. Cold start on `host-win-A`: sends no knownIconAppIds, receives PNG icons, persists to disk
            val sent1 = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
            val ctrl1 = bootController("host-win-A", sent1)
            val sid1 = ctrl1.uiState.value.sessionId!!
            sent1.clear()
            ctrl1.setStageLauncherOpen(true)
            val deadline1 = System.nanoTime() + 1_500_000_000L
            while (sent1.none { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.stage.launcher.list" } && System.nanoTime() < deadline1) {
                Thread.sleep(10L)
            }
            val req1 = sent1.firstOrNull { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.stage.launcher.list" }
            assertNotNull(req1)
            assertNull(req1!!["knownIconAppIds"])

            ctrl1.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.stage.launcher.state")
                    put("requestId", req1["requestId"]?.jsonPrimitive?.contentOrNull ?: "r1")
                    put("sessionId", sid1)
                    put("windows", buildJsonArray {})
                    put("apps", buildJsonArray {
                        add(buildJsonObject {
                            put("appId", chromeExe)
                            put("appName", "Google Chrome")
                            put("bundleId", chromeExe)
                            put("isRunning", true)
                            put("windowCount", 1)
                            put("iconPngBase64", fakePngA)
                        })
                        add(buildJsonObject {
                            put("appId", vscodeExe)
                            put("appName", "Visual Studio Code")
                            put("bundleId", vscodeExe)
                            put("isRunning", false)
                            put("windowCount", 0)
                            put("iconPngBase64", fakePngB)
                        })
                    })
                },
            )
            StageHostIconDiskStore.flushDiskIoForTesting()
            ctrl1.close()

            // 2. Brand-new `RemoteDesktopController` after app restart for `host-win-A`:
            // - `activeStageIconBase64` hydrates bottom-bar icon directly from per-host store
            // - First `launcher.list` sends persisted `knownIconAppIds` and hydrates Win32 slash/case variants
            // - Same-name distinct app never inherits `fakePngA`, and switching to uncached/new app never leaks old window icon
            val sent2 = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
            val ctrl2 = bootController("host-win-A", sent2)
            assertEquals(fakePngA, ctrl2.uiState.value.activeStageIconBase64)
            val sid2 = ctrl2.uiState.value.sessionId!!
            sent2.clear()
            ctrl2.setStageLauncherOpen(true)
            val deadline2 = System.nanoTime() + 1_500_000_000L
            while (sent2.none { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.stage.launcher.list" } && System.nanoTime() < deadline2) {
                Thread.sleep(10L)
            }
            val req2 = sent2.firstOrNull { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.stage.launcher.list" }
            assertNotNull(req2)
            val knownArr2 = (req2!!["knownIconAppIds"] as? kotlinx.serialization.json.JsonArray)
                ?.mapNotNull { it.jsonPrimitive.contentOrNull }
                .orEmpty()
            assertTrue(chromeExe in knownArr2)
            assertTrue(vscodeExe in knownArr2)

            ctrl2.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.stage.launcher.state")
                    put("requestId", req2["requestId"]?.jsonPrimitive?.contentOrNull ?: "r2")
                    put("sessionId", sid2)
                    put("windows", buildJsonArray {
                        add(buildJsonObject {
                            put("windowId", "hwnd-1")
                            put("pid", 4200)
                            put("appName", "Google Chrome")
                            put("bundleId", "c:/program files/google/chrome/application/chrome.exe")
                            put("title", "Orbis")
                            put("bounds", buildJsonObject {
                                put("x", 0)
                                put("y", 0)
                                put("width", 1200)
                                put("height", 800)
                            })
                            put("isFocused", true)
                            put("isMinimized", false)
                        })
                    })
                    put("apps", buildJsonArray {
                        add(buildJsonObject {
                            put("appId", chromeExe)
                            put("appName", "Google Chrome")
                            put("bundleId", chromeExe)
                            put("isRunning", true)
                            put("windowCount", 1)
                        })
                        add(buildJsonObject {
                            put("appId", "D:\\CustomWrapper\\chrome-wrapper.exe")
                            put("appName", "Google Chrome")
                            put("bundleId", "D:\\CustomWrapper\\chrome-wrapper.exe")
                            put("isRunning", false)
                            put("windowCount", 0)
                        })
                    })
                },
            )
            assertEquals(fakePngA, ctrl2.uiState.value.stageLauncher.apps.first { it.appId == chromeExe }.iconPngBase64)
            assertNull(ctrl2.uiState.value.stageLauncher.apps.first { it.appId == "D:\\CustomWrapper\\chrome-wrapper.exe" }.iconPngBase64)
            assertEquals(fakePngA, ctrl2.uiState.value.stageLauncher.windows.single().iconPngBase64)

            val preAct = sent2.size
            ctrl2.performStageWindowAction(
                action = StageWindowActionKind.OpenApp,
                appId = "D:\\Uncached\\NewTool.exe",
                bundleId = "D:\\Uncached\\NewTool.exe",
                appName = "NewTool",
            )
            assertNull(ctrl2.uiState.value.activeStageIconBase64)
            val waitAct = System.nanoTime() + 1_500_000_000L
            while (sent2.size <= preAct && System.nanoTime() < waitAct) {
                Thread.sleep(5L)
            }
            val actReqId = sent2.last()["requestId"]?.jsonPrimitive?.contentOrNull ?: "act-1"
            ctrl2.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.stage.window.action.result")
                    put("requestId", actReqId)
                    put("sessionId", sid2)
                    put("action", "open_app")
                    put("ok", false)
                    put("error", "stage_action_cancelled")
                },
            )
            ctrl2.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.stage.event")
                    put("sessionId", sid2)
                    put("eventKind", "focus_changed")
                    put("windowId", "hwnd-vscode-9")
                    put("pid", 9100)
                    put("appName", "Visual Studio Code")
                    put("bundleId", vscodeExe)
                },
            )
            assertEquals(fakePngB, ctrl2.uiState.value.activeStageIconBase64)
            ctrl2.close()

            // 3. Separate `host-mac-B` with identical `activeBundleId` strictly isolates both `knownIconAppIds` and `activeStageIconBase64`
            val sentB = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
            val ctrlB = bootController("host-mac-B", sentB, activeBundleIdJson = chromeExeJsonEscaped)
            assertNull(ctrlB.uiState.value.activeStageIconBase64)
            val sidB = ctrlB.uiState.value.sessionId!!
            sentB.clear()
            ctrlB.setStageLauncherOpen(true)
            val deadlineB = System.nanoTime() + 1_500_000_000L
            while (sentB.none { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.stage.launcher.list" } && System.nanoTime() < deadlineB) {
                Thread.sleep(10L)
            }
            val reqB = sentB.firstOrNull { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.stage.launcher.list" }
            assertNotNull(reqB)
            assertNull(reqB!!["knownIconAppIds"])
            ctrlB.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.stage.launcher.state")
                    put("requestId", reqB["requestId"]?.jsonPrimitive?.contentOrNull ?: "rb")
                    put("sessionId", sidB)
                    put("windows", buildJsonArray {})
                    put("apps", buildJsonArray {
                        add(buildJsonObject {
                            put("appId", "com.apple.Terminal")
                            put("appName", "Terminal")
                            put("bundleId", "com.apple.Terminal")
                            put("isRunning", true)
                            put("windowCount", 1)
                            put("iconPngBase64", fakePngB)
                        })
                    })
                },
            )
            StageHostIconDiskStore.flushDiskIoForTesting()
            ctrlB.close()

            // 4. 512 LRU cap & concurrent write vs `purgeHost` generation fence
            val lruStore = StageHostIconDiskStore(rootDir = tempRoot, hostId = "host-lru")
            StageHostIconDiskStore.flushDiskIoForTesting()
            val bulkApps = (0 until 520).map { idx ->
                StageLauncherAppUi(
                    appId = "app.$idx",
                    appName = "App $idx",
                    bundleId = "app.$idx",
                    pid = null,
                    isRunning = false,
                    windowCount = 0,
                    dockIndex = null,
                    pinyinFull = null,
                    pinyinInitials = null,
                    iconPngBase64 = fakePngA,
                )
            }
            lruStore.ingestAndHydrate(bulkApps, emptyList())
            StageHostIconDiskStore.flushDiskIoForTesting()
            val reloadedLru = StageHostIconDiskStore(rootDir = tempRoot, hostId = "host-lru")
            StageHostIconDiskStore.flushDiskIoForTesting()
            val boundedIds = reloadedLru.knownAppIds()
            assertEquals(512, boundedIds.size)
            assertFalse("app.0" in boundedIds)
            assertTrue("app.519" in boundedIds)

            val raceStore = StageHostIconDiskStore(rootDir = tempRoot, hostId = "host-win-A")
            raceStore.ingestAndHydrate(bulkApps, emptyList())
            StageHostIconDiskStore.purgeHost(tempRoot, "host-win-A")
            StageHostIconDiskStore.flushDiskIoForTesting()
            val verifyPurgedA = StageHostIconDiskStore(rootDir = tempRoot, hostId = "host-win-A")
            StageHostIconDiskStore.flushDiskIoForTesting()
            assertTrue(verifyPurgedA.knownAppIds().isEmpty())

            val verifyKeptB = StageHostIconDiskStore(rootDir = tempRoot, hostId = "host-mac-B")
            StageHostIconDiskStore.flushDiskIoForTesting()
            assertEquals(listOf("com.apple.Terminal"), verifyKeptB.knownAppIds())
        } finally {
            scope.cancel()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun activeSessionStageConfigureErrorSurfacesNoticeWithoutTriggeringFatalEmptyBlocker() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val sent = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-stage-err",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
            clockMs = { 10_000L },
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.setStageMode(RemoteDesktopStageMode.Desktop)
            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)

            val deadline = System.currentTimeMillis() + 1_500L
            while (System.currentTimeMillis() < deadline &&
                synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } }
            ) {
                Thread.sleep(20L)
            }
            val startMsg = synchronized(sent) { sent.last { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } }
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("requestId", startMsg["requestId"]!!.jsonPrimitive.content)
                    put("platform", "win32")
                    put("activeSessionId", sid)
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put("stage", buildJsonObject { put("mode", "desktop"); put("backend", "desktop") })
                },
            )

            controller.setStageMode(RemoteDesktopStageMode.Stage)
            val stageCfg = synchronized(sent) { sent.last { it["type"]?.jsonPrimitive?.content == "host.desktop.configure" } }
            val driverErr = "虚拟显示器驱动启用受阻，请以管理员身份运行 Orbis Host"
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("requestId", stageCfg["requestId"]!!.jsonPrimitive.content)
                    put("platform", "win32")
                    put("activeSessionId", sid)
                    put("error", driverErr)
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put("stage", buildJsonObject { put("mode", "desktop"); put("backend", "desktop") })
                },
            )

            val ui = controller.uiState.value
            assertEquals(sid, ui.sessionId)
            assertEquals(RemoteDesktopStageMode.Desktop, ui.stageMode)
            assertEquals(L10n.tr(driverErr), ui.stageNotice)
            // Active session (`sessionId != null`) MUST NOT mount fatal RemoteDesktopEmptyCard blocker even before first video frame!
            assertNull(resolveRemoteDesktopBlocker(connected = true, supported = true, negotiating = false, ui = ui))
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun adr0156IndependentThreeSwitchMouseHoldAndChording() {
        var fakeClockMs = 10_000L
        val sent = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-adr0156-test",
            sendControl = { payload ->
                sent.add(payload)
                true
            },
            isReady = { true },
            isTransportVerified = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
            clockMs = { fakeClockMs },
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.onScreenStarted()
            controller.onConnectionReady()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)
            val startDeadline = System.nanoTime() + 1_500_000_000L
            while (sent.none { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.start" } && System.nanoTime() < startDeadline) {
                Thread.sleep(10L)
            }
            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "platform": "darwin",
                      "activeSessionId": "$sid",
                      "policy": { "enabled": true, "allowInput": true },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [{ "id": "1", "name": "Stage", "width": 1440, "height": 900, "scaleFactor": 2.0, "isPrimary": true }],
                      "supportedCodecs": ["h264"],
                      "stage": {
                        "mode": "stage",
                        "backend": "cg_virtual_display",
                        "activeWindowId": "w-blender-1",
                        "activeAppName": "Blender"
                      }
                    }
                    """.trimIndent(),
                ).jsonObject,
            )

            fun mouseEvents(): List<JsonObject> = synchronized(sent) {
                sent.filter { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.input" }
                    .flatMap { msg ->
                        (msg["events"] as? kotlinx.serialization.json.JsonArray)
                            ?.mapNotNull { it as? JsonObject }
                            .orEmpty()
                    }
                    .filter { it["kind"]?.jsonPrimitive?.contentOrNull == "mouse" }
            }

            // 1. One-shot armed Middle hold/drag auto-closes capsule once stroke completes
            sent.clear()
            controller.openStageMouseCapsule(arming = RemoteDesktopMouseButton.Middle, latching = false)
            assertTrue(controller.uiState.value.mouseSwitchState.capsuleVisible)
            assertEquals(RemoteDesktopMouseButton.Middle, controller.uiState.value.mouseSwitchState.armedOneShot)
            assertFalse(controller.uiState.value.mouseSwitchState.hasHeldNonLeftButton)
            assertTrue(mouseEvents().isEmpty())

            assertEquals(RemoteDesktopMouseButton.Middle, controller.consumeArmedOneShotButton())
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Middle, pressed = true, normX = 400f, normY = 500f, displayId = "1")
            fakeClockMs += 30L
            controller.queueMouseMove(displayId = "1", normX = 460f, normY = 520f)
            controller.flushPendingMouseMove()
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Middle, pressed = false, normX = 460f, normY = 520f, displayId = "1")
            controller.completeOneShotMouseGestureIfIdle()
            assertFalse(controller.uiState.value.mouseSwitchState.capsuleVisible)
            assertEquals(
                listOf("down:middle", "move:move", "up:middle"),
                mouseEvents().map { ev ->
                    val act = ev["action"]?.jsonPrimitive?.contentOrNull ?: ""
                    val btn = ev["button"]?.jsonPrimitive?.contentOrNull ?: "move"
                    "$act:$btn"
                },
            )

            // 2. Blender / CAD chording: Latch Middle DOWN stationary -> drag Left while Middle stays DOWN + Shift persists across move
            sent.clear()
            controller.toggleStickyModifier(RemoteDesktopModifier.Shift)
            controller.openStageMouseCapsule(arming = RemoteDesktopMouseButton.Middle, latching = true, displayId = "1")
            assertTrue(controller.uiState.value.mouseSwitchState.isLatched(RemoteDesktopMouseButton.Middle))
            assertTrue(controller.uiState.value.mouseSwitchState.hasHeldNonLeftButton)

            // Momentary overlap on an already-latched button emits zero duplicate down or premature up
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Middle, pressed = true, displayId = "1")
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Middle, pressed = false, displayId = "1")
            assertEquals(1, mouseEvents().size)
            assertEquals("down", mouseEvents().first()["action"]?.jsonPrimitive?.contentOrNull)
            assertEquals("middle", mouseEvents().first()["button"]?.jsonPrimitive?.contentOrNull)

            fakeClockMs += 30L
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Left, pressed = true, displayId = "1")
            assertEquals(
                setOf(RemoteDesktopMouseButton.Middle, RemoteDesktopMouseButton.Left),
                controller.uiState.value.mouseSwitchState.heldButtons,
            )
            fakeClockMs += 30L
            controller.queueMouseMove(displayId = "1", normX = 515f, normY = 490f, deltaX = 18.0, deltaY = -12.0)
            controller.flushPendingMouseMove()
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Left, pressed = false, displayId = "1")
            assertEquals(setOf(RemoteDesktopMouseButton.Middle), controller.uiState.value.mouseSwitchState.heldButtons)

            val chordEvs = mouseEvents()
            assertTrue(chordEvs.any { it["action"]?.jsonPrimitive?.contentOrNull == "down" && it["button"]?.jsonPrimitive?.contentOrNull == "left" })
            val moveEv = chordEvs.firstOrNull { it["action"]?.jsonPrimitive?.contentOrNull == "move" }
            assertNotNull(moveEv)
            val moveMods = (moveEv!!["modifiers"] as? kotlinx.serialization.json.JsonArray)
                ?.mapNotNull { it.jsonPrimitive.contentOrNull }
            assertEquals(listOf("shift"), moveMods)
            assertTrue(chordEvs.any { it["action"]?.jsonPrimitive?.contentOrNull == "up" && it["button"]?.jsonPrimitive?.contentOrNull == "left" })
            assertFalse(chordEvs.any { it["action"]?.jsonPrimitive?.contentOrNull == "up" && it["button"]?.jsonPrimitive?.contentOrNull == "middle" })
            assertTrue(RemoteDesktopModifier.Shift in controller.uiState.value.stickyModifiers)

            controller.closeStageMouseCapsule(displayId = "1")
            assertTrue(controller.uiState.value.mouseSwitchState.heldButtons.isEmpty())
            assertTrue(controller.uiState.value.stickyModifiers.isEmpty())
            assertEquals("up", mouseEvents().last()["action"]?.jsonPrimitive?.contentOrNull)
            assertEquals("middle", mouseEvents().last()["button"]?.jsonPrimitive?.contentOrNull)

            // 3. Reverse Blender chord: Left drag in progress -> mid-drag momentary Middle press & release -> Left release
            sent.clear()
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Left, pressed = true, normX = 300f, normY = 300f, displayId = "1")
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Middle, pressed = true, displayId = "1")
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Middle, pressed = false, displayId = "1")
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Left, pressed = false, normX = 350f, normY = 300f, displayId = "1")
            assertEquals(
                listOf("down:left", "down:middle", "up:middle", "up:left"),
                mouseEvents().map { "${it["action"]?.jsonPrimitive?.contentOrNull}:${it["button"]?.jsonPrimitive?.contentOrNull}" },
            )

            // 4. Per-source momentary ownership, multi-surface canvasTouch tracking, mid-hold modifier live clear, discrete click unlatch, and Left latch close
            sent.clear()
            controller.noteCanvasTouch(active = true, surface = StagePointerTouchSurface.Canvas, beganNewTouch = true)
            val gen1 = controller.uiState.value.mouseSwitchState.canvasTouchGeneration
            assertTrue(controller.uiState.value.mouseSwitchState.canvasTouchActive)
            controller.noteCanvasTouch(active = true, surface = StagePointerTouchSurface.DeckTrackpad, beganNewTouch = true)
            assertTrue(controller.uiState.value.mouseSwitchState.canvasTouchGeneration > gen1)
            controller.noteCanvasTouch(active = false, surface = StagePointerTouchSurface.Canvas)
            assertTrue(controller.uiState.value.mouseSwitchState.canvasTouchActive)
            controller.noteCanvasTouch(active = false, surface = StagePointerTouchSurface.DeckTrackpad)
            assertFalse(controller.uiState.value.mouseSwitchState.canvasTouchActive)

            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Right, pressed = true, source = StageMousePressSource.Capsule, displayId = "1")
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Right, pressed = true, source = StageMousePressSource.DeckBar, displayId = "1")
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Right, pressed = false, source = StageMousePressSource.Capsule, displayId = "1")
            assertEquals(setOf(RemoteDesktopMouseButton.Right), controller.uiState.value.mouseSwitchState.heldButtons)
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Right, pressed = false, source = StageMousePressSource.DeckBar, displayId = "1")
            assertTrue(controller.uiState.value.mouseSwitchState.heldButtons.isEmpty())

            // Mid-hold modifier toggle OFF emits explicit empty `modifiers: []` so Helpers unlatch live
            sent.clear()
            controller.toggleLockModifier(RemoteDesktopModifier.Shift)
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Middle, locked = true, displayId = "1")
            controller.toggleLockModifier(RemoteDesktopModifier.Shift)
            val clearModEv = mouseEvents().last()
            assertEquals("move", clearModEv["action"]?.jsonPrimitive?.contentOrNull)
            val clearModArr = clearModEv["modifiers"] as? kotlinx.serialization.json.JsonArray
            assertNotNull(clearModArr)
            assertTrue(clearModArr!!.isEmpty())

            // Discrete click on already-latched Middle unlatches cleanly via `up` instead of desyncing Host `heldMouseButtons`
            sent.clear()
            controller.sendInputEvents(
                listOf(
                    RemoteDesktopInputEvent.Mouse(
                        action = "click",
                        button = "middle",
                        displayId = "1",
                        normX = 500.0,
                        normY = 500.0,
                    ),
                ),
            )
            assertFalse(controller.uiState.value.mouseSwitchState.isLatched(RemoteDesktopMouseButton.Middle))
            assertEquals(
                listOf("up:middle"),
                mouseEvents().map { "${it["action"]?.jsonPrimitive?.contentOrNull}:${it["button"]?.jsonPrimitive?.contentOrNull}" },
            )

            // Closing capsule releases latched Left (`dragLocked`) too
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Left, locked = true, openCapsule = true, displayId = "1")
            assertTrue(controller.uiState.value.dragLocked)
            controller.closeStageMouseCapsule(displayId = "1")
            assertFalse(controller.uiState.value.dragLocked)
            assertTrue(controller.uiState.value.mouseSwitchState.heldButtons.isEmpty())

            // 5. Zero-delay (0ms) Left click chording while Shift + Middle is held:
            //    Hold Shift + Middle -> tap Capsule [左键] -> immediately emits click:left(shift) with zero timer lag,
            //    preserving Shift until Middle is released (`up:middle(shift)`).
            sent.clear()
            controller.toggleStickyModifier(RemoteDesktopModifier.Shift)
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Middle, pressed = true, source = StageMousePressSource.Capsule, displayId = "1")
            controller.tapStageMouseCapsuleButton(RemoteDesktopMouseButton.Left, displayId = "1")
            assertTrue(RemoteDesktopModifier.Shift in controller.uiState.value.stickyModifiers)
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Middle, pressed = false, source = StageMousePressSource.Capsule, displayId = "1")
            assertTrue(controller.uiState.value.stickyModifiers.isEmpty())
            val causalChord = mouseEvents()
            assertEquals(
                listOf("down:middle", "click:left", "up:middle"),
                causalChord.map { "${it["action"]?.jsonPrimitive?.contentOrNull}:${it["button"]?.jsonPrimitive?.contentOrNull}" },
            )
            for (ev in causalChord) {
                val mods = (ev["modifiers"] as? kotlinx.serialization.json.JsonArray)
                    ?.mapNotNull { it.jsonPrimitive.contentOrNull }
                assertEquals(listOf("shift"), mods)
            }

            // 6. Immediate (0ms) Left click & unlatching an already-latched Left button:
            sent.clear()
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Left, locked = true, openCapsule = true, displayId = "1")
            assertTrue(controller.uiState.value.dragLocked)
            controller.tapStageMouseCapsuleButton(RemoteDesktopMouseButton.Left, displayId = "1")
            assertFalse(controller.uiState.value.dragLocked)
            assertEquals(
                listOf("down:left", "up:left"),
                mouseEvents().map { "${it["action"]?.jsonPrimitive?.contentOrNull}:${it["button"]?.jsonPrimitive?.contentOrNull}" },
            )

            // 7. Reliable 5s hold-lease renewal survives local stationary touches & unreliable moves well within 15s (P1-04):
            sent.clear()
            fakeClockMs = 200_000L
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Right, locked = true, normX = 500f, normY = 500f, displayId = "1")
            assertFalse(controller.sendHeldMouseLeaseKeepaliveIfDue(nowMs = 203_000L))
            // Stationary overlap touch & unreliable move at t=203s must NOT postpone the t=205s reliable renewal!
            fakeClockMs = 203_000L
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Right, pressed = true, normX = 500f, normY = 500f, displayId = "1")
            controller.queueMouseMove(displayId = "1", normX = 512f, normY = 504f, deltaX = 12.0, deltaY = 4.0)
            controller.flushPendingMouseMove()
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Right, pressed = false, displayId = "1")
            sent.clear()
            fakeClockMs = 205_000L
            assertTrue(controller.sendHeldMouseLeaseKeepaliveIfDue(nowMs = 205_000L))
            assertEquals(1, mouseEvents().size)
            assertEquals("move", mouseEvents().single()["action"]?.jsonPrimitive?.contentOrNull)
            assertFalse(controller.sendHeldMouseLeaseKeepaliveIfDue(nowMs = 208_000L))
            fakeClockMs = 210_000L
            assertTrue(controller.sendHeldMouseLeaseKeepaliveIfDue(nowMs = 210_000L))
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Right, locked = false, displayId = "1")

            // 8. Pure pointer centroid & ACTION_CANCEL helpers (P2-05 & P2-07):
            val p1 = androidx.compose.ui.input.pointer.PointerInputChange(
                id = androidx.compose.ui.input.pointer.PointerId(1L),
                uptimeMillis = 100L,
                position = androidx.compose.ui.geometry.Offset(100f, 200f),
                pressed = true,
                pressure = 1f,
                previousUptimeMillis = 80L,
                previousPosition = androidx.compose.ui.geometry.Offset(100f, 200f),
                previousPressed = true,
                isInitiallyConsumed = false,
            )
            val newlyLandedP2 = androidx.compose.ui.input.pointer.PointerInputChange(
                id = androidx.compose.ui.input.pointer.PointerId(2L),
                uptimeMillis = 100L,
                position = androidx.compose.ui.geometry.Offset(300f, 400f),
                pressed = true,
                pressure = 1f,
                previousUptimeMillis = 100L,
                previousPosition = androidx.compose.ui.geometry.Offset(300f, 400f),
                previousPressed = false,
                isInitiallyConsumed = false,
            )
            val c = pressedCentroid(listOf(p1, newlyLandedP2))
            assertEquals(200f, c.x, 0.01f)
            assertEquals(300f, c.y, 0.01f)

            val normalUp = androidx.compose.ui.input.pointer.PointerInputChange(
                id = androidx.compose.ui.input.pointer.PointerId(1L),
                uptimeMillis = 120L,
                position = androidx.compose.ui.geometry.Offset(100f, 200f),
                pressed = false,
                pressure = 0f,
                previousUptimeMillis = 100L,
                previousPosition = androidx.compose.ui.geometry.Offset(100f, 200f),
                previousPressed = true,
                isInitiallyConsumed = false,
            )
            val cancelledUp = androidx.compose.ui.input.pointer.PointerInputChange(
                id = androidx.compose.ui.input.pointer.PointerId(1L),
                uptimeMillis = 120L,
                position = androidx.compose.ui.geometry.Offset(100f, 200f),
                pressed = false,
                pressure = 0f,
                previousUptimeMillis = 100L,
                previousPosition = androidx.compose.ui.geometry.Offset(100f, 200f),
                previousPressed = true,
                isInitiallyConsumed = true,
            )
            assertFalse(isPointerEventCancelled(androidx.compose.ui.input.pointer.PointerEvent(listOf(normalUp))))
            assertTrue(isPointerEventCancelled(androidx.compose.ui.input.pointer.PointerEvent(listOf(cancelledUp))))

            // 9. Source-owned latches, momentary Left background hold detection, atomic pointer-mode release, modifier hygiene, and Stage/Desktop mode transitions
            sent.clear()
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Left, pressed = true, source = StageMousePressSource.Capsule, displayId = "1")
            assertTrue(controller.uiState.value.mouseSwitchState.hasBackgroundHeldLeftButton)
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Left, pressed = false, source = StageMousePressSource.Capsule, displayId = "1")
            assertFalse(controller.uiState.value.mouseSwitchState.hasBackgroundHeldLeftButton)
            // C-Deck `DeckBar` latch MUST survive closing floating Capsule `[✕]`, while `Capsule` latch releases
            controller.setMouseButtonLatched(
                RemoteDesktopMouseButton.Middle,
                locked = true,
                source = StageMousePressSource.DeckBar,
                openCapsule = false,
                displayId = "1",
            )
            controller.setMouseButtonLatched(
                RemoteDesktopMouseButton.Right,
                locked = true,
                source = StageMousePressSource.Capsule,
                openCapsule = true,
                displayId = "1",
            )
            assertEquals(
                setOf(RemoteDesktopMouseButton.Middle, RemoteDesktopMouseButton.Right),
                controller.uiState.value.mouseSwitchState.heldButtons,
            )
            sent.clear()
            controller.closeStageMouseCapsule(displayId = "1")
            assertEquals(setOf(RemoteDesktopMouseButton.Middle), controller.uiState.value.mouseSwitchState.heldButtons)
            assertEquals(
                listOf("up:right"),
                mouseEvents().map { "${it["action"]?.jsonPrimitive?.contentOrNull}:${it["button"]?.jsonPrimitive?.contentOrNull}" },
            )
            controller.setMouseButtonLatched(
                RemoteDesktopMouseButton.Middle,
                locked = false,
                source = StageMousePressSource.DeckBar,
                openCapsule = false,
                displayId = "1",
            )
            assertTrue(controller.uiState.value.mouseSwitchState.heldButtons.isEmpty())

            // Switching pointerMode releases all held buttons (latched Left/Middle/Right, momentary, and canvasHeld) atomically
            controller.setPointerMode(RemoteDesktopPointerMode.DirectTouch)
            controller.setDragLocked(true, displayId = "1")
            controller.setMouseButtonLatched(
                RemoteDesktopMouseButton.Middle,
                locked = true,
                source = StageMousePressSource.DeckBar,
                openCapsule = false,
                displayId = "1",
            )
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Right, pressed = true, normX = 500f, normY = 500f, displayId = "1")
            assertEquals(
                setOf(RemoteDesktopMouseButton.Left, RemoteDesktopMouseButton.Middle, RemoteDesktopMouseButton.Right),
                controller.uiState.value.mouseSwitchState.heldButtons,
            )
            sent.clear()
            controller.setPointerMode(RemoteDesktopPointerMode.Trackpad)
            assertFalse(controller.uiState.value.dragLocked)
            assertTrue(controller.uiState.value.mouseSwitchState.heldButtons.isEmpty())
            assertEquals(
                listOf("up:left", "up:right", "up:middle"),
                mouseEvents().map { "${it["action"]?.jsonPrimitive?.contentOrNull}:${it["button"]?.jsonPrimitive?.contentOrNull}" },
            )
            controller.setPointerMode(RemoteDesktopPointerMode.DirectTouch)

            // One-shot Ctrl + immediate Left click followed by Tab applies Ctrl ONLY to click:left, not Tab
            sent.clear()
            controller.toggleStickyModifier(RemoteDesktopModifier.Ctrl)
            controller.sendInputEvents(
                listOf(
                    RemoteDesktopInputEvent.Mouse(
                        action = "click",
                        button = "left",
                        displayId = "1",
                        normX = 300.0,
                        normY = 300.0,
                        modifiers = controller.activeStickyModifierWireNames(),
                    ),
                ),
                clearStickyAfter = true,
            )
            controller.sendKeyPress("Tab")
            val inputEventsAfterTab = synchronized(sent) {
                sent.filter { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.input" }
                    .flatMap { msg ->
                        (msg["events"] as? kotlinx.serialization.json.JsonArray)
                            ?.mapNotNull { it as? JsonObject }
                            .orEmpty()
                    }
            }
            assertEquals(2, inputEventsAfterTab.size)
            assertEquals("click", inputEventsAfterTab[0]["action"]?.jsonPrimitive?.contentOrNull)
            assertEquals(
                listOf("ctrl"),
                (inputEventsAfterTab[0]["modifiers"] as? kotlinx.serialization.json.JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull },
            )
            assertEquals("Tab", inputEventsAfterTab[1]["key"]?.jsonPrimitive?.contentOrNull)
            assertTrue(
                (inputEventsAfterTab[1]["modifiers"] as? kotlinx.serialization.json.JsonArray)
                    ?.mapNotNull { it.jsonPrimitive.contentOrNull }
                    .orEmpty()
                    .isEmpty(),
            )

            // Committing Stage text while Shift + Middle is held preserves Shift
            controller.toggleStickyModifier(RemoteDesktopModifier.Shift)
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Middle, locked = true, openCapsule = true, displayId = "1")
            controller.commitStageText("hello", backspacesBefore = 0)
            assertTrue(RemoteDesktopModifier.Shift in controller.uiState.value.stickyModifiers)

            // Passive `focus_changed` to another window (`w-blender-1 -> w-terminal-2`) releases latched Middle
            sent.clear()
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.stage.event")
                    put("sessionId", sid!!)
                    put("eventKind", "focus_changed")
                    put("windowId", "w-terminal-2")
                    put("pid", 902)
                    put("appName", "Terminal")
                },
            )
            assertTrue(controller.uiState.value.mouseSwitchState.heldButtons.isEmpty())
            assertEquals(
                listOf("up:middle"),
                mouseEvents().map { "${it["action"]?.jsonPrimitive?.contentOrNull}:${it["button"]?.jsonPrimitive?.contentOrNull}" },
            )

            // Passive `window_closed` of the active window releases held buttons cleanly
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Right, locked = true, openCapsule = true, displayId = "1")
            sent.clear()
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.stage.event")
                    put("sessionId", sid)
                    put("eventKind", "window_closed")
                    put("windowId", "w-terminal-2")
                },
            )
            assertTrue(controller.uiState.value.mouseSwitchState.heldButtons.isEmpty())
            assertEquals(
                listOf("up:right"),
                mouseEvents().map { "${it["action"]?.jsonPrimitive?.contentOrNull}:${it["button"]?.jsonPrimitive?.contentOrNull}" },
            )

            // Periodic Desktop Mode `host.desktop.state` (`desktop -> desktop`) MUST NOT release an active drag
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("platform", "darwin")
                    put("activeSessionId", sid)
                    put(
                        "policy",
                        buildJsonObject {
                            put("enabled", true)
                            put("allowInput", true)
                        },
                    )
                    put(
                        "permissions",
                        buildJsonObject {
                            put("screenRecording", "granted")
                            put("accessibility", "granted")
                        },
                    )
                    put(
                        "displays",
                        kotlinx.serialization.json.buildJsonArray {
                            add(
                                buildJsonObject {
                                    put("id", "1")
                                    put("name", "Main")
                                    put("width", 1440)
                                    put("height", 900)
                                    put("scaleFactor", 2.0)
                                    put("isPrimary", true)
                                },
                            )
                        },
                    )
                    put(
                        "stage",
                        buildJsonObject {
                            put("mode", "desktop")
                            put("backend", "desktop")
                        },
                    )
                },
            )
            controller.setDragLocked(true, displayId = "1")
            sent.clear()
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("platform", "darwin")
                    put("activeSessionId", sid)
                    put(
                        "policy",
                        buildJsonObject {
                            put("enabled", true)
                            put("allowInput", true)
                        },
                    )
                    put(
                        "permissions",
                        buildJsonObject {
                            put("screenRecording", "granted")
                            put("accessibility", "granted")
                        },
                    )
                    put(
                        "displays",
                        kotlinx.serialization.json.buildJsonArray {
                            add(
                                buildJsonObject {
                                    put("id", "1")
                                    put("name", "Main")
                                    put("width", 1440)
                                    put("height", 900)
                                    put("scaleFactor", 2.0)
                                    put("isPrimary", true)
                                },
                            )
                        },
                    )
                    put(
                        "stage",
                        buildJsonObject {
                            put("mode", "desktop")
                            put("backend", "desktop")
                        },
                    )
                },
            )
            assertTrue(controller.uiState.value.dragLocked)
            assertTrue(mouseEvents().isEmpty())
            controller.setDragLocked(false, displayId = "1")

            // 9b. Stage Scroll Wheel (`wheelLocked`), Middle-Wheel Scrub kinematics & Sticky Modifier parity on Android `sendWheelScroll`:
            assertEquals(2.0, stageMouseWheelGainY(isMacHost = true, notchSpan = 18.0), 0.001)
            assertEquals(8.0, stageMouseWheelGainY(isMacHost = false, notchSpan = 15.0), 0.001)
            assertTrue(stageMouseWheelGainX(isMacHost = true, notchSpan = 18.0) > 0.0)
            assertTrue(stageMouseWheelGainX(isMacHost = false, notchSpan = 18.0) < 0.0)
            assertFalse(shouldActivateMiddleButtonWheelScrub(totalDx = 4f, totalDy = 5.5f))
            assertTrue(shouldActivateMiddleButtonWheelScrub(totalDx = 1f, totalDy = 7.5f))
            assertTrue(shouldActivateMiddleButtonWheelScrub(totalDx = -10.5f, totalDy = 2f))
            val preScrubGen = controller.uiState.value.mouseSwitchState.canvasTouchGeneration
            controller.noteCanvasTouch(active = true, surface = StagePointerTouchSurface.WheelScrub, beganNewTouch = true)
            assertTrue(controller.uiState.value.mouseSwitchState.canvasTouchActive)
            assertEquals(preScrubGen + 1, controller.uiState.value.mouseSwitchState.canvasTouchGeneration)
            controller.noteCanvasTouch(active = false, surface = StagePointerTouchSurface.WheelScrub)
            assertFalse(controller.uiState.value.mouseSwitchState.canvasTouchActive)

            controller.openStageMouseCapsule(arming = RemoteDesktopMouseButton.Right, latching = false, displayId = "1")
            assertEquals(RemoteDesktopMouseButton.Right, controller.uiState.value.mouseSwitchState.armedOneShot)
            assertFalse(controller.uiState.value.mouseSwitchState.wheelLocked)
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Right, locked = true, source = StageMousePressSource.Capsule, openCapsule = true, displayId = "1")
            assertTrue(controller.toggleStageWheelLocked())
            assertTrue(controller.uiState.value.mouseSwitchState.wheelLocked)
            assertEquals(null, controller.uiState.value.mouseSwitchState.armedOneShot)
            assertTrue(controller.uiState.value.mouseSwitchState.isLatched(RemoteDesktopMouseButton.Right))
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Right, locked = false, source = StageMousePressSource.Capsule, openCapsule = true, displayId = "1")
            controller.completeOneShotMouseGestureIfIdle()
            assertTrue(controller.uiState.value.mouseSwitchState.capsuleVisible)
            assertTrue(controller.uiState.value.mouseSwitchState.wheelLocked)

            // Arming Middle one-shot clears `wheelLocked` so next 1-finger canvas touch fires Middle instead of scrolling
            controller.tapStageMouseCapsuleButton(RemoteDesktopMouseButton.Middle, displayId = "1")
            assertEquals(RemoteDesktopMouseButton.Middle, controller.uiState.value.mouseSwitchState.armedOneShot)
            assertFalse(controller.uiState.value.mouseSwitchState.wheelLocked)
            controller.consumeArmedOneShotButton()
            assertTrue(controller.setStageWheelLocked(true))
            controller.toggleStageMouseCapsule(displayId = "1")
            assertFalse(controller.uiState.value.mouseSwitchState.capsuleVisible)
            assertFalse(controller.uiState.value.mouseSwitchState.wheelLocked)

            // Short radial flick (`armStageOneShotMouseButton`) arms one-shot Right/Middle WITHOUT popping open top capsule bar,
            // and unlatching a previously dwell-latched button auto-closes the capsule when nothing else remains active
            assertTrue(STAGE_RADIAL_LATCH_DWELL_MS >= 700L)
            assertTrue(STAGE_RADIAL_LATCH_STILL_SLOP_DP >= 4f)
            assertTrue(STAGE_CAPSULE_MOMENTARY_HOLD_MS >= 200L)
            assertTrue(STAGE_CAPSULE_LATCH_HOLD_MS >= 550L)
            assertEquals(
                RemoteDesktopMouseButton.Right,
                controller.armStageOneShotMouseButton(RemoteDesktopMouseButton.Right, displayId = "1"),
            )
            assertFalse(controller.uiState.value.mouseSwitchState.capsuleVisible)
            assertEquals(RemoteDesktopMouseButton.Right, controller.uiState.value.mouseSwitchState.armedOneShot)
            assertEquals(
                null,
                controller.armStageOneShotMouseButton(RemoteDesktopMouseButton.Right, displayId = "1"),
            )
            assertFalse(controller.uiState.value.mouseSwitchState.capsuleVisible)
            assertEquals(null, controller.uiState.value.mouseSwitchState.armedOneShot)
            controller.openStageMouseCapsule(arming = RemoteDesktopMouseButton.Right, latching = true, displayId = "1")
            assertTrue(controller.uiState.value.mouseSwitchState.capsuleVisible)
            assertTrue(controller.uiState.value.mouseSwitchState.isLatched(RemoteDesktopMouseButton.Right))
            assertEquals(
                null,
                controller.armStageOneShotMouseButton(RemoteDesktopMouseButton.Right, displayId = "1"),
            )
            assertFalse(controller.uiState.value.mouseSwitchState.isLatched(RemoteDesktopMouseButton.Right))
            assertFalse(controller.uiState.value.mouseSwitchState.capsuleVisible)

            // Sticky `Ctrl` attaches to every Android `sendWheelScroll` tick (`began -> changed -> ended`) without premature consumption
            sent.clear()
            while (controller.uiState.value.stickyModifiers.isNotEmpty()) {
                val mod = controller.uiState.value.stickyModifiers.first()
                if (mod in controller.uiState.value.lockedModifiers) {
                    controller.toggleLockModifier(mod)
                } else {
                    controller.toggleStickyModifier(mod)
                }
            }
            controller.toggleStickyModifier(RemoteDesktopModifier.Ctrl)
            controller.sendWheelScroll(deltaX = 0.0, deltaY = 120.0, scrollPhase = "began", normX = 420f, normY = 580f, displayId = "1")
            controller.sendWheelScroll(deltaX = 0.0, deltaY = 240.0, scrollPhase = "changed", displayId = "1")
            controller.sendWheelScroll(deltaX = 0.0, deltaY = 0.0, scrollPhase = "ended", displayId = "1")
            val scrollEvs = mouseEvents()
            assertEquals(3, scrollEvs.size)
            for (ev in scrollEvs) {
                assertEquals("scroll", ev["action"]?.jsonPrimitive?.contentOrNull)
                val mods = (ev["modifiers"] as? kotlinx.serialization.json.JsonArray)
                    ?.mapNotNull { it.jsonPrimitive.contentOrNull }
                assertEquals(listOf("ctrl"), mods)
            }
            assertTrue(RemoteDesktopModifier.Ctrl in controller.uiState.value.stickyModifiers)
            controller.toggleStickyModifier(RemoteDesktopModifier.Ctrl)

            // 10. Backgrounding releases all concurrently held buttons in deterministic [.left, .right, .middle] order
            controller.setMouseButtonLatched(RemoteDesktopMouseButton.Middle, locked = true, displayId = "1")
            controller.setMouseButtonMomentary(RemoteDesktopMouseButton.Right, pressed = true, source = StageMousePressSource.DeckKeycap, displayId = "1")
            controller.setCanvasHeldButton(RemoteDesktopMouseButton.Left, pressed = true, displayId = "1")
            sent.clear()
            controller.onScreenBackgrounded(graceMs = 30_000L)
            assertTrue(controller.uiState.value.mouseSwitchState.heldButtons.isEmpty())
            assertFalse(controller.uiState.value.dragLocked)
            assertEquals(
                listOf("up:left", "up:right", "up:middle"),
                mouseEvents().map { "${it["action"]?.jsonPrimitive?.contentOrNull}:${it["button"]?.jsonPrimitive?.contentOrNull}" },
            )
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun adr0156UdpReliableControlStopAndWaitFifoAndFallback() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val hostSocket = java.net.DatagramSocket(0, java.net.InetAddress.getByName("127.0.0.1"))
        hostSocket.soTimeout = 1_500
        val sessionKey = ByteArray(32) { ((it + 23) and 0xFF).toByte() }
        val token = "orbis-android-udp-fifo-0156"
        val tokenBytes = token.toByteArray(Charsets.UTF_8)
        val activeLatch = java.util.concurrent.CountDownLatch(1)
        val ackLog = java.util.Collections.synchronizedList(mutableListOf<String>())
        val fallbackLog = java.util.Collections.synchronizedList(mutableListOf<String>())

        val client = RemoteDesktopUdpClient(
            scope = scope,
            steadyKeepaliveTicks = 50,
            onUdpActive = { activeLatch.countDown() },
            onMediaFrame = {},
        )
        try {
            client.applyOffer(
                RemoteDesktopUdpOffer(
                    sessionKey = Crypto.toBase64Url(sessionKey),
                    token = token,
                    candidates = listOf(
                        RemoteDesktopUdpCandidate(
                            address = "127.0.0.1",
                            port = hostSocket.localPort,
                            family = "ipv4",
                        ),
                    ),
                    supportsDirectControl = true,
                ),
            )

            val probeBuf = ByteArray(512)
            val probePkt = java.net.DatagramPacket(probeBuf, probeBuf.size)
            hostSocket.receive(probePkt)
            val decodedProbe = decodeOrbuPacket(sessionKey, probePkt.data, probePkt.length) as? OrbuDecodedPacket.Control
            assertNotNull(decodedProbe)
            val pong = encodeOrbuControlPacket(ORBU_KIND_PONG, sessionKey, decodedProbe!!.plaintext)
            hostSocket.send(java.net.DatagramPacket(pong, pong.size, probePkt.socketAddress))
            assertTrue(activeLatch.await(3, java.util.concurrent.TimeUnit.SECONDS))

            fun receiveNextDirectControl(): Triple<Long, String, java.net.SocketAddress>? {
                for (attempt in 1..8) {
                    val buf = ByteArray(1500)
                    val pkt = java.net.DatagramPacket(buf, buf.size)
                    hostSocket.receive(pkt)
                    val dec = decodeOrbuPacket(sessionKey, pkt.data, pkt.length)
                    if (dec is OrbuDecodedPacket.DirectControl &&
                        dec.plaintext.size > tokenBytes.size + 4 &&
                        dec.plaintext.copyOfRange(0, tokenBytes.size).contentEquals(tokenBytes)
                    ) {
                        val seq = java.nio.ByteBuffer.wrap(dec.plaintext, tokenBytes.size, 4)
                            .order(java.nio.ByteOrder.BIG_ENDIAN)
                            .int.toLong() and 0xFFFFFFFFL
                        val jsonStr = dec.plaintext.copyOfRange(tokenBytes.size + 4, dec.plaintext.size).toString(Charsets.UTF_8)
                        val op = json.parseToJsonElement(jsonStr).jsonObject["op"]?.jsonPrimitive?.contentOrNull.orEmpty()
                        return Triple(seq, op, pkt.socketAddress)
                    }
                }
                return null
            }

            fun sendControlAck(seq: Long, dest: java.net.SocketAddress) {
                val ackBody = ByteArray(tokenBytes.size + 4)
                System.arraycopy(tokenBytes, 0, ackBody, 0, tokenBytes.size)
                java.nio.ByteBuffer.wrap(ackBody, tokenBytes.size, 4)
                    .order(java.nio.ByteOrder.BIG_ENDIAN)
                    .putInt(seq.toInt())
                val ackPkt = encodeOrbuControlPacket(ORBU_KIND_CONTROL_ACK, sessionKey, ackBody)
                hostSocket.send(java.net.DatagramPacket(ackPkt, ackPkt.size, dest))
            }

            // 1. Enqueue `down:middle` and `up:middle` back-to-back, DROP the initial `down` datagram:
            //    Host MUST receive `down:middle` retransmission (same seq) BEFORE `up:middle` is ever transmitted!
            assertTrue(
                client.sendDirectControl(
                    payload = buildJsonObject { put("op", "down:middle") },
                    requiresAck = true,
                    onAcked = { ackLog.add("down") },
                    onFallback = { fallbackLog.add("down") },
                ),
            )
            assertTrue(
                client.sendDirectControl(
                    payload = buildJsonObject { put("op", "up:middle") },
                    requiresAck = true,
                    onAcked = { ackLog.add("up") },
                    onFallback = { fallbackLog.add("up") },
                ),
            )

            val firstAttempt = receiveNextDirectControl()
            assertNotNull(firstAttempt)
            assertEquals("down:middle", firstAttempt!!.second)
            assertTrue(ackLog.isEmpty())

            // Do NOT ACK `firstAttempt` -> next datagram MUST be `down:middle` retry, NEVER `up:middle`!
            val secondAttempt = receiveNextDirectControl()
            assertNotNull(secondAttempt)
            assertEquals("down:middle", secondAttempt!!.second)
            assertEquals(firstAttempt.first, secondAttempt.first)

            // ACK `down:middle` -> `up:middle` immediately transmits next!
            sendControlAck(secondAttempt.first, secondAttempt.third)
            val upAttempt = receiveNextDirectControl()
            assertNotNull(upAttempt)
            assertEquals("up:middle", upAttempt!!.second)
            assertFalse(secondAttempt.first == upAttempt.first)
            sendControlAck(upAttempt.first, upAttempt.third)

            val ackDeadline = System.currentTimeMillis() + 1_000L
            while (ackLog.size < 2 && System.currentTimeMillis() < ackDeadline) {
                Thread.sleep(10L)
            }
            assertEquals(listOf("down", "up"), ackLog.toList())
            assertTrue(fallbackLog.isEmpty())

            // 2. Total UDP blackhole (0 ACKs across all 3 retries):
            //    MUST drain `[bh:down, bh:up]` to `onFallback` in strict FIFO order and enter 2s cooldown!
            assertTrue(
                client.sendDirectControl(
                    payload = buildJsonObject { put("op", "bh:down") },
                    requiresAck = true,
                    onFallback = { fallbackLog.add("bh:down") },
                ),
            )
            assertTrue(
                client.sendDirectControl(
                    payload = buildJsonObject { put("op", "bh:up") },
                    requiresAck = true,
                    onFallback = { fallbackLog.add("bh:up") },
                ),
            )
            val fbDeadline = System.currentTimeMillis() + 1_000L
            while (fallbackLog.size < 2 && System.currentTimeMillis() < fbDeadline) {
                Thread.sleep(15L)
            }
            assertEquals(listOf("bh:down", "bh:up"), fallbackLog.toList())

            // During the 2s post-timeout cooldown, `sendDirectControl(requiresAck = true)` returns false immediately
            // so caller routes straight to WebSocket fallback in causal order.
            assertFalse(
                client.sendDirectControl(
                    payload = buildJsonObject { put("op", "bh:post") },
                    requiresAck = true,
                    onFallback = { fallbackLog.add("bh:post") },
                ),
            )
        } finally {
            client.close()
            hostSocket.close()
            scope.cancel()
        }
    }

    @Test
    fun stageEmptyWorkspaceRequestsLauncherAndWindowNotFoundClearsDeadTarget() {
        var fakeClockMs = 50_000L
        val sent = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-stage-recovery-test",
            sendControl = { payload ->
                sent.add(payload)
                true
            },
            isReady = { true },
            isTransportVerified = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
            clockMs = { fakeClockMs },
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.onScreenStarted()
            controller.onConnectionReady()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)
            val startDeadline = System.nanoTime() + 1_500_000_000L
            while (synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.start" } } && System.nanoTime() < startDeadline) {
                Thread.sleep(10L)
            }
            val startMsg = synchronized(sent) { sent.first { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.start" } }
            val startReqId = startMsg["requestId"]?.jsonPrimitive?.contentOrNull
            assertNotNull(startReqId)

            // 1. Entering Stage onto a windowless desktop (`activeWindowId == null`) requests Launcher open automatically:
            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "requestId": "$startReqId",
                      "platform": "darwin",
                      "activeSessionId": "$sid",
                      "policy": { "enabled": true, "allowInput": true },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [{ "id": "3", "name": "Main", "width": 1920, "height": 1080, "scaleFactor": 2.0, "isPrimary": true }],
                      "supportedCodecs": ["h264"],
                      "stage": {
                        "mode": "stage",
                        "backend": "cg_virtual_display",
                        "activeWindowId": null,
                        "shownArea": { "x": 2113, "y": 30, "width": 367, "height": 693 }
                      }
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertEquals(RemoteDesktopStageMode.Stage, controller.uiState.value.stageMode)
            assertNull(controller.uiState.value.stageTargetWindowId)
            assertTrue(controller.uiState.value.stageLauncherRequestedOpen)
            controller.clearStageLauncherRequestedOpen()
            assertFalse(controller.uiState.value.stageLauncherRequestedOpen)

            // 2. Focus a live window (`w-term-9`), stop preserving preferences, then simulate legacy Host returning
            //    `window_not_found` desktop fallback on restart: must unlock `pendingStageModeReqId` and purge `w-term-9`!
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.stage.event")
                    put("sessionId", sid!!)
                    put("eventKind", "focus_changed")
                    put("windowId", "w-term-9")
                    put("pid", 23888)
                    put("appName", "终端")
                },
            )
            assertEquals("w-term-9", controller.uiState.value.stageTargetWindowId)

            controller.onScreenStopped()
            sent.clear()
            fakeClockMs += 500L
            controller.onScreenStarted()
            controller.onConnectionReady()
            val sid2 = controller.uiState.value.sessionId
            assertNotNull(sid2)
            val restartDeadline = System.nanoTime() + 1_500_000_000L
            while (synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.start" } } && System.nanoTime() < restartDeadline) {
                Thread.sleep(10L)
            }
            val restartMsg = synchronized(sent) { sent.first { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.start" } }
            assertEquals("w-term-9", restartMsg["targetWindowId"]?.jsonPrimitive?.contentOrNull)
            val restartReqId = restartMsg["requestId"]?.jsonPrimitive?.contentOrNull!!

            controller.consumeControlMessage(
                json.parseToJsonElement(
                    """
                    {
                      "type": "host.desktop.state",
                      "requestId": "$restartReqId",
                      "platform": "darwin",
                      "activeSessionId": "$sid2",
                      "policy": { "enabled": true, "allowInput": true },
                      "permissions": { "screenRecording": "granted", "accessibility": "granted" },
                      "displays": [{ "id": "3", "name": "Main", "width": 1920, "height": 1080, "scaleFactor": 2.0, "isPrimary": true }],
                      "supportedCodecs": ["h264"],
                      "error": "window_not_found",
                      "stage": {
                        "mode": "desktop",
                        "backend": "desktop",
                        "activeWindowId": null
                      }
                    }
                    """.trimIndent(),
                ).jsonObject,
            )
            assertEquals(RemoteDesktopStageMode.Desktop, controller.uiState.value.stageMode)
            assertNull(controller.uiState.value.stageTargetWindowId)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun stagePluginsNegotiateParse6PrimitivesWrapDialQuaternionImuAndCoalesceActions() {
        val readyBoth = buildJsonObject {
            put("hostFeatures", kotlinx.serialization.json.buildJsonArray {
                add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
                add(JsonPrimitive(HOST_FEATURE_DESKTOP_STAGE))
                add(JsonPrimitive(HOST_FEATURE_DESKTOP_STAGE_PLUGINS))
            })
            put("deviceFeatures", kotlinx.serialization.json.buildJsonArray {
                add(JsonPrimitive(HOST_FEATURE_REMOTE_DESKTOP))
                add(JsonPrimitive(HOST_FEATURE_DESKTOP_STAGE))
                add(JsonPrimitive(HOST_FEATURE_DESKTOP_STAGE_PLUGINS))
            })
        }
        assertTrue(readyAdmitsRemoteDesktopStagePlugins(readyBoth))

        // Wrap-safe 24-detent rotary dial math across +PI -> -PI seam
        val cwWrap = computeStageDialAngleDeltaTicks(
            prevAngleRad = Math.PI - 0.14,
            nextAngleRad = -Math.PI + 0.16,
            accumulatedRad = 0.0,
        )
        assertEquals(1, cwWrap.ticks)

        // Gimbal-lock-free relative body-frame quaternion IMU even at 90deg vertical pitch
        val s45 = kotlin.math.sqrt(0.5)
        val anchorVertical = doubleArrayOf(s45, s45, 0.0, 0.0)
        assertEquals(
            StagePluginImuSampleUi(0.0, 0.0, 0.0),
            computeStageRelativeImuDegrees(
                anchorVertical[0], anchorVertical[1], anchorVertical[2], anchorVertical[3],
                anchorVertical[0], anchorVertical[1], anchorVertical[2], anchorVertical[3],
            ),
        )
        val halfYaw = 15.0 * Math.PI / 180.0
        val cy = kotlin.math.cos(halfYaw)
        val sy = kotlin.math.sin(halfYaw)
        // Post-multiply body-frame Y rotation: q_cur = q_anchor * (cy + sy * j), where i * j = +k
        val curYawed = doubleArrayOf(
            anchorVertical[0] * cy - anchorVertical[2] * sy,
            anchorVertical[1] * cy - anchorVertical[3] * sy,
            anchorVertical[0] * sy + anchorVertical[2] * cy,
            anchorVertical[1] * sy + anchorVertical[3] * cy,
        )
        val relSample = computeStageRelativeImuDegrees(
            anchorVertical[0], anchorVertical[1], anchorVertical[2], anchorVertical[3],
            curYawed[0], curYawed[1], curYawed[2], curYawed[3],
        )
        assertEquals(30.0, relSample.yaw, 0.05)
        assertEquals(0.0, relSample.pitch, 0.05)

        // Parse 6-primitive surface + controller lifecycle
        val surfaceJson = json.parseToJsonElement(
            """
            {
              "type": "host.desktop.stage.plugin.surface",
              "sessionId": "s-plug-1",
              "revision": 1,
              "surface": {
                "pluginId": "blender-studio",
                "title": "Blender 3D 专业工作台",
                "shortTitle": "Blender 台",
                "status": { "id": "workspace_status", "actionId": "undo_action", "actionLabel": "撤销" },
                "pinnedIds": ["play"],
                "sections": [{
                  "id": "main",
                  "controls": [
                    { "kind": "button", "id": "play", "label": "播放", "behavior": "toggle" },
                    { "kind": "segmented", "id": "mode", "options": [{"id": "OBJECT", "label": "物体"}, {"id": "EDIT", "label": "编辑"}, {"id": "SCULPT", "label": "雕刻"}] },
                    { "kind": "slider", "id": "dof", "label": "光圈", "min": 0.5, "max": 8.0, "step": 0.1, "unit": "f/", "precision": 1 },
                    { "kind": "scrub", "id": "frame", "label": "帧步进", "unit": "f" },
                    { "kind": "dial", "id": "jog", "label": "飞梭", "shuttle": true },
                    { "kind": "imu", "id": "viewport_nav_pad", "label": "3D 视口导航", "tone": "accent" }
                  ]
                }]
              },
              "state": { "dof": 1.4, "mode": "OBJECT" }
            }
            """
        ).jsonObject
        val surfaceMsg = parseHostDesktopStagePluginSurfaceMessage(surfaceJson)
        assertNotNull(surfaceMsg?.surface)
        assertEquals(6, surfaceMsg!!.surface!!.sections.first().controls.size)
        val dofCtrl = surfaceMsg.surface!!.sections.first().controls[2] as StagePluginControlUi.Slider
        assertEquals("f/1.4", dofCtrl.formattedValue(1.4))

        val sent = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-stage-plugins-test",
            sendControl = { payload ->
                sent.add(payload)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.setStagePluginsFeatureNegotiated(true)
            controller.onScreenStarted()
            controller.onConnectionReady()
            val sid = controller.uiState.value.sessionId!!

            controller.consumeControlMessage(
                buildJsonObject {
                    for ((k, v) in surfaceJson) {
                        if (k == "sessionId") put("sessionId", JsonPrimitive(sid)) else put(k, v)
                    }
                },
            )
            assertEquals("blender-studio", controller.uiState.value.stagePluginSurface?.pluginId)
            assertEquals(1.4, controller.uiState.value.stagePluginState["dof"]?.numberOrNull ?: 0.0, 0.01)

            sent.clear()
            // Segmented switch dispatches immediately (0ms)
            controller.sendStagePluginAction(
                controlId = "mode",
                event = StagePluginActionEvent.Change,
                value = StagePluginValueUi.StringVal("SCULPT"),
            )
            val segAction = synchronized(sent) {
                sent.lastOrNull { it["type"]?.jsonPrimitive?.content == "host.desktop.stage.plugin.action" }
            }
            assertNotNull(segAction)
            assertEquals("SCULPT", segAction!!["value"]?.jsonPrimitive?.content)

            // IMU down -> sample -> up flushes cleanly
            sent.clear()
            controller.sendStagePluginAction(controlId = "viewport_nav_pad", event = StagePluginActionEvent.Down)
            controller.sendStagePluginAction(
                controlId = "viewport_nav_pad",
                event = StagePluginActionEvent.Imu,
                imu = StagePluginImuSampleUi(pitch = 12.5, yaw = -24.0, roll = 0.0),
            )
            controller.sendStagePluginAction(controlId = "viewport_nav_pad", event = StagePluginActionEvent.Up)
            val imuEvents = synchronized(sent) {
                sent.filter { it["type"]?.jsonPrimitive?.content == "host.desktop.stage.plugin.action" }
                    .mapNotNull { it["event"]?.jsonPrimitive?.content }
            }
            assertEquals(listOf("down", "imu", "up"), imuEvents)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun stageSwitchingCurtainConfirmsOnPostSwitchWindowTransitionsWithoutStringGuessing() {
        val chromeLnk = "C:\\Users\\demo\\TaskBar\\Google Chrome.lnk"
        val emptyLaunch = StageSwitchingTargetUi(
            appId = chromeLnk,
            bundleId = chromeLnk,
            appName = "Google Chrome",
            windowId = null,
            originWindowId = null,
        )
        assertFalse(shouldConfirmStageSwitch(emptyLaunch, null))
        assertFalse(shouldConfirmStageSwitch(emptyLaunch, ""))
        assertTrue(shouldConfirmStageSwitch(emptyLaunch, "28314078"))

        val occupiedLaunch = StageSwitchingTargetUi(
            appId = chromeLnk,
            bundleId = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            appName = "Google Chrome",
            windowId = null,
            originWindowId = "win-prev",
        )
        assertFalse(shouldConfirmStageSwitch(occupiedLaunch, "win-prev"))
        assertFalse(
            shouldConfirmStageSwitch(
                occupiedLaunch,
                "win-late-unity",
                "D:\\Unity\\Hub\\Editor\\2022.3.62f1\\Editor\\Unity.exe",
            ),
        )
        assertTrue(
            shouldConfirmStageSwitch(
                occupiedLaunch,
                "28314078",
                "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            ),
        )

        val blenderLauncherTarget = StageSwitchingTargetUi(
            appId = "D:\\Blender\\blender-launcher.exe",
            bundleId = "D:\\Blender\\blender-launcher.exe",
            appName = "Blender",
            windowId = null,
            originWindowId = "win-prev",
        )
        assertTrue(
            shouldConfirmStageSwitch(
                blenderLauncherTarget,
                "win-blender",
                "D:\\Blender\\blender.exe",
            ),
        )

        val windowFocus = StageSwitchingTargetUi(
            appId = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            bundleId = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            appName = "chrome",
            windowId = "win-chrome-2",
            originWindowId = "win-chrome-1",
        )
        assertFalse(shouldConfirmStageSwitch(windowFocus, "win-chrome-1"))
        assertTrue(shouldConfirmStageSwitch(windowFocus, "win-chrome-2"))
    }

    @Test
    fun stageViewportDoesNotCommitWatermarkOnFailedSendAndReflowsImmediatelyOnConsoleCollapse() {
        val sent = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
        val allowWireSend = java.util.concurrent.atomic.AtomicBoolean(true)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-viewport-reflow-test",
            sendControl = { payload ->
                if (!allowWireSend.get()) {
                    false
                } else {
                    sent.add(payload)
                    true
                }
            },
            isReady = { true },
            isTransportVerified = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.setStageFeatureNegotiated(true)
            // Initial squashed viewport while split plugin console is expanded (409 x 412)
            controller.updateStageViewport(409f, 412f, 2.75f)
            controller.onScreenStarted()
            controller.onConnectionReady()
            val sid = controller.uiState.value.sessionId
            assertNotNull(sid)

            val startDeadline = System.nanoTime() + 1_500_000_000L
            while (synchronized(sent) { sent.none { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.start" } } && System.nanoTime() < startDeadline) {
                Thread.sleep(10L)
            }
            sent.clear()

            // 1. User collapses plugin console (409 x 412 -> 409 x 812) DURING a transient transport drop (`sendControl == false`):
            //    - Same-width discrete height jump (>= 48dp) attempts immediate 0ms dispatch without 120ms debounce lag
            //    - Failed wire send MUST NOT stamp `lastSentStageViewport`, AND must self-heal via bounded retry even WITHOUT an external `onConnectionReady()` event!
            allowWireSend.set(false)
            controller.updateStageViewport(409f, 812f, 2.75f)
            Thread.sleep(45L)
            assertTrue(synchronized(sent) { sent.isEmpty() })

            allowWireSend.set(true)
            val retryDeadline = System.nanoTime() + 1_500_000_000L
            while (synchronized(sent) {
                sent.none {
                    it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.configure" &&
                        it["viewportPoints"]?.jsonObject?.get("height")?.jsonPrimitive?.content?.toDoubleOrNull() == 812.0
                }
            } && System.nanoTime() < retryDeadline) {
                Thread.sleep(10L)
            }
            val recoveredCfg = synchronized(sent) {
                sent.lastOrNull { it["type"]?.jsonPrimitive?.contentOrNull == "host.desktop.configure" }
            }
            assertNotNull(recoveredCfg)
            assertEquals(409.0, recoveredCfg!!["viewportPoints"]!!.jsonObject["width"]!!.jsonPrimitive.content.toDouble(), 0.01)
            assertEquals(812.0, recoveredCfg["viewportPoints"]!!.jsonObject["height"]!!.jsonPrimitive.content.toDouble(), 0.01)

            // 2. Normal console expand (812 -> 584) and collapse (584 -> 812) dispatch immediately (< 35ms, zero 120ms lag)
            sent.clear()
            controller.updateStageViewport(409f, 584f, 2.75f)
            val expandDeadline = System.nanoTime() + 80_000_000L // strictly < 80ms (proves 0ms path, not 120ms debounce!)
            while (synchronized(sent) { sent.isEmpty() } && System.nanoTime() < expandDeadline) {
                Thread.sleep(5L)
            }
            assertEquals(
                584.0,
                synchronized(sent) { sent.last()["viewportPoints"]!!.jsonObject["height"]!!.jsonPrimitive.content.toDouble() },
                0.01,
            )

            sent.clear()
            controller.updateStageViewport(409f, 812f, 2.75f)
            val collapseDeadline = System.nanoTime() + 80_000_000L
            while (synchronized(sent) { sent.isEmpty() } && System.nanoTime() < collapseDeadline) {
                Thread.sleep(5L)
            }
            assertEquals(
                812.0,
                synchronized(sent) { sent.last()["viewportPoints"]!!.jsonObject["height"]!!.jsonPrimitive.content.toDouble() },
                0.01,
            )
        } finally {
            controller.close()
            scope.cancel()
        }
    }
}
