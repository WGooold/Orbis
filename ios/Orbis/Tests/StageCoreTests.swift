import Foundation
import CryptoKit
import CoreGraphics
import Testing
@testable import OrbisCore

@Suite("Orbis Stage Core protocol, fence text composition, keyboard avoidance & store routing (ADR-0139)")
@MainActor
struct StageCoreTests {
    private final class Storage: SecureStorage {
        var hosts = [HostPairing(
            hostId: "host-stage-1",
            hostName: "MacBook Pro",
            hostPub: "test-public-key",
            pskRoot: Base64URL.encode(Data(repeating: 9, count: 32)),
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "stage-device", credential: "test-only"),
            lan: []
        )]
        func deviceIdentity() throws -> DeviceIdentity { .generate() }
        func savePairings(_ pairings: [HostPairing]) throws { hosts = pairings }
        func pairings() -> [HostPairing] { hosts }
    }

    @MainActor
    private final class Transport: OrbisTransport {
        var sent: [[String: Any]] = []
        var drain: (() async -> Void)?
        var receive: (([String: Any], String?) -> Void)?
        var state: ((ConnectionState, String?) -> Void)?
        func pair(qr: PairingQR, deviceName: String, identity: DeviceIdentity, completion: @escaping (Result<HostPairing, Error>) -> Void) {
            completion(.failure(PairingError.invalidQR))
        }
        func connect(pairing: HostPairing, identity: DeviceIdentity, receive: @escaping ([String: Any], String?) -> Void, state: @escaping (ConnectionState, String?) -> Void) {
            self.receive = receive
            self.state = state
            state(.connecting, nil)
        }
        func disconnect() {}
        func send(_ object: [String: Any]) -> Bool {
            sent.append(object)
            return true
        }
        func emit(_ object: [String: Any], channel: String = "ctl") async {
            receive?(object, channel)
            await drain?()
        }
    }

    // MARK: - StageModels Protocol Builders & Parsers

    @Test("Negotiates host.desktop.stage.v1 capability and preserves legacy v0.1.36 compatibility")
    func capabilityAndLegacyCompatibility() throws {
        #expect(hostDesktopStageFeature == "host.desktop.stage.v1")

        let hostOnly: [String: Any] = [
            "hostFeatures": ["device.features", hostRemoteDesktopFeature, hostDesktopStageFeature],
            "deviceFeatures": [hostRemoteDesktopFeature],
        ]
        #expect(!readyAdmitsDesktopStage(hostOnly))

        let bothAdmitted: [String: Any] = [
            "hostFeatures": ["device.features", hostRemoteDesktopFeature, hostDesktopStageFeature],
            "deviceFeatures": [hostRemoteDesktopFeature, hostDesktopStageFeature],
        ]
        #expect(readyAdmitsDesktopStage(bothAdmitted))

        let legacyStart = buildHostDesktopStartMessage(
            requestId: "req-legacy",
            sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000"
        )
        #expect(legacyStart["stageMode"] == nil)
        #expect(legacyStart["viewportPoints"] == nil)
        #expect(legacyStart["targetWindowId"] == nil)

        let stageStart = buildHostDesktopStartMessage(
            requestId: "req-stage",
            sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
            stageMode: .stage,
            viewportPoints: RemoteDesktopStageViewport(width: 390, height: 780, scale: 3),
            targetWindowId: "1024"
        )
        #expect(stageStart["stageMode"] as? String == "stage")
        let vp = try #require(stageStart["viewportPoints"] as? [String: Any])
        #expect(vp["width"] as? Double == 390)
        #expect(vp["height"] as? Double == 780)
        #expect(vp["scale"] as? Double == 3)
        #expect(stageStart["targetWindowId"] as? String == "1024")

        let scrollEvent = RemoteDesktopInputEvent.mouse(
            action: "scroll",
            normX: 500,
            normY: 500,
            scrollX: 0,
            scrollY: -24,
            scrollPhase: .began
        )
        let scrollWire = scrollEvent.toWireObject()
        #expect(scrollWire["scrollPhase"] as? String == "began")
        #expect(scrollWire["scrollY"] as? Double == -24)

        let plainScroll = RemoteDesktopInputEvent.mouse(action: "scroll", normX: 500, normY: 500, scrollY: -10)
        #expect(plainScroll.toWireObject()["scrollPhase"] == nil)
    }

    @Test("Builds and parses Stage Core launcher, window action, text commit, state & events")
    func stageWireCodecRoundtrip() throws {
        let sid = "orbis-desktop:550e8400-e29b-41d4-a716-446655440000"

        let listReq = buildHostDesktopStageLauncherListMessage(
            requestId: "req-list-1",
            sessionId: sid,
            query: "safari",
            includeThumbnails: true,
            knownIconAppIds: ["com.apple.finder"]
        )
        #expect(listReq["type"] as? String == "host.desktop.stage.launcher.list")
        #expect(listReq["protocolVersion"] as? Int == orbisProtocolVersion)
        #expect(listReq["query"] as? String == "safari")
        #expect(listReq["includeThumbnails"] as? Bool == true)
        #expect(listReq["knownIconAppIds"] as? [String] == ["com.apple.finder"])

        let actionReq = buildHostDesktopStageWindowActionMessage(
            requestId: "req-act-1",
            sessionId: sid,
            action: .openApp,
            bundleId: "com.apple.Safari",
            appName: "Safari"
        )
        #expect(actionReq["type"] as? String == "host.desktop.stage.window.action")
        #expect(actionReq["action"] as? String == "open_app")
        #expect(actionReq["bundleId"] as? String == "com.apple.Safari")
        #expect(actionReq["windowId"] == nil)

        let textReq = buildHostDesktopStageTextCommitMessage(
            requestId: "req-txt-1",
            sessionId: sid,
            text: "你好",
            backspacesBefore: 2
        )
        #expect(textReq["type"] as? String == "host.desktop.stage.text.commit")
        #expect(textReq["text"] as? String == "你好")
        #expect(textReq["backspacesBefore"] as? Int == 2)

        let state = try #require(parseHostDesktopStateMessage([
            "type": "host.desktop.state",
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [],
            "supportedCodecs": ["h264"],
            "stage": [
                "mode": "stage",
                "backend": "cg_virtual_display",
                "activeWindowId": "1024",
                "activePid": 4201,
                "activeAppName": "Finder",
                "activeBundleId": "com.apple.finder",
                "shownArea": ["x": 0, "y": 24, "width": 780, "height": 1560],
            ],
        ]))
        #expect(state.stage?.mode == .stage)
        #expect(state.stage?.backend == .cgVirtualDisplay)
        #expect(state.stage?.activeWindowId == "1024")
        #expect(state.stage?.activePid == 4201)
        #expect(state.stage?.activeAppName == "Finder")
        #expect(state.stage?.activeBundleId == "com.apple.finder")
        #expect(state.stage?.shownArea == RemoteDesktopStageRect(x: 0, y: 24, width: 780, height: 1560))

        let launcherState = try #require(parseHostDesktopStageLauncherStateMessage([
            "type": "host.desktop.stage.launcher.state",
            "requestId": "req-list-1",
            "sessionId": sid,
            "windows": [
                [
                    "windowId": "w1",
                    "pid": 100,
                    "appName": "备忘录",
                    "bundleId": "com.apple.Notes",
                    "title": "待办事项",
                    "bounds": ["x": 0, "y": 0, "width": 800, "height": 1200],
                    "isFocused": true,
                    "isMinimized": false,
                    "pinyinFull": "beiwanglu",
                    "pinyinInitials": "bwl",
                ],
                [
                    "windowId": "w2",
                    "pid": 100,
                    "appName": "备忘录",
                    "bundleId": "com.apple.Notes",
                    "title": "会议纪要",
                    "bounds": ["x": 0, "y": 0, "width": 800, "height": 1200],
                    "isFocused": false,
                    "isMinimized": false,
                    "pinyinFull": "beiwanglu",
                    "pinyinInitials": "bwl",
                ],
            ],
            "apps": [
                [
                    "appId": "com.apple.Safari",
                    "appName": "Safari",
                    "bundleId": "com.apple.Safari",
                    "isRunning": true,
                    "windowCount": 1,
                    "dockIndex": 2,
                ],
                [
                    "appId": "com.apple.finder",
                    "appName": "访达",
                    "bundleId": "com.apple.finder",
                    "isRunning": true,
                    "windowCount": 1,
                    "dockIndex": 0,
                    "pinyinFull": "fangda",
                    "pinyinInitials": "fd",
                ],
            ],
        ]))
        #expect(launcherState.windows.count == 2)
        #expect(launcherState.apps.count == 2)

        let groups = groupStageLauncherWindows(launcherState.windows)
        #expect(groups.count == 1)
        #expect(groups[0].windows.count == 2)

        let dock = stageDockApps(from: launcherState.apps)
        #expect(dock.map(\.appId) == ["com.apple.finder", "com.apple.Safari"])

        #expect(filterStageLauncherWindows(launcherState.windows, query: "bwl").count == 2)
        #expect(filterStageLauncherWindows(launcherState.windows, query: "会议").map(\.windowId) == ["w2"])
        #expect(filterStageLauncherApps(launcherState.apps, query: "fangda").map(\.appId) == ["com.apple.finder"])
        #expect(filterStageLauncherApps(launcherState.apps, query: "fd").map(\.appId) == ["com.apple.finder"])

        let actionRes = try #require(parseHostDesktopStageWindowActionResultMessage([
            "type": "host.desktop.stage.window.action.result",
            "requestId": "req-act-1",
            "sessionId": sid,
            "ok": true,
            "action": "open_app",
            "windowId": "w9",
            "pid": 555,
        ]))
        #expect(actionRes.ok)
        #expect(actionRes.action == .openApp)
        #expect(actionRes.windowId == "w9")

        let textRes = try #require(parseHostDesktopStageTextCommitResultMessage([
            "type": "host.desktop.stage.text.commit.result",
            "requestId": "req-txt-1",
            "sessionId": sid,
            "ok": true,
            "insertedUtf16": 2,
            "backspaces": 2,
        ]))
        #expect(textRes.ok)
        #expect(textRes.insertedUtf16 == 2)

        let focusEvent = try #require(parseHostDesktopStageEventMessage([
            "type": "host.desktop.stage.event",
            "sessionId": sid,
            "eventKind": "text_focus",
            "focused": true,
            "caretNormRect": ["x": 200, "y": 800, "width": 4, "height": 40],
        ]))
        #expect(focusEvent.eventKind == .textFocus)
        #expect(focusEvent.focused == true)
        #expect(focusEvent.caretNormRect?.centerNormY == 820)
    }

    // MARK: - StageTextComposition Fence Logic

    @Test("StageTextComposition computes minimal deltas and protects sealed fence on Return/Tab")
    func textCompositionFenceLogic() throws {
        var comp = StageTextComposition()

        let rawD1 = comp.applyExternalTextEdit(newFullText: "hello")
        let d1 = try #require(rawD1)
        #expect(d1 == StageTextCommitDelta(backspacesBefore: 0, text: "hello"))
        #expect(comp.committedBuffer == "hello")

        // Dictation/autocorrect revises the tail before any Return/Tab
        let rawD2 = comp.applyExternalTextEdit(newFullText: "help!")
        let d2 = try #require(rawD2)
        #expect(d2 == StageTextCommitDelta(backspacesBefore: 2, text: "p!"))
        #expect(comp.committedBuffer == "help!")

        // Commit Return advances the fence watermark
        let ret = comp.commitSpecialKey(.returnKey)
        #expect(ret == StageTextCommitDelta(backspacesBefore: 0, text: "\n"))
        #expect(comp.fenceIndex == comp.committedBuffer.count)

        // Attempt to edit before the sealed fence must be rejected
        let rejected = comp.applyExternalTextEdit(newFullText: "hel")
        #expect(rejected == nil)
        #expect(comp.committedBuffer == "help!\n")

        // Deleting at the fence boundary returns nil so caller emits raw Backspace
        #expect(comp.deleteBackward() == nil)

        // New text after fence works and supports CJK revision
        let rawD3 = comp.applyExternalTextEdit(newFullText: "help!\n你好")
        let d3 = try #require(rawD3)
        #expect(d3 == StageTextCommitDelta(backspacesBefore: 0, text: "你好"))

        let rawD4 = comp.applyExternalTextEdit(newFullText: "help!\n你们好")
        let d4 = try #require(rawD4)
        #expect(d4 == StageTextCommitDelta(backspacesBefore: 1, text: "们好"))

        // Backspace inside editable region after fence produces atomic delta
        let rawBs = comp.deleteBackward()
        let bs = try #require(rawBs)
        #expect(bs == StageTextCommitDelta(backspacesBefore: 1, text: ""))
        #expect(comp.committedBuffer == "help!\n你们")

        // Inline Tab advances fence too
        let rawTab = comp.applyExternalTextEdit(newFullText: "help!\n你们\t")
        let tabDelta = try #require(rawTab)
        #expect(tabDelta == StageTextCommitDelta(backspacesBefore: 0, text: "\t"))
        #expect(comp.deleteBackward() == nil)
    }

    // MARK: - Zero-Reflow Keyboard Avoidance Math

    @Test("computeStageImePanY lifts occluded caret above modifier bar and aligns with touch inverse transform")
    func keyboardAvoidanceMathAndCoordinateAlignment() throws {
        // Closed keyboard or missing focus -> 0
        #expect(computeStageImePanY(canvasHeight: 800, keyboardHeight: 0, keyRowHeight: 44, focusNormY: 850) == 0)
        #expect(computeStageImePanY(canvasHeight: 800, keyboardHeight: 300, keyRowHeight: 44, focusNormY: nil) == 0)
        #expect(computeStageImePanY(canvasHeight: 0, keyboardHeight: 300, keyRowHeight: 44, focusNormY: 850) == 0)

        // Caret already safely above keyboard + keyRow + 48pt margin -> 0
        // visibleHeight = 800 - 344 = 456, targetY = 456 - 48 = 408
        #expect(computeStageImePanY(canvasHeight: 800, keyboardHeight: 300, keyRowHeight: 44, focusNormY: 300) == 0)
        #expect(computeStageImePanY(canvasHeight: 800, keyboardHeight: 300, keyRowHeight: 44, focusNormY: 500) == 0)

        // Caret in lower half (normY = 750 -> y = 600) shifts to y = 408 => panY = -192
        let panPortrait = computeStageImePanY(canvasHeight: 800, keyboardHeight: 300, keyRowHeight: 44, focusNormY: 750)
        #expect(abs(panPortrait - (-192)) < 0.01)

        // Bottom-most input (normY = 1000 -> y = 800) clamps flush to modifier bar top (-344 -> y = 456)
        let panBottom = computeStageImePanY(canvasHeight: 800, keyboardHeight: 300, keyRowHeight: 44, focusNormY: 1000)
        #expect(abs(panBottom - (-344)) < 0.01)

        // Cramped landscape viewport never pushes caret above top edge (y >= 0)
        let panCramped = computeStageImePanY(canvasHeight: 300, keyboardHeight: 220, keyRowHeight: 40, focusNormY: 900)
        #expect(panCramped < 0)
        let shiftedCrampedY = 0.9 * 300.0 + panCramped
        #expect(shiftedCrampedY >= 0 && shiftedCrampedY <= 40)

        // Verify touch hit-testing and video rendering share exact (scale, panX, panY + imePanY) transform
        let container = CGSize(width: 390, height: 800)
        let videoRect = RemoteDesktopInputGeometry.fittedVideoRect(containerSize: container, videoSize: CGSize(width: 780, height: 1600))
        let combinedTranslation = CGPoint(x: 0, y: panPortrait)
        let renderedPt = RemoteDesktopInputGeometry.mapNormalizedToViewPoint(
            normX: 420,
            normY: 750,
            containerSize: container,
            videoRect: videoRect,
            scale: 1.0,
            translation: combinedTranslation
        )
        let mappedBack = try #require(RemoteDesktopInputGeometry.mapViewPointToNormalized(
            renderedPt,
            containerSize: container,
            videoRect: videoRect,
            scale: 1.0,
            translation: combinedTranslation
        ))
        #expect(abs(mappedBack.normX - 420) < 0.01)
        #expect(abs(mappedBack.normY - 750) < 0.01)
    }

    // MARK: - Store Negotiation & Stage Message Routing

    @Test("OrbisStore negotiates host.desktop.stage.v1 and routes all 4 host.desktop.stage.* messages")
    func storeNegotiationAndMessageRouting() async throws {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }

        // 1. Filtered ready advertising both desktop + stage triggers device.features with host.desktop.stage.v1
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-stage-1",
            "runtimes": [],
            "hostFeatures": ["device.features", hostRemoteDesktopFeature, hostDesktopStageFeature],
            "deviceFeatures": [],
            "dshDesktop": NSNull(),
        ])
        let featureMsg = try #require(transport.sent.last { $0["type"] as? String == "device.features" })
        let declared = featureMsg["features"] as? [String] ?? []
        #expect(declared.contains(hostRemoteDesktopFeature))
        #expect(declared.contains(hostDesktopStageFeature))

        // 2. Confirmed ready unlocks supportsDesktopStage on Store & RemoteDesktopController
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-stage-1",
            "runtimes": [],
            "hostFeatures": ["device.features", hostRemoteDesktopFeature, hostDesktopStageFeature],
            "deviceFeatures": [hostRemoteDesktopFeature, hostDesktopStageFeature],
            "dshDesktop": NSNull(),
        ])
        #expect(store.supportsRemoteDesktop)
        #expect(store.supportsDesktopStage)
        #expect(store.remoteDesktop.supportsDesktopStage)
        #expect(store.remoteDesktop.isStageModeActive)
        // Stage defaults to Direct Touch (.direct) for 1st-tap precision unless user explicitly picked Trackpad
        #expect(store.remoteDesktop.pointerMode == .direct)
        store.remoteDesktop.setPointerMode(.trackpad)
        #expect(store.remoteDesktop.pointerMode == .trackpad)
        store.remoteDesktop.setPointerMode(.direct)

        // Start session and verify stageMode is attached
        store.remoteDesktop.updateStageViewport(width: 390, height: 780, scale: 3)
        #expect(store.remoteDesktop.startSession())
        let sid = try #require(store.remoteDesktop.activeSessionId)
        let startMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.start" })
        #expect(startMsg["stageMode"] as? String == "stage")
        #expect((startMsg["viewportPoints"] as? [String: Any])?["width"] as? Double == 390)

        // 3. Route host.desktop.stage.launcher.state
        await transport.emit([
            "type": "host.desktop.stage.launcher.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": "req-launcher-1",
            "sessionId": sid,
            "windows": [[
                "windowId": "win-42",
                "pid": 888,
                "appName": "Safari",
                "bundleId": "com.apple.Safari",
                "title": "Orbis",
                "bounds": ["x": 0, "y": 24, "width": 780, "height": 1560],
                "isFocused": true,
                "isMinimized": false,
            ]],
            "apps": [[
                "appId": "com.apple.Safari",
                "appName": "Safari",
                "bundleId": "com.apple.Safari",
                "isRunning": true,
                "windowCount": 1,
                "dockIndex": 1,
            ]],
        ])
        #expect(store.remoteDesktop.stageLauncherWindows.map(\.windowId) == ["win-42"])
        #expect(store.remoteDesktop.stageLauncherApps.map(\.appId) == ["com.apple.Safari"])

        // 4. Route host.desktop.stage.event (text_focus, focus_changed, window_closed)
        let resetBefore = store.remoteDesktop.stageTextResetToken
        await transport.emit([
            "type": "host.desktop.stage.event",
            "protocolVersion": orbisProtocolVersion,
            "sessionId": sid,
            "eventKind": "focus_changed",
            "windowId": "win-42",
            "pid": 888,
            "appName": "Safari",
            "bundleId": "com.apple.Safari",
        ])
        #expect(store.remoteDesktop.stageState?.activeWindowId == "win-42")
        #expect(store.remoteDesktop.stageTextResetToken == resetBefore &+ 1)

        await transport.emit([
            "type": "host.desktop.stage.event",
            "protocolVersion": orbisProtocolVersion,
            "sessionId": sid,
            "eventKind": "text_focus",
            "focused": true,
            "caretNormRect": ["x": 100, "y": 700, "width": 2, "height": 20],
        ])
        #expect(store.remoteDesktop.stageTextFocus.focused)
        #expect(store.remoteDesktop.stageTextFocus.caretNormRect?.centerNormY == 710)
        #expect(store.remoteDesktop.stageTapFocusSettlement == nil)

        // ADR-0147: tap-driven settlement increments monotonic seq even on repeated identical taps
        await transport.emit([
            "type": "host.desktop.stage.event",
            "protocolVersion": orbisProtocolVersion,
            "sessionId": sid,
            "eventKind": "text_focus",
            "focused": true,
            "secure": true,
            "tapTriggered": true,
            "tapHitEditable": true,
            "caretNormRect": ["x": 100, "y": 700, "width": 2, "height": 20],
        ])
        #expect(store.remoteDesktop.stageTextFocus.secure)
        #expect(store.remoteDesktop.stageTapFocusSettlement?.seq == 1)
        #expect(store.remoteDesktop.stageTapFocusSettlement?.tapHitEditable == true)
        #expect(store.remoteDesktop.stageTapFocusSettlement?.secure == true)

        await transport.emit([
            "type": "host.desktop.stage.event",
            "protocolVersion": orbisProtocolVersion,
            "sessionId": sid,
            "eventKind": "text_focus",
            "focused": true,
            "secure": true,
            "tapTriggered": true,
            "tapHitEditable": true,
            "caretNormRect": ["x": 100, "y": 700, "width": 2, "height": 20],
        ])
        #expect(store.remoteDesktop.stageTapFocusSettlement?.seq == 2)

        #expect(resolveStageTapKeyboardAction(tapTriggered: false, focused: true, tapHitEditable: true, manualKeyboardOpen: false) == .none)
        #expect(resolveStageTapKeyboardAction(tapTriggered: true, focused: true, tapHitEditable: true, manualKeyboardOpen: false) == .openAuto)
        #expect(resolveStageTapKeyboardAction(tapTriggered: true, focused: true, tapHitEditable: false, manualKeyboardOpen: false) == .none)
        #expect(resolveStageTapKeyboardAction(tapTriggered: true, focused: false, tapHitEditable: false, manualKeyboardOpen: false) == .dismissAuto)
        #expect(resolveStageTapKeyboardAction(tapTriggered: true, focused: false, tapHitEditable: false, manualKeyboardOpen: true) == .none)

        // 5. Route window.action.result & text.commit.result without unknown_message errors
        await transport.emit([
            "type": "host.desktop.stage.window.action.result",
            "protocolVersion": orbisProtocolVersion,
            "requestId": "req-act-1",
            "sessionId": sid,
            "ok": true,
            "action": "focus",
            "windowId": "win-42",
            "pid": 888,
        ])
        await transport.emit([
            "type": "host.desktop.stage.text.commit.result",
            "protocolVersion": orbisProtocolVersion,
            "requestId": "req-txt-1",
            "sessionId": sid,
            "ok": true,
            "insertedUtf16": 4,
            "backspaces": 0,
        ])

        // 6. window_closed clears active window and requests launcher open
        let openTokenBefore = store.remoteDesktop.stageRequestedLauncherOpenToken
        await transport.emit([
            "type": "host.desktop.stage.event",
            "protocolVersion": orbisProtocolVersion,
            "sessionId": sid,
            "eventKind": "window_closed",
            "windowId": "win-42",
        ])
        #expect(store.remoteDesktop.stageLauncherWindows.isEmpty)
        #expect(store.remoteDesktop.stageState?.activeWindowId == nil)
        #expect(store.remoteDesktop.stageRequestedLauncherOpenToken == openTokenBefore &+ 1)

        // 7. Legacy Host without host.desktop.stage.v1 never advertises stage
        let legacyTransport = Transport()
        let legacyStore = OrbisStore(secure: Storage(), transport: legacyTransport, preferences: nil)
        legacyTransport.drain = { [weak legacyStore] in await legacyStore?.waitForPendingEvents() }
        await legacyTransport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-v0136",
            "runtimes": [],
            "hostFeatures": ["device.features", hostRemoteDesktopFeature],
            "deviceFeatures": [],
            "dshDesktop": NSNull(),
        ])
        let legacyFeatureMsg = try #require(legacyTransport.sent.last { $0["type"] as? String == "device.features" })
        let legacyDeclared = legacyFeatureMsg["features"] as? [String] ?? []
        #expect(legacyDeclared.contains(hostRemoteDesktopFeature))
        #expect(!legacyDeclared.contains(hostDesktopStageFeature))

        // 8. Route menu.state, menu.invoke.result, privacy_cover_changed, and Stage virtual-display cursor shape
        await transport.emit([
            "type": "host.desktop.stage.menu.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": "req-menu-top",
            "sessionId": sid,
            "pid": 888,
            "appName": "Finder",
            "items": [
                ["title": "文件", "menuPath": [1], "enabled": true, "hasSubmenu": true],
            ],
        ])
        #expect(store.remoteDesktop.stageMenuTopItems.count == 1)
        #expect(store.remoteDesktop.stageMenuTopItems.first?.title == "文件")

        store.remoteDesktop.setStagePrivacyCover(true)
        #expect(store.remoteDesktop.stagePrivacyCover == true)
        await transport.emit([
            "type": "host.desktop.stage.event",
            "protocolVersion": orbisProtocolVersion,
            "sessionId": sid,
            "eventKind": "privacy_cover_changed",
            "privacyCoverActive": false,
        ])
        #expect(store.remoteDesktop.stagePrivacyCover == false)

        await transport.emit([
            "type": "host.desktop.cursor",
            "protocolVersion": orbisProtocolVersion,
            "sessionId": sid,
            "cursor": [
                "displayId": "virtual-display-99",
                "normX": 420.0,
                "normY": 580.0,
                "visible": true,
                "shape": "ibeam",
            ],
        ])
        #expect(store.remoteDesktop.cursorState?.shape == .ibeam)
    }

    @Test("ADR-0141 Windows Super-Stage: win_idd_virtual_display, multi-touch wire serialization, and vertical snap split")
    func windowsSuperStageParsingTouchAndSnapSplit() async throws {
        let parsed = try #require(parseRemoteDesktopStageState([
            "mode": "stage",
            "backend": "win_idd_virtual_display",
            "activeWindowId": "hwnd-0x1024",
            "activePid": 4320,
            "activeAppName": "Chrome",
            "secondaryWindowId": "hwnd-0x2048",
            "secondaryPid": 5120,
            "secondaryAppName": "Notepad",
            "splitRatio": 0.5,
            "dpiScalePercent": 225,
            "refreshRate": 120,
            "nativeTouch": true,
            "shownArea": ["x": 0.0, "y": 0.0, "width": 1179.0, "height": 2358.0],
        ]))
        #expect(parsed.backend == .winIddVirtualDisplay)
        #expect(parsed.backend.isWindowsSuperStage)
        #expect(parsed.secondaryWindowId == "hwnd-0x2048")
        #expect(parsed.secondaryAppName == "Notepad")
        #expect(parsed.splitRatio == 0.5)
        #expect(parsed.dpiScalePercent == 225)
        #expect(parsed.refreshRate == 120)
        #expect(parsed.nativeTouch == true)

        let snapMsg = buildHostDesktopStageWindowActionMessage(
            requestId: "req-snap-1",
            sessionId: "orbis-desktop:win-1",
            action: .snapSecondary,
            windowId: "hwnd-0x2048",
            pid: 5120,
            appName: "Notepad",
            splitRatio: 0.5
        )
        #expect(snapMsg["action"] as? String == "snap_secondary")
        #expect(snapMsg["windowId"] as? String == "hwnd-0x2048")
        #expect(snapMsg["splitRatio"] as? Double == 0.5)

        let unsnapMsg = buildHostDesktopStageWindowActionMessage(
            requestId: "req-unsnap-1",
            sessionId: "orbis-desktop:win-1",
            action: .unsnapSecondary
        )
        #expect(unsnapMsg["action"] as? String == "unsnap_secondary")

        let touchInput = buildHostDesktopInputMessage(
            sessionId: "orbis-desktop:win-1",
            events: [
                .touch(
                    action: "down",
                    displayId: "sudovda-stage-1",
                    touches: [
                        RemoteDesktopTouchPoint(id: 0, normX: 250.0, normY: 400.0, pressure: 0.65, pointerType: "touch"),
                        RemoteDesktopTouchPoint(id: 1, normX: 750.0, normY: 600.0, pressure: 0.8, tiltX: 12, tiltY: -8, pointerType: "pen"),
                    ]
                ),
            ]
        )
        let wireEvents = try #require(touchInput["events"] as? [[String: Any]])
        #expect(wireEvents.count == 1)
        #expect(wireEvents[0]["kind"] as? String == "touch")
        #expect(wireEvents[0]["action"] as? String == "down")
        #expect(wireEvents[0]["pointerType"] as? String == "pen")
        let wirePoints = try #require(wireEvents[0]["points"] as? [[String: Any]])
        #expect(wirePoints.count == 2)
        #expect(wirePoints[0]["id"] as? Int == 0)
        #expect(wirePoints[0]["pointerType"] == nil)
        #expect(wirePoints[1]["tiltX"] as? Int == 12)
    }

    @Test("RemoteDesktopController preserves Stage Mode on win32 across pre-start state.read and in-flight RTT reads")
    @MainActor
    func controllerPreservesWin32StageModeAcrossReadsAndToggles() throws {
        var sent: [[String: Any]] = []
        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.send = { msg in
            sent.append(msg)
            return true
        }
        desktop.setSupportsDesktopStage(true)
        #expect(desktop.isStageModeActive)

        // Pre-start host.desktop.state.read from win32 (activeSessionId = nil, stage.mode = desktop)
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": 1,
            "requestId": "pre-start-read",
            "platform": "win32",
            "policy": ["enabled": true, "allowInput": true, "mcpMode": "observe"],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "DISPLAY1", "name": "Main", "width": 2560, "height": 1440, "scaleFactor": 1.0, "isPrimary": true]],
            "supportedCodecs": ["h264"],
            "stage": ["mode": "desktop", "backend": "desktop", "activeWindowId": NSNull()],
        ])
        #expect(desktop.isStageModeActive)

        desktop.setScreenMounted(true)
        #expect(desktop.startSession())
        let sid = try #require(desktop.activeSessionId)
        let startMsg = try #require(sent.last { ($0["type"] as? String) == "host.desktop.start" })
        #expect(startMsg["stageMode"] as? String == "stage")

        // Stale RTT read arriving before start ack must not flip Stage back to Desktop
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": 1,
            "requestId": "rtt-stale-1",
            "platform": "win32",
            "policy": ["enabled": true, "allowInput": true, "mcpMode": "observe"],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "DISPLAY1", "name": "Main", "width": 2560, "height": 1440, "scaleFactor": 1.0, "isPrimary": true]],
            "supportedCodecs": ["h264"],
            "activeSessionId": sid,
            "stage": ["mode": "desktop", "backend": "desktop", "activeWindowId": NSNull()],
        ])
        #expect(desktop.isStageModeActive)

        // Start ack with win_idd_virtual_display settles cleanly in Stage mode
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": 1,
            "requestId": startMsg["requestId"] as? String ?? "",
            "platform": "win32",
            "policy": ["enabled": true, "allowInput": true, "mcpMode": "observe"],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "sudovda-stage-1", "name": "Stage", "width": 1179, "height": 2556, "scaleFactor": 2.25, "isPrimary": false]],
            "supportedCodecs": ["h264"],
            "activeSessionId": sid,
            "activeDisplayId": "sudovda-stage-1",
            "stage": [
                "mode": "stage",
                "backend": "win_idd_virtual_display",
                "activeWindowId": "132512",
                "activePid": 12580,
                "activeAppName": "Gemini",
                "refreshRate": 120,
                "nativeTouch": true,
            ],
        ])
        #expect(desktop.isStageModeActive)
        #expect(desktop.supportsNativeStageTouch)
        #expect(desktop.supportsStageSnapSplit)
        desktop.stopSession(sendStop: false)
    }

    @Test("RemoteDesktopController defaults to Stage orientation without landscape spin and auto-upgrades late negotiation")
    @MainActor
    func controllerDefaultsToStageOrientationAndUpgradesLateNegotiation() throws {
        var sent: [[String: Any]] = []
        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.send = { msg in
            sent.append(msg)
            return true
        }
        // Before feature negotiation completes, prefersStageOrientation is already true (no forced landscape spin)
        #expect(desktop.prefersStageOrientation)
        desktop.updateStageViewport(width: 852, height: 393, scale: 3)
        desktop.setScreenMounted(true)
        #expect(desktop.startSession())
        let sid = try #require(desktop.activeSessionId)

        // Late negotiation arrives after startSession -> automatically sends configure(stageMode: .stage)
        desktop.setSupportsDesktopStage(true)
        #expect(desktop.isStageModeActive)
        #expect(desktop.prefersStageOrientation)
        let upgradeMsg = try #require(sent.last {
            ($0["type"] as? String) == "host.desktop.configure" && ($0["stageMode"] as? String) == "stage"
        })
        #expect(upgradeMsg["sessionId"] as? String == sid)
        desktop.exitScreen()
    }

    @Test("Stage Dock customization pins, unpins, hides/restores host dock apps, and persists per host")
    func stageDockCustomizationAndPersistence() throws {
        let finder = StageLauncherApp(appId: "com.apple.finder", appName: "Finder", bundleId: "com.apple.finder", pid: 101, isRunning: true, windowCount: 1, dockIndex: 0, pinyinFull: nil, pinyinInitials: nil, iconPngBase64: nil)
        let safari = StageLauncherApp(appId: "com.apple.Safari", appName: "Safari", bundleId: "com.apple.Safari", pid: 102, isRunning: true, windowCount: 1, dockIndex: 1, pinyinFull: nil, pinyinInitials: nil, iconPngBase64: nil)
        let wechat = StageLauncherApp(appId: "com.tencent.xinWeChat", appName: "WeChat", bundleId: "com.tencent.xinWeChat", pid: nil, isRunning: false, windowCount: 0, dockIndex: nil, pinyinFull: nil, pinyinInitials: nil, iconPngBase64: nil)
        let cursor = StageLauncherApp(appId: "com.todesktop.cursor", appName: "Cursor", bundleId: "com.todesktop.cursor", pid: nil, isRunning: false, windowCount: 0, dockIndex: nil, pinyinFull: nil, pinyinInitials: nil, iconPngBase64: nil)
        let allApps = [finder, safari, wechat, cursor]

        // Default: host dock apps only
        #expect(stageDockApps(from: allApps).map(\.appId) == ["com.apple.finder", "com.apple.Safari"])
        #expect(isAppInStageDock(finder))
        #expect(!isAppInStageDock(wechat))

        // Pin WeChat & Cursor from All Apps
        let (s1, added1) = toggleStageDockApp(wechat, custom: StageDockCustomState())
        #expect(added1)
        let (s2, added2) = toggleStageDockApp(cursor, custom: s1)
        #expect(added2)
        #expect(stageDockApps(from: allApps, custom: s2).map(\.appId) == [
            "com.apple.finder", "com.apple.Safari", "com.tencent.xinWeChat", "com.todesktop.cursor",
        ])

        // Hide host-docked Safari
        let (s3, added3) = toggleStageDockApp(safari, custom: s2)
        #expect(!added3)
        #expect(!isAppInStageDock(safari, custom: s3))
        #expect(stageDockApps(from: allApps, custom: s3).map(\.appId) == [
            "com.apple.finder", "com.tencent.xinWeChat", "com.todesktop.cursor",
        ])

        // Restore Safari -> back in original host dock order
        let (s4, added4) = toggleStageDockApp(safari, custom: s3)
        #expect(added4)
        #expect(isAppInStageDock(safari, custom: s4))
        #expect(stageDockApps(from: allApps, custom: s4).map(\.appId) == [
            "com.apple.finder", "com.apple.Safari", "com.tencent.xinWeChat", "com.todesktop.cursor",
        ])

        // Unpin WeChat
        let (s5, added5) = toggleStageDockApp(wechat, custom: s4)
        #expect(!added5)
        #expect(!isAppInStageDock(wechat, custom: s5))
        #expect(stageDockApps(from: allApps, custom: s5).map(\.appId) == [
            "com.apple.finder", "com.apple.Safari", "com.todesktop.cursor",
        ])

        // Per-host UserDefaults persistence & reset
        let suiteName = "orbis.test.stage.dock.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        StageDockStore.save(s3, hostId: "host-mac-1", defaults: defaults)
        #expect(StageDockStore.load(hostId: "host-mac-1", defaults: defaults) == s3)
        #expect(StageDockStore.load(hostId: "host-win-2", defaults: defaults) == StageDockCustomState())

        let resetState = StageDockStore.reset(hostId: "host-mac-1", defaults: defaults)
        #expect(resetState == StageDockCustomState())
        #expect(StageDockStore.load(hostId: "host-mac-1", defaults: defaults) == StageDockCustomState())
    }

    @Test("Tactile Porcelain radial dial on [⌨] resolves bounded sectors, clamped center, and strict outside cancel")
    func polarRadialDialHitTestingAndClamping() {
        let dead = resolveStageRadialFanHit(dxPt: 0, dyPt: -22, isLandscape: false)
        #expect(dead.inDeadZone)
        #expect(!dead.isOutside)
        #expect(dead.action == nil)

        func polarHit(_ deg: CGFloat, _ radius: CGFloat, landscape: Bool) -> StageRadialFanHit {
            let rad = Double(deg) * Double.pi / 180.0
            return resolveStageRadialFanHit(
                dxPt: CGFloat(cos(rad)) * radius,
                dyPt: CGFloat(sin(rad)) * radius,
                isLandscape: landscape
            )
        }

        // Portrait upward 5 inner wedges + outer 2nd-ring crown
        #expect(polarHit(-150, 78, landscape: false).action == .undo)
        #expect(polarHit(-120, 78, landscape: false).action == .copySync)
        #expect(polarHit(-90, 78, landscape: false).action == .paste)
        #expect(polarHit(-60, 78, landscape: false).action == .rightClick)
        #expect(polarHit(-30, 78, landscape: false).action == .middleClick)
        #expect(polarHit(-90, 150, landscape: false).action == .pasteFromPhone)

        // Moving past outer arc strictly cancels (no ray-line extension!)
        let pastUndo = polarHit(-150, 138, landscape: false)
        #expect(pastUndo.action == nil)
        #expect(pastUndo.isOutside)
        let pastCrown = polarHit(-90, 188, landscape: false)
        #expect(pastCrown.action == nil)
        #expect(pastCrown.isOutside)
        #expect(polarHit(90, 80, landscape: false).action == nil)

        // Landscape leftward 5 wedges + outer crown + outside cancel
        #expect(polarHit(240, 78, landscape: true).action == .undo)
        #expect(polarHit(210, 78, landscape: true).action == .copySync)
        #expect(polarHit(180, 78, landscape: true).action == .paste)
        #expect(polarHit(150, 78, landscape: true).action == .rightClick)
        #expect(polarHit(120, 78, landscape: true).action == .middleClick)
        #expect(polarHit(180, 150, landscape: true).action == .pasteFromPhone)
        #expect(polarHit(240, 138, landscape: true).action == nil)
        #expect(polarHit(180, 188, landscape: true).action == nil)
        #expect(polarHit(0, 80, landscape: true).action == nil)

        let clamped = clampStageRadialFanCenter(
            anchor: CGPoint(x: 290, y: 768),
            viewportSize: CGSize(width: 360, height: 780),
            isLandscape: false
        )
        #expect(abs(clamped.x - 220) < 0.01)
        #expect(abs(clamped.y - 738) < 0.01)
        let touchHit = resolveStageRadialFanTouchHit(
            anchor: CGPoint(x: 290, y: 768),
            fingerPoint: CGPoint(x: clamped.x, y: clamped.y - 78),
            viewportSize: CGSize(width: 360, height: 780),
            isLandscape: false
        )
        #expect(touchHit.action == .paste)
    }

    @Test("Desktop notifications feature negotiation, bidirectional Settings toggle sync, push delivery, and tap target")
    func desktopNotificationsNegotiationToggleSyncAndDelivery() async throws {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }

        // 1. Host advertising host.desktop.notifications.v1 triggers device.features negotiation
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-notif-1",
            "runtimes": [],
            "hostFeatures": ["device.features", hostRemoteDesktopFeature, hostDesktopNotificationsFeature],
            "deviceFeatures": [],
            "dshDesktop": NSNull(),
        ])
        let featureMsg = try #require(transport.sent.last { $0["type"] as? String == "device.features" })
        let declared = featureMsg["features"] as? [String] ?? []
        #expect(declared.contains(hostRemoteDesktopFeature))
        #expect(declared.contains(hostDesktopNotificationsFeature))

        // 2. Confirmed device.ready unlocks supportsDesktopNotifications
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-notif-1",
            "runtimes": [],
            "hostFeatures": ["device.features", hostRemoteDesktopFeature, hostDesktopNotificationsFeature],
            "deviceFeatures": [hostRemoteDesktopFeature, hostDesktopNotificationsFeature],
            "dshDesktop": NSNull(),
        ])
        #expect(store.supportsRemoteDesktop)
        #expect(store.supportsDesktopNotifications)
        #expect(store.remoteDesktop.supportsDesktopNotifications)
        #expect(store.remoteDesktop.desktopNotificationsEnabled)

        // 3. Toggle OFF and back ON from iOS Settings sends host.desktop.notifications.set
        #expect(store.remoteDesktop.setDesktopNotificationsEnabled(false))
        #expect(!store.remoteDesktop.desktopNotificationsEnabled)
        let offMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.notifications.set" })
        #expect(offMsg["enabled"] as? Bool == false)

        #expect(store.remoteDesktop.setDesktopNotificationsEnabled(true))
        #expect(store.remoteDesktop.desktopNotificationsEnabled)
        let setMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.notifications.set" })
        #expect(setMsg["enabled"] as? Bool == true)

        // 4. Inbound host.desktop.notification parses & routes cleanly
        await transport.emit([
            "type": "host.desktop.notification",
            "protocolVersion": orbisProtocolVersion,
            "notificationId": "mac-nc:uuid-88",
            "appName": "飞书",
            "bundleId": "com.electron.lark",
            "title": "Stage Core",
            "subtitle": "通知测试",
            "body": "电脑通知已推送到 iPhone",
            "createdAt": 1_798_372_700_000,
        ])
        #expect(store.remoteDesktop.lastDesktopNotification?.notificationId == "mac-nc:uuid-88")
        #expect(store.remoteDesktop.lastDesktopNotification?.appName == "飞书")
        #expect(store.remoteDesktop.lastDesktopNotification?.body == "电脑通知已推送到 iPhone")

        // 5. Desktop Host toggling OFF syncs iOS switch back to false via host.desktop.state
        await transport.emit([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "policy": [
                "enabled": true,
                "allowInput": true,
                "mcpMode": "full_control",
                "forwardNotifications": false,
            ],
            "permissions": [
                "screenRecording": "granted",
                "accessibility": "granted",
            ],
            "displays": [],
            "supportedCodecs": ["h264"],
            "activeSessionId": NSNull(),
            "activeDisplayId": NSNull(),
            "activeCodec": NSNull(),
        ])
        #expect(!store.remoteDesktop.desktopNotificationsEnabled)

        // 6. Tapping a local desktop notification banner produces an openRemoteDesktop target
        let target = try #require(PushNotificationOpenTarget([
            "orbis": [
                "v": 1,
                "category": "desktop-notification",
                "hostId": "host-mac-1",
                "pairingKey": "pk-123",
            ],
        ]))
        #expect(target.hostId == "host-mac-1")
        #expect(target.openRemoteDesktop)
    }

    @Test("Copy syncs remote selection back to phone clipboard, and phone paste waits for write ACK")
    @MainActor
    func copySelectionSyncsToPhoneAndPhonePasteWaitsForAck() {
        let controller = RemoteDesktopController()
        var sent: [[String: Any]] = []
        var phoneClipboard = "initial-phone"
        controller.send = { msg in
            sent.append(msg)
            return true
        }
        controller.isReady = { true }
        controller.readSystemClipboard = { phoneClipboard }
        controller.writeSystemClipboard = { next in phoneClipboard = next }
        controller.setSupportsDesktopStage(true)
        #expect(controller.startSession())
        let sid = controller.activeSessionId ?? ""
        controller.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "activeSessionId": sid,
            "controlEnabled": true,
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [],
        ])

        sent.removeAll()
        #expect(controller.copySelectionAndSyncClipboard(delayMs: 0))
        #expect(sent.contains { ($0["type"] as? String) == "host.desktop.input" })
        let readMsg = sent.first {
            ($0["type"] as? String) == "host.desktop.clipboard" && ($0["action"] as? String) == "read"
        }
        #expect(readMsg != nil)
        if let reqId = readMsg?["requestId"] as? String {
            controller.consumeClipboardResult([
                "type": "host.desktop.clipboard.result",
                "protocolVersion": orbisProtocolVersion,
                "requestId": reqId,
                "sessionId": sid,
                "ok": true,
                "text": "copied-from-mac",
            ])
        }
        #expect(phoneClipboard == "copied-from-mac")

        // Phone paste writes clipboard first and only sends Cmd+V upon ok result
        phoneClipboard = "paste-me-from-iphone"
        sent.removeAll()
        #expect(controller.writeHostClipboardFromSystemAndPaste())
        #expect(sent.count == 1)
        #expect((sent.first?["action"] as? String) == "write")
        #expect((sent.first?["text"] as? String) == "paste-me-from-iphone")
        if let writeReqId = sent.first?["requestId"] as? String {
            controller.consumeClipboardResult([
                "type": "host.desktop.clipboard.result",
                "protocolVersion": orbisProtocolVersion,
                "requestId": writeReqId,
                "sessionId": sid,
                "ok": true,
            ])
        }
        #expect(sent.contains { ($0["type"] as? String) == "host.desktop.input" })

        // Stage multiline / trailing-newline IME clipboard commit routes via Host Pasteboard + Cmd+V (zero bare Enter)
        sent.removeAll()
        controller.sendStageTextCommit(text: "ls -la\n")
        #expect(sent.count == 1)
        #expect((sent.first?["type"] as? String) == "host.desktop.clipboard")
        #expect((sent.first?["action"] as? String) == "write")
        #expect((sent.first?["text"] as? String) == "ls -la\n")
        if let stagePasteReqId = sent.first?["requestId"] as? String {
            controller.consumeClipboardResult([
                "type": "host.desktop.clipboard.result",
                "protocolVersion": orbisProtocolVersion,
                "requestId": stagePasteReqId,
                "sessionId": sid,
                "ok": true,
            ])
        }
        let cmdVMsg = sent.last { ($0["type"] as? String) == "host.desktop.input" }
        let cmdVEv = (cmdVMsg?["events"] as? [[String: Any]])?.first
        #expect(cmdVEv?["key"] as? String == "v")
        #expect(cmdVEv?["modifiers"] as? [String] == ["meta"])
    }

    @Test("Background-running apps filter excludes OS shells, supports Pinyin query, and quitStageApp terminates optimistically")
    @MainActor
    func backgroundRunningAppsAndQuitStageAppFlow() throws {
        let finder = StageLauncherApp(
            appId: "com.apple.finder",
            appName: "访达",
            bundleId: "com.apple.finder",
            pid: 301,
            isRunning: true,
            windowCount: 0,
            dockIndex: 0,
            pinyinFull: "fangda",
            pinyinInitials: "fd",
            iconPngBase64: nil
        )
        let explorer = StageLauncherApp(
            appId: "C:\\Windows\\explorer.exe",
            appName: "File Explorer",
            bundleId: "C:\\Windows\\explorer.exe",
            pid: 302,
            isRunning: true,
            windowCount: 0,
            dockIndex: 1,
            pinyinFull: nil,
            pinyinInitials: nil,
            iconPngBase64: nil
        )
        let qqTray = StageLauncherApp(
            appId: "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
            appName: "QQ",
            bundleId: "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
            pid: 4100,
            isRunning: true,
            windowCount: 0,
            dockIndex: 2,
            pinyinFull: "qq",
            pinyinInitials: "qq",
            iconPngBase64: nil
        )
        let clashTray = StageLauncherApp(
            appId: "D:\\ClashVerge\\clash-verge.exe",
            appName: "Clash Verge",
            bundleId: "D:\\ClashVerge\\clash-verge.exe",
            pid: 5200,
            isRunning: true,
            windowCount: 0,
            dockIndex: nil,
            pinyinFull: "clash verge",
            pinyinInitials: "cv",
            iconPngBase64: nil
        )
        let safariWindowed = StageLauncherApp(
            appId: "com.apple.Safari",
            appName: "Safari",
            bundleId: "com.apple.Safari",
            pid: 6100,
            isRunning: true,
            windowCount: 1,
            dockIndex: 3,
            pinyinFull: "safari",
            pinyinInitials: "safari",
            iconPngBase64: nil
        )
        let safariWin = StageLauncherWindow(
            windowId: "w-safari-1",
            pid: 6100,
            appName: "Safari",
            bundleId: "com.apple.Safari",
            title: "Orbis Stage",
            displayId: "1",
            bounds: RemoteDesktopStageRect(x: 0, y: 0, width: 900, height: 700),
            isFocused: true,
            isMinimized: false,
            isHidden: false,
            pinyinFull: nil,
            pinyinInitials: nil,
            iconPngBase64: nil,
            thumbnailJpegBase64: nil
        )

        #expect(isStageProtectedShellApp(bundleId: "com.apple.finder", appId: nil, appName: "访达"))
        #expect(isStageProtectedShellApp(bundleId: "C:\\Windows\\explorer.exe", appId: nil, appName: "File Explorer"))
        #expect(isStageProtectedShellApp(bundleId: "com.orbis.host", appId: nil, appName: "OrbisHost"))
        #expect(!isStageProtectedShellApp(bundleId: qqTray.bundleId, appId: qqTray.appId, appName: qqTray.appName))

        let allApps = [finder, explorer, qqTray, clashTray, safariWindowed]
        let bgAll = stageBackgroundRunningApps(from: allApps, windows: [safariWin])
        #expect(bgAll.map(\.appName) == ["QQ", "Clash Verge"])
        #expect(stageBackgroundRunningApps(from: allApps, windows: [safariWin], query: "cv").map(\.appName) == ["Clash Verge"])

        // Unified All Apps ordering surfaces background-running tray apps first, then other running apps, then idle apps
        let idleApp = StageLauncherApp(
            appId: "com.apple.Notes",
            appName: "Notes",
            bundleId: "com.apple.Notes",
            pid: nil,
            isRunning: false,
            windowCount: 0,
            dockIndex: nil,
            pinyinFull: nil,
            pinyinInitials: nil,
            iconPngBase64: nil
        )
        let displayOrdered = stageAllAppsForDisplay(
            from: [idleApp, safariWindowed, qqTray, clashTray],
            windows: [safariWin]
        )
        #expect(displayOrdered.map(\.appName) == ["QQ", "Clash Verge", "Safari", "Notes"])
        #expect(
            stageAllAppsForDisplay(
                from: [idleApp, safariWindowed, qqTray, clashTray],
                windows: [safariWin],
                query: "cv"
            ).map(\.appName) == ["Clash Verge"]
        )
        // Compact QuickPeek height keeps safe margins without leaking below-the-fold sections
        #expect(computeStageLauncherPeekHeightPt(hasWindows: true, showDock: true, isWideCard: false, bottomSafeInsetPt: 0) == 286)
        #expect(computeStageLauncherPeekHeightPt(hasWindows: true, showDock: true, isWideCard: false, bottomSafeInsetPt: 34) == 304)
        #expect(computeStageLauncherPeekHeightPt(hasWindows: false, showDock: true, isWideCard: false, bottomSafeInsetPt: 0) == 256)

        // Legacy macOS drop-shadow framing trim: trims symmetrical white/gray halo, leaves flush/white/asymmetric images untouched
        let trimShadowed = computeStageThumbnailTrimInsets(width: 120, height: 200) { x, y in
            if x < 10 || x >= 110 || y < 6 || y >= 186 { return 0xFFFFFF }
            if x < 14 || x >= 106 || y < 10 || y >= 180 { return 0xCCCCCC }
            return 0x181A1F
        }
        #expect(trimShadowed == StageThumbnailTrimInsets(left: 15, top: 11, right: 15, bottom: 21))
        #expect(computeStageThumbnailTrimInsets(width: 120, height: 200) { _, _ in 0x181A1F }.isEmpty)
        #expect(computeStageThumbnailTrimInsets(width: 120, height: 200) { _, _ in 0xFFFFFF }.isEmpty)
        #expect(computeStageThumbnailTrimInsets(width: 120, height: 200) { x, _ in x < 12 ? 0xFFFFFF : 0x181A1F }.isEmpty)

        // Verify quitStageApp refuses protected OS shells and optimistically clears running user apps + windows
        var sent: [[String: Any]] = []
        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.send = { msg in
            sent.append(msg)
            return true
        }
        desktop.setSupportsDesktopStage(true)
        #expect(desktop.startSession())
        let sid = try #require(desktop.activeSessionId)

        desktop.consumeStageLauncherState([
            "type": "host.desktop.stage.launcher.state",
            "requestId": "req-bg-list",
            "sessionId": sid,
            "windows": [
                [
                    "windowId": "w-safari-1",
                    "pid": 6100,
                    "appName": "Safari",
                    "bundleId": "com.apple.Safari",
                    "title": "Orbis Stage",
                    "bounds": ["x": 0, "y": 0, "width": 900, "height": 700],
                    "isFocused": true,
                    "isMinimized": false,
                ],
            ],
            "apps": [
                [
                    "appId": "com.apple.finder",
                    "appName": "访达",
                    "bundleId": "com.apple.finder",
                    "pid": 301,
                    "isRunning": true,
                    "windowCount": 0,
                    "dockIndex": 0,
                ],
                [
                    "appId": "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
                    "appName": "QQ",
                    "bundleId": "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
                    "pid": 4100,
                    "isRunning": true,
                    "windowCount": 0,
                    "dockIndex": 2,
                ],
                [
                    "appId": "com.apple.Safari",
                    "appName": "Safari",
                    "bundleId": "com.apple.Safari",
                    "pid": 6100,
                    "isRunning": true,
                    "windowCount": 1,
                    "dockIndex": 3,
                ],
            ],
        ])

        sent.removeAll()
        #expect(!desktop.quitStageApp(pid: 301, bundleId: "com.apple.finder", appId: "com.apple.finder", appName: "访达"))
        #expect(sent.isEmpty)

        #expect(desktop.quitStageApp(
            pid: 4100,
            bundleId: "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
            appId: "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
            appName: "QQ"
        ))
        let quitWire = try #require(sent.last)
        #expect(quitWire["type"] as? String == "host.desktop.stage.window.action")
        #expect(quitWire["action"] as? String == "quit_app")
        #expect(quitWire["pid"] as? Int == 4100)
        #expect(desktop.stageLauncherApps.first { $0.appName == "QQ" }?.isRunning == false)

        desktop.consumeStageWindowActionResult([
            "type": "host.desktop.stage.window.action.result",
            "requestId": quitWire["requestId"] as? String ?? "",
            "sessionId": sid,
            "ok": true,
            "action": "quit_app",
            "pid": 4100,
        ])
        #expect(desktop.stageNotice?.contains("QQ") == true)
        desktop.stopSession(sendStop: false)
    }

    @Test("Desktop Mode privacy cover toggles cleanly, survives Stage <-> Desktop switches and reconnects, and resets on break-glass")
    @MainActor
    func desktopModePrivacyCoverLifecycle() throws {
        var sent: [[String: Any]] = []
        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.send = { msg in
            sent.append(msg)
            return true
        }
        desktop.setSupportsDesktopStage(true)
        desktop.setScreenMounted(true)
        #expect(desktop.startSession())
        let sid = try #require(desktop.activeSessionId)

        // Switch to classic Desktop Mode and toggle privacy cover ON
        desktop.setStageMode(.desktop)
        let toDeskReq = try #require(sent.last { ($0["type"] as? String) == "host.desktop.configure" })
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": toDeskReq["requestId"] as? String ?? "",
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "1", "name": "Main", "width": 1920, "height": 1080, "isPrimary": true]],
            "activeSessionId": sid,
            "stage": ["mode": "desktop", "backend": "desktop", "activeWindowId": NSNull()],
        ])
        #expect(!desktop.isStageModeActive)

        sent.removeAll()
        desktop.setStagePrivacyCover(true)
        #expect(desktop.stagePrivacyCover == true)
        let privacyCfg = try #require(sent.last { ($0["type"] as? String) == "host.desktop.configure" })
        #expect(privacyCfg["privacyCover"] as? Bool == true)

        // In-flight stale state snapshot without matching requestId must NOT flicker toggle back to false
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": "stale-telemetry-1",
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "1", "name": "Main", "width": 1920, "height": 1080, "isPrimary": true]],
            "activeSessionId": sid,
            "stage": ["mode": "desktop", "backend": "desktop", "activeWindowId": NSNull()],
        ])
        #expect(desktop.stagePrivacyCover == true)

        // Authoritative configure ack confirms privacyCoverActive = true in Desktop Mode
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": privacyCfg["requestId"] as? String ?? "",
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "1", "name": "Main", "width": 1920, "height": 1080, "isPrimary": true]],
            "activeSessionId": sid,
            "stage": [
                "mode": "desktop",
                "backend": "desktop",
                "activeWindowId": NSNull(),
                "privacyCoverActive": true,
            ],
        ])
        #expect(desktop.stagePrivacyCover == true)

        // Switching Desktop -> Stage -> Desktop preserves privacyCover = true
        desktop.setStageMode(.stage)
        #expect(desktop.stagePrivacyCover == true)
        let toStageMsg = try #require(sent.last { ($0["type"] as? String) == "host.desktop.configure" })
        #expect(toStageMsg["privacyCover"] as? Bool == true)
        desktop.setStageMode(.desktop)
        #expect(desktop.stagePrivacyCover == true)

        // Reconnect in Desktop Mode forwards privacyCover = true on host.desktop.start
        sent.removeAll()
        desktop.handleDisconnect()
        desktop.handleConnectionNegotiated()
        let restartMsg = try #require(sent.last { ($0["type"] as? String) == "host.desktop.start" })
        #expect(restartMsg["privacyCover"] as? Bool == true)
        let newSid = try #require(desktop.activeSessionId)

        // Local physical double-Esc break-glass resets Desktop Mode privacy cover and surfaces notice
        desktop.consumeStageEvent([
            "type": "host.desktop.stage.event",
            "sessionId": newSid,
            "eventKind": "privacy_cover_changed",
            "privacyCoverActive": false,
        ])
        #expect(desktop.stagePrivacyCover == false)
        #expect(desktop.stageNotice == L10n.tr("隐私黑屏已在电脑端解除"))
        desktop.exitScreen()
    }

    @Test("Single-surface launcher kinematics track 1:1 linearly and resolve 3 detents cleanly")
    func launcherPullKinematicsAndMorphContinuity() {
        let peekPt: CGFloat = 368
        let fullPt: CGFloat = 812
        let stepV: CGFloat = 340
        let fastV: CGFloat = 1350
        let minPull: CGFloat = 18

        // 1:1 linear tracking across [0, fullPt] with gentle bounded rubber-band above fullPt
        #expect(clampStageSheetHeight(unclampedHeightPt: -20, fullPt: fullPt) == 0)
        #expect(clampStageSheetHeight(unclampedHeightPt: 0, fullPt: fullPt) == 0)
        #expect(clampStageSheetHeight(unclampedHeightPt: 180, fullPt: fullPt) == 180)
        #expect(clampStageSheetHeight(unclampedHeightPt: peekPt, fullPt: fullPt) == peekPt)
        #expect(clampStageSheetHeight(unclampedHeightPt: fullPt, fullPt: fullPt) == fullPt)
        let overH = clampStageSheetHeight(unclampedHeightPt: fullPt + 240, fullPt: fullPt)
        #expect(overH > fullPt && overH <= fullPt + 28.5)

        // Monotonic backdrop scrim alpha
        #expect(abs(computeStageLauncherScrimAlpha(heightPt: 0, peekPt: peekPt, fullPt: fullPt) - 0) < 0.001)
        #expect(abs(computeStageLauncherScrimAlpha(heightPt: peekPt, peekPt: peekPt, fullPt: fullPt) - 0.28) < 0.001)
        #expect(abs(computeStageLauncherScrimAlpha(heightPt: fullPt, peekPt: peekPt, fullPt: fullPt) - 0.42) < 0.001)

        // Detent resolution across slow drag, reversal, step flick, and fast fling
        #expect(
            resolveStageLauncherDetent(
                heightPt: 60, velocityUpPtPerSec: 0, peekPt: peekPt, fullPt: fullPt,
                origin: .closed, stepFlingVelocityPtPerSec: stepV, fastFlingVelocityPtPerSec: fastV, minFlingPullPt: minPull
            ) == .closed
        )
        #expect(
            resolveStageLauncherDetent(
                heightPt: 180, velocityUpPtPerSec: 0, peekPt: peekPt, fullPt: fullPt,
                origin: .closed, stepFlingVelocityPtPerSec: stepV, fastFlingVelocityPtPerSec: fastV, minFlingPullPt: minPull
            ) == .quickPeek
        )
        #expect(
            resolveStageLauncherDetent(
                heightPt: 640, velocityUpPtPerSec: 0, peekPt: peekPt, fullPt: fullPt,
                origin: .closed, stepFlingVelocityPtPerSec: stepV, fastFlingVelocityPtPerSec: fastV, minFlingPullPt: minPull
            ) == .full
        )
        #expect(
            resolveStageLauncherDetent(
                heightPt: 40, velocityUpPtPerSec: 520, peekPt: peekPt, fullPt: fullPt,
                origin: .closed, stepFlingVelocityPtPerSec: stepV, fastFlingVelocityPtPerSec: fastV, minFlingPullPt: minPull
            ) == .quickPeek
        )
        #expect(
            resolveStageLauncherDetent(
                heightPt: 40, velocityUpPtPerSec: 1500, peekPt: peekPt, fullPt: fullPt,
                origin: .closed, stepFlingVelocityPtPerSec: stepV, fastFlingVelocityPtPerSec: fastV, minFlingPullPt: minPull
            ) == .full
        )
        #expect(
            resolveStageLauncherDetent(
                heightPt: peekPt + 24, velocityUpPtPerSec: 460, peekPt: peekPt, fullPt: fullPt,
                origin: .quickPeek, stepFlingVelocityPtPerSec: stepV, fastFlingVelocityPtPerSec: fastV, minFlingPullPt: minPull
            ) == .full
        )
        #expect(
            resolveStageLauncherDetent(
                heightPt: fullPt - 40, velocityUpPtPerSec: -500, peekPt: peekPt, fullPt: fullPt,
                origin: .full, stepFlingVelocityPtPerSec: stepV, fastFlingVelocityPtPerSec: fastV, minFlingPullPt: minPull
            ) == .quickPeek
        )
        #expect(
            resolveStageLauncherDetent(
                heightPt: fullPt - 40, velocityUpPtPerSec: -1600, peekPt: peekPt, fullPt: fullPt,
                origin: .full, stepFlingVelocityPtPerSec: stepV, fastFlingVelocityPtPerSec: fastV, minFlingPullPt: minPull
            ) == .closed
        )
    }

    @Test("Active Stage window document/folder path parses, updates on title/folder navigation, and clears on non-document focus or close")
    @MainActor
    func activeStageDocumentPathLifecycle() throws {
        #expect(stageActiveDocumentDisplayName(nil) == nil)
        #expect(stageActiveDocumentDisplayName("   ") == nil)
        #expect(stageActiveDocumentDisplayName("/") == "/")
        #expect(stageActiveDocumentDisplayName("d:/") == "D:\\")
        #expect(stageActiveDocumentDisplayName("/Users/demo/Desktop/report.pdf") == "report.pdf")
        #expect(stageActiveDocumentDisplayName("/Users/demo/Downloads/") == "Downloads")
        #expect(stageActiveDocumentDisplayName("C:\\Projects\\Orbis\\spec.docx") == "spec.docx")

        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.send = { _ in true }
        desktop.setSupportsDesktopStage(true)
        #expect(desktop.startSession())
        let sid = try #require(desktop.activeSessionId)

        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "activeSessionId": sid,
            "policy": ["enabled": true, "allowInput": true, "mcpMode": "observe"],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "1", "name": "Built-in", "width": 1512, "height": 982, "scaleFactor": 2.0, "isPrimary": true]],
            "supportedCodecs": ["h264"],
            "stage": [
                "mode": "stage",
                "backend": "cg_virtual_display",
                "activeWindowId": "w-preview-1",
                "activePid": 701,
                "activeAppName": "Preview",
                "activeBundleId": "com.apple.Preview",
                "activeDocumentPath": "/Users/demo/Documents/architecture.pdf",
            ],
        ])
        #expect(desktop.currentStageDocumentPath == "/Users/demo/Documents/architecture.pdf")

        // Document-only layout_updated (e.g. Finder navigating to subfolder without window resize)
        desktop.consumeStageEvent([
            "type": "host.desktop.stage.event",
            "sessionId": sid,
            "eventKind": "layout_updated",
            "windowId": "w-preview-1",
            "activeDocumentPath": "/Users/demo/Documents/v23-notes.md",
        ])
        #expect(desktop.currentStageDocumentPath == "/Users/demo/Documents/v23-notes.md")

        // focus_changed to a non-document window explicitly clears activeDocumentPath via NSNull
        desktop.consumeStageEvent([
            "type": "host.desktop.stage.event",
            "sessionId": sid,
            "eventKind": "focus_changed",
            "windowId": "w-safari-2",
            "pid": 802,
            "appName": "Safari",
            "bundleId": "com.apple.Safari",
            "activeDocumentPath": NSNull(),
        ])
        #expect(desktop.currentStageDocumentPath == nil)

        // focus_changed to Finder folder sets directory path, then window_closed clears it
        desktop.consumeStageEvent([
            "type": "host.desktop.stage.event",
            "sessionId": sid,
            "eventKind": "focus_changed",
            "windowId": "w-finder-3",
            "pid": 301,
            "appName": "Finder",
            "bundleId": "com.apple.finder",
            "activeDocumentPath": "/Users/demo/Desktop",
        ])
        #expect(desktop.currentStageDocumentPath == "/Users/demo/Desktop")

        desktop.consumeStageEvent([
            "type": "host.desktop.stage.event",
            "sessionId": sid,
            "eventKind": "window_closed",
            "windowId": "w-finder-3",
        ])
        #expect(desktop.currentStageDocumentPath == nil)
        desktop.stopSession(sendStop: false)
    }

    @Test("Multi-device & iPhone Duo Stage layout adapts across Closed outer, Partially Open tabletop/book folds, Open inner, and iPad")
    func multiDeviceFoldableAndTabletStageLayout() {
        // 1. Standard iPhone Portrait (393x852): full-width bottom bar, 4-col launcher
        let phonePort = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 393, height: 852),
            safeInsets: StageSafeEdgeInsets(top: 59, leading: 0, bottom: 34, trailing: 0)
        )
        #expect(phonePort.chromeMode == .bottomBar)
        #expect(!phonePort.isLargeFormat)
        #expect(phonePort.bottomBarMaxWidthPt == nil)
        #expect(!phonePort.showBottomBarPointerToggle)
        #expect(phonePort.launcherGridColumns == 4)
        #expect(phonePort.launcherCardMaxWidthPt == nil)

        // 2. iPhone Duo Closed — Outer Portrait (466x678) with 88pt vertical system bar & outer corner camera occlusion:
        //    Mounts controls into Duo's genuine right-hand vertical system `.toolbar` with zero bottom bar!
        let duoOuterPort = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 466, height: 678),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 88),
            occlusionFrames: [CGRect(x: 414, y: 12, width: 40, height: 44)],
            systemVerticalBarEdge: .trailing
        )
        #expect(duoOuterPort.chromeMode == .systemVerticalToolbar(.trailing))
        #expect(!duoOuterPort.canToggleHalfScreenDeck)
        #expect(duoOuterPort.compactBottomBar)
        #expect(duoOuterPort.effectiveSafeInsets.trailing >= 88)
        #expect(duoOuterPort.launcherGridColumns == 4)

        // 3. iPhone Duo Closed — Outer Landscape (678x466): uses native Duo vertical system toolbar + supports 1-tap Half-Screen Keyboard Deck
        let duoOuterLand = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 678, height: 466),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 16, trailing: 88),
            occlusionFrames: [CGRect(x: 618, y: 392, width: 48, height: 48)],
            systemVerticalBarEdge: .trailing
        )
        #expect(duoOuterLand.chromeMode == .systemVerticalToolbar(.trailing))
        #expect(duoOuterLand.canToggleHalfScreenDeck)
        #expect(duoOuterLand.effectiveSafeInsets.trailing >= 88)

        let duoOuterLandHalfDeck = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 678, height: 466),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 16, trailing: 88),
            occlusionFrames: [CGRect(x: 618, y: 392, width: 48, height: 48)],
            systemVerticalBarEdge: .trailing,
            manualHalfScreenDeck: true
        )
        #expect(duoOuterLandHalfDeck.chromeMode == .tabletopDeck)

        // 4. iPhone Duo Partially Open — Tabletop / Mini-Laptop Pose (951x669, horizontal center fold division)
        let horizontalCrease = CGRect(x: 0, y: 325, width: 951, height: 19)
        let duoTabletop = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 951, height: 669),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 44),
            divisionFrames: [horizontalCrease],
            systemVerticalBarEdge: .trailing,
            tabletopDeckCollapsed: false
        )
        #expect(duoTabletop.foldDivision == .horizontal(horizontalCrease))
        #expect(duoTabletop.chromeMode == .tabletopDeck)
        #expect(duoTabletop.primaryOverlayFrame.maxY <= 325)

        // User tapping [铺满全屏] while Partially Open collapses Tabletop Deck into Duo native vertical system toolbar
        let duoTabletopExpanded = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 951, height: 669),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 44),
            divisionFrames: [horizontalCrease],
            systemVerticalBarEdge: .trailing,
            tabletopDeckCollapsed: true
        )
        #expect(duoTabletopExpanded.chromeMode == .systemVerticalToolbar(.trailing))

        // 5. iPhone Duo Partially Open — Book Pose (951x669, vertical center fold division)
        let verticalCrease = CGRect(x: 466, y: 0, width: 19, height: 669)
        let duoBook = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 951, height: 669),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 44),
            divisionFrames: [verticalCrease],
            systemVerticalBarEdge: .trailing
        )
        #expect(duoBook.foldDivision == .vertical(verticalCrease))
        #expect(duoBook.launcherHorizontalAlignment == .trailingLeaf)
        #expect((duoBook.launcherCardMaxWidthPt ?? 999) <= 466)
        #expect(duoBook.primaryOverlayFrame.minX >= 485)

        // 6. iPhone Duo Fully Open — Inner Portrait (669x951) & Inner Landscape (951x669)
        let duoInnerPort = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 669, height: 951),
            safeInsets: StageSafeEdgeInsets(top: 24, leading: 0, bottom: 20, trailing: 0)
        )
        #expect(duoInnerPort.isLargeFormat)
        #expect(duoInnerPort.chromeMode == .bottomBar)
        #expect(duoInnerPort.bottomBarMaxWidthPt == 560)
        #expect(duoInnerPort.showBottomBarPointerToggle)
        #expect(duoInnerPort.launcherGridColumns == 6)

        let duoInnerLand = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 951, height: 669),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 88),
            systemVerticalBarEdge: .trailing
        )
        #expect(duoInnerLand.isLargeFormat)
        #expect(duoInnerLand.canToggleHalfScreenDeck)
        #expect(duoInnerLand.chromeMode == .systemVerticalToolbar(.trailing))
        #expect(duoInnerLand.launcherCardMaxWidthPt == 720)
        #expect(duoInnerLand.launcherGridColumns == 6)

        // Manual 1-tap Half-Screen Laptop C-Deck on flat Duo Inner Landscape (951x669)
        let duoInnerLandHalfDeck = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 951, height: 669),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 88),
            systemVerticalBarEdge: .trailing,
            manualHalfScreenDeck: true
        )
        #expect(duoInnerLandHalfDeck.chromeMode == .tabletopDeck)
        #expect(duoInnerLandHalfDeck.primaryOverlayFrame.height < 360)

        // Flat large-format landscape without vertical system bar (e.g. iPad Pro 11 Landscape 1210x834
        // and iPad Air 11 Landscape 1180x820) uses floating vertical rail, supports Half-Screen Deck,
        // and clears BOTH top status/window bar AND full bottom safe-area bar so staged Mac windows
        // never clip top-left traffic-light close controls or bottom toolbars.
        let ipadProLand = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 1210, height: 834),
            safeInsets: StageSafeEdgeInsets(top: 24, leading: 0, bottom: 20, trailing: 0)
        )
        #expect(ipadProLand.isLargeFormat)
        #expect(ipadProLand.canToggleHalfScreenDeck)
        #expect(ipadProLand.chromeMode == .verticalRail(.trailing))
        #expect(ipadProLand.canvasTopPadPt == 26)
        #expect(ipadProLand.canvasBottomPadPt == 22)
        #expect(ipadProLand.railTopInsetPt == 26)
        #expect(ipadProLand.railBottomInsetPt == 22)

        let ipadAir26Land = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 1180, height: 820),
            safeInsets: StageSafeEdgeInsets(top: 32, leading: 0, bottom: 25, trailing: 0)
        )
        #expect(ipadAir26Land.chromeMode == .verticalRail(.trailing))
        #expect(ipadAir26Land.canvasTopPadPt == 34)
        #expect(ipadAir26Land.canvasBottomPadPt == 27)
        #expect(ipadAir26Land.railBottomInsetPt == 27)

        // Compact phone landscape (including 956x440 Pro Max where width >= 920 but minSide < 560 and top == 0)
        // and iPhone Duo inner landscape (with dedicated hardware vertical toolbar) keep compact 8pt bottom tuck.
        let proMaxPhoneLand = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 956, height: 440),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 62, bottom: 21, trailing: 62)
        )
        #expect(proMaxPhoneLand.canvasTopPadPt == 2)
        #expect(proMaxPhoneLand.canvasBottomPadPt == 8)
        #expect(duoInnerLand.canvasBottomPadPt == 8)

        // 7. iPad Pro 13" Portrait (1024x1366): centered bottom bar, capped 860pt launcher height, 6-col grid
        let ipadProPort = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 1024, height: 1366),
            safeInsets: StageSafeEdgeInsets(top: 24, leading: 0, bottom: 20, trailing: 0)
        )
        #expect(ipadProPort.isLargeFormat)
        #expect(ipadProPort.bottomBarMaxWidthPt == 560)
        #expect(ipadProPort.launcherMaxFullHeightPt == 860)
        #expect(ipadProPort.launcherCardMaxWidthPt == 720)
        #expect(ipadProPort.launcherGridColumns == 6)

        // 8. Leading-rail radial dial mirrors cleanly rightward into the screen
        let leadPaste = resolveStageRadialFanHit(dxPt: 78, dyPt: 0, isLandscape: true, railEdge: .leading)
        #expect(leadPaste.action == .paste)
        let leadPhonePaste = resolveStageRadialFanHit(dxPt: 150, dyPt: 0, isLandscape: true, railEdge: .leading)
        #expect(leadPhonePaste.action == .pasteFromPhone)

        // 9. 6-row Porcelain ANSI C-Deck matrix balances all 5 main rows to 14.5 units & aligns Inverted-T ↑ over ↓
        let fnMac = stageCDeckFunctionRowSpecs(isMacHost: true)
        let fnWin = stageCDeckFunctionRowSpecs(isMacHost: false)
        #expect(fnMac.contains { $0.primary == "Esc" })
        #expect(fnMac.contains { $0.primary == "F12" })
        #expect(fnWin.count == fnMac.count + 2)

        for isMac in [true, false] {
            let rows = stageCDeckAnsiRows(isMacHost: isMac)
            #expect(rows.count == 5)
            for row in rows {
                let sum = row.reduce(CGFloat(0)) { $0 + $1.weight }
                #expect(abs(sum - 14.5) < 0.001)
            }
            // Verify Inverted-T alignment: Row 4 `↑` and Row 5 `↓` both span `[12.5..13.5]`
            let r4 = rows[3]
            let upIdx = r4.firstIndex { $0.id == "r4_up" } ?? -1
            #expect(upIdx >= 0)
            let upStart = r4.prefix(upIdx).reduce(CGFloat(0)) { $0 + $1.weight }
            #expect(abs(upStart - 12.5) < 0.001)

            let r5 = rows[4]
            let downIdx = r5.firstIndex { $0.id == "r5_down" } ?? -1
            #expect(downIdx >= 0)
            let downStart = r5.prefix(downIdx).reduce(CGFloat(0)) { $0 + $1.weight }
            #expect(abs(downStart - 12.5) < 0.001)
        }
    }

    @Test("iPhone Duo full Posture x Orientation 6-state matrix & multi-scene active token arbitration")
    @MainActor
    func iphoneDuoPostureOrientationMatrixAndSceneArbitration() {
        // Matrix Cell 1: Closed Outer Portrait (466 x 678) with vertical system bar
        let closedPort = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 466, height: 678),
            safeInsets: StageSafeEdgeInsets(top: 12, leading: 0, bottom: 16, trailing: 64),
            systemVerticalBarEdge: .trailing
        )
        #expect(!closedPort.isLargeFormat)
        #expect(!closedPort.canToggleHalfScreenDeck)
        #expect(closedPort.chromeMode == .systemVerticalToolbar(.trailing))

        // Matrix Cell 2: Closed Outer Landscape (678 x 466) with vertical system bar
        let closedLand = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 678, height: 466),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 16, trailing: 68),
            systemVerticalBarEdge: .trailing
        )
        #expect(closedLand.canToggleHalfScreenDeck)
        #expect(closedLand.chromeMode == .systemVerticalToolbar(.trailing))

        // Matrix Cell 3: Partially Open Portrait Orientation -> Horizontal Crease (669 x 951) = Mini-Laptop Clamshell
        let partClamshell = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 669, height: 951),
            safeInsets: StageSafeEdgeInsets(top: 14, leading: 0, bottom: 20, trailing: 0),
            divisionFrames: [CGRect(x: 0, y: 471, width: 669, height: 10)],
            systemVerticalBarEdge: .trailing
        )
        #expect(partClamshell.isLargeFormat)
        #expect(partClamshell.chromeMode == .tabletopDeck)
        if case .horizontal(let hDiv) = partClamshell.foldDivision {
            #expect(abs(hDiv.minY - 471) < 0.5)
        } else {
            Issue.record("Expected horizontal fold division in 669x951 Partially Open")
        }

        // Matrix Cell 4: Partially Open Landscape Orientation -> Vertical Crease (951 x 669) = Book Spread
        let partBook = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 951, height: 669),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 84),
            divisionFrames: [CGRect(x: 471, y: 0, width: 10, height: 669)],
            systemVerticalBarEdge: .trailing
        )
        #expect(partBook.isLargeFormat)
        #expect(partBook.canToggleHalfScreenDeck)
        #expect(partBook.chromeMode == .systemVerticalToolbar(.trailing))
        #expect(partBook.launcherHorizontalAlignment == .trailingLeaf)
        if case .vertical(let vDiv) = partBook.foldDivision {
            #expect(abs(vDiv.minX - 471) < 0.5)
        } else {
            Issue.record("Expected vertical fold division in 951x669 Partially Open")
        }

        // Matrix Cell 5: Fully Open Inner Portrait (669 x 951)
        let openPort = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 669, height: 951),
            safeInsets: StageSafeEdgeInsets(top: 14, leading: 0, bottom: 20, trailing: 66),
            systemVerticalBarEdge: .trailing
        )
        #expect(openPort.isLargeFormat)
        #expect(openPort.canToggleHalfScreenDeck)
        #expect(openPort.chromeMode == .systemVerticalToolbar(.trailing))

        // Matrix Cell 6: Fully Open Inner Landscape (951 x 669) + 1-tap Half-Screen C-Deck transition
        let openLand = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 951, height: 669),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 84),
            systemVerticalBarEdge: .trailing
        )
        #expect(openLand.isLargeFormat)
        #expect(openLand.canToggleHalfScreenDeck)
        #expect(openLand.chromeMode == .systemVerticalToolbar(.trailing))

        let openLandDeck = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 951, height: 669),
            safeInsets: StageSafeEdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 84),
            systemVerticalBarEdge: .trailing,
            manualHalfScreenDeck: true
        )
        #expect(openLandDeck.chromeMode == .tabletopDeck)

        // Active-scene token arbitration (zero pixel-area heuristics, external-monitor safe)
        let coord = StageOverlayPresentation()
        final class DummySceneToken {}
        let outerToken = ObjectIdentifier(DummySceneToken())
        let innerToken = ObjectIdentifier(DummySceneToken())
        let dummyHoldA = DummySceneToken()
        let dummyHoldB = DummySceneToken()
        let idA = ObjectIdentifier(dummyHoldA)
        let idB = ObjectIdentifier(dummyHoldB)
        _ = (outerToken, innerToken)

        coord.present(claimingSceneId: idA)
        #expect(coord.isMounted && coord.isVisible)
        #expect(coord.activeSceneId == idA)

        // Handoff A -> B (unfold / external display activation) transfers ownership atomically
        coord.claimActiveScene(idB)
        #expect(coord.activeSceneId == idB)
        // Outgoing scene A entering background does NOT clear B's active token
        coord.relinquishActiveScene(idA)
        #expect(coord.activeSceneId == idB)
        coord.dismiss()
        #expect(!coord.isMounted && !coord.isVisible)
    }

    @Test("Corner camera punch-hole occlusion never carves phantom side gutter, while full vertical bar still reserves edge")
    func cornerPunchHoleVsVerticalBarOcclusionClassification() {
        // Closed Outer Portrait (466x678) with a 54x54 corner camera punch-hole on leading/top or trailing/bottom:
        // must NOT inflate leading/trailing safe area into a full-height 54pt white border.
        let cornerHoleLeading = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 466, height: 678),
            safeInsets: StageSafeEdgeInsets(top: 21, leading: 0, bottom: 20, trailing: 84),
            occlusionFrames: [
                CGRect(x: 0, y: 0, width: 54, height: 54),
                CGRect(x: 412, y: 624, width: 54, height: 54),
            ],
            systemVerticalBarEdge: .trailing
        )
        #expect(cornerHoleLeading.effectiveSafeInsets.leading == 0)
        #expect(cornerHoleLeading.effectiveSafeInsets.trailing == 84)

        // Closed Outer Landscape (678x466) with bottom-leading / bottom-trailing corner camera punch-holes:
        let cornerHoleLand = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 678, height: 466),
            safeInsets: StageSafeEdgeInsets(top: 21, leading: 0, bottom: 16, trailing: 84),
            occlusionFrames: [
                CGRect(x: 0, y: 412, width: 54, height: 54),
                CGRect(x: 624, y: 412, width: 54, height: 54),
            ],
            systemVerticalBarEdge: .trailing
        )
        #expect(cornerHoleLand.effectiveSafeInsets.leading == 0)
        #expect(cornerHoleLand.effectiveSafeInsets.trailing == 84)

        // A genuine full-height vertical bar occlusion (height >= 28% container height) MUST still reserve side inset:
        let fullVerticalOcclusion = resolveStageAdaptiveLayout(
            containerSize: CGSize(width: 678, height: 466),
            safeInsets: StageSafeEdgeInsets(top: 21, leading: 0, bottom: 16, trailing: 0),
            occlusionFrames: [CGRect(x: 594, y: 0, width: 84, height: 466)],
            systemVerticalBarEdge: .trailing
        )
        #expect(fullVerticalOcclusion.effectiveSafeInsets.trailing >= 84)
    }

    @Test("Stage viewport send failure does not prematurely commit lastSentStageViewport and flushes cleanly on recovery")
    @MainActor
    func stageViewportDeliveryConfirmationAndFlushOnRecovery() throws {
        var allowSend = true
        var sent: [[String: Any]] = []
        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.send = { msg in
            if !allowSend, (msg["type"] as? String) == "host.desktop.configure" {
                return false
            }
            sent.append(msg)
            return true
        }
        desktop.setSupportsDesktopStage(true)
        desktop.updateStageViewport(width: 378, height: 644, scale: 3)
        desktop.setScreenMounted(true)
        #expect(desktop.startSession())

        // Simulate transient transport drop during fold/rotation configure
        allowSend = false
        desktop.updateStageViewport(width: 863, height: 635, scale: 3)
        desktop.flushPendingStageViewportIfNeeded()
        let droppedConfigures = sent.filter { ($0["type"] as? String) == "host.desktop.configure" }
        #expect(droppedConfigures.isEmpty)

        // Once transport recovers, flushPendingStageViewportIfNeeded must transmit 863x635 (not skip it as already sent)
        allowSend = true
        desktop.flushPendingStageViewportIfNeeded()
        let delivered = try #require(sent.last { ($0["type"] as? String) == "host.desktop.configure" })
        let vp = try #require(delivered["viewportPoints"] as? [String: Any])
        #expect(vp["width"] as? Double == 863)
        #expect(vp["height"] as? Double == 635)
        desktop.stopSession(sendStop: false)
    }

    @Test("ADR-0151 on-demand launcher loading and single-request re-handshake lease continuity")
    @MainActor
    func adr0151OnDemandLauncherAndRehandshakeContinuity() throws {
        var sent: [[String: Any]] = []
        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.isTransportVerified = { true }
        desktop.send = { msg in
            sent.append(msg)
            return true
        }
        desktop.setSupportsDesktopStage(true)
        desktop.setScreenMounted(true)
        #expect(desktop.startSession())
        let sid1 = try #require(desktop.activeSessionId)

        // 1. Entering Stage never prefetches heavy launcher icons/thumbnails while drawer is closed
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.stage.launcher.list" }.isEmpty)

        // Opening drawer before Host commits `activeSessionId == sid1` automatically loads once committed
        sent.removeAll()
        desktop.setStageLauncherOpen(true)
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.stage.launcher.list" }.isEmpty)

        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "win32",
            "activeSessionId": sid1,
            "activeDisplayId": "DISPLAY1",
            "policy": ["enabled": true, "allowInput": true, "mcpMode": "observe"],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "DISPLAY1", "name": "Monitor 1", "width": 2560, "height": 1440, "scaleFactor": 1.25, "isPrimary": true]],
            "supportedCodecs": ["h264"],
            "stage": [
                "mode": "stage",
                "backend": "win_idd_virtual_display",
                "activeWindowId": "w-1",
                "activePid": 10,
                "activeAppName": "Code",
            ],
        ])
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.stage.launcher.list" }.count == 1)

        // Closing drawer suppresses background launcher fetches on split-screen actions
        desktop.setStageLauncherOpen(false)
        sent.removeAll()
        desktop.consumeStageWindowActionResult([
            "type": "host.desktop.stage.window.action.result",
            "requestId": "act-snap",
            "sessionId": sid1,
            "ok": true,
            "action": "snap_secondary",
        ])
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.stage.launcher.list" }.isEmpty)

        // 2. Routine 2s Relay `device.path` RTT updates (`onTransportVerified`) NEVER spam IDR keyframe configures
        sent.removeAll()
        desktop.onTransportVerified()
        desktop.onTransportVerified()
        desktop.onTransportVerified()
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.configure" }.isEmpty)

        // 3. Transient E2EE re-handshake + concurrent viewport change merges into ONE single resume configure
        desktop.handleTransportRehandshaking()
        desktop.updateStageViewport(width: 412, height: 892, scale: 3)
        sent.removeAll()
        #expect(desktop.activeSessionId == sid1)
        #expect(desktop.stageState?.mode == .stage)

        desktop.handleConnectionNegotiated()
        let resumeCfgs = sent.filter { ($0["type"] as? String) == "host.desktop.configure" }
        #expect(resumeCfgs.count == 1)
        #expect((resumeCfgs.first?["viewportPoints"] as? [String: Any])?["width"] as? Double == 412)
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.start" }.isEmpty)
        let resumeReqId = try #require(resumeCfgs.first?["requestId"] as? String)

        // Subsequent `onTransportVerified` calls after resume still emit zero extra configures
        sent.removeAll()
        desktop.onTransportVerified()
        desktop.onTransportVerified()
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.configure" }.isEmpty)

        // If Host lease expired / restarted (`unknown_desktop_session` on `resumeReqId`), client cold-starts once (`sid2`)
        sent.removeAll()
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": resumeReqId,
            "platform": "win32",
            "activeSessionId": NSNull(),
            "error": "unknown_desktop_session",
            "policy": ["enabled": true, "allowInput": true, "mcpMode": "observe"],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "DISPLAY1", "name": "Monitor 1", "width": 2560, "height": 1440, "scaleFactor": 1.25, "isPrimary": true]],
            "supportedCodecs": ["h264"],
        ])
        let sid2 = try #require(desktop.activeSessionId)
        #expect(sid2 != sid1)
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.start" }.count == 1)

        // Late `unknown_desktop_session` from ANY old configure (even non-resume `host-desktop:cfg:stage-vp:...`) never disrupts `sid2`
        sent.removeAll()
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": "host-desktop:cfg:stage-vp:late-from-sid1",
            "platform": "win32",
            "activeSessionId": NSNull(),
            "error": "unknown_desktop_session",
            "policy": ["enabled": true, "allowInput": true, "mcpMode": "observe"],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "DISPLAY1", "name": "Monitor 1", "width": 2560, "height": 1440, "scaleFactor": 1.25, "isPrimary": true]],
            "supportedCodecs": ["h264"],
        ])
        #expect(desktop.activeSessionId == sid2)
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.start" }.isEmpty)

        // 4. Delayed `unknown_desktop_session` arriving AFTER entering background grace does NOT cold-start until foreground wake
        desktop.handleTransportRehandshaking()
        desktop.handleConnectionNegotiated()
        let bgResumeReqId = try #require(
            sent.last { ($0["type"] as? String) == "host.desktop.configure" }?["requestId"] as? String
        )
        sent.removeAll()
        desktop.enterBackgroundGrace(graceSeconds: 60)
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": bgResumeReqId,
            "platform": "win32",
            "activeSessionId": NSNull(),
            "error": "unknown_desktop_session",
            "policy": ["enabled": true, "allowInput": true, "mcpMode": "observe"],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "DISPLAY1", "name": "Monitor 1", "width": 2560, "height": 1440, "scaleFactor": 1.25, "isPrimary": true]],
            "supportedCodecs": ["h264"],
        ])
        #expect(desktop.activeSessionId == nil)
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.start" }.isEmpty)

        desktop.resumeFromBackground()
        #expect(desktop.activeSessionId != nil)
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.start" }.count == 1)

        // 5. Re-handshake -> enter background -> wake before `isReady` feature confirmation -> feature confirmation dispatches resume configure
        let sid3 = try #require(desktop.activeSessionId)
        var featureReady = true
        desktop.isReady = { featureReady }
        desktop.handleTransportRehandshaking()
        desktop.enterBackgroundGrace(graceSeconds: 60)
        featureReady = false
        desktop.resumeFromBackground()
        sent.removeAll()
        #expect(sent.filter { ($0["type"] as? String) == "host.desktop.configure" }.isEmpty)
        featureReady = true
        desktop.handleConnectionNegotiated()
        let postFeatureCfgs = sent.filter { ($0["type"] as? String) == "host.desktop.configure" }
        #expect(postFeatureCfgs.count == 1)
        #expect(postFeatureCfgs.first?["sessionId"] as? String == sid3)
        desktop.stopSession(sendStop: false)
    }

    @Test("ADR-0153 per-host persistent Stage icon disk cache isolates hosts, survives cold restart, normalizes Win32 paths, bounds 512 LRU, and fences unpair purge")
    @MainActor
    func perHostPersistentStageIconDiskCache() throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("orbis-stage-icon-cache-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let fakePngA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        let fakePngB = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
        let chromeExe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
        let vscodeExe = "C:\\Users\\demo\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"

        func bootStageSession(
            _ desktop: RemoteDesktopController,
            hostId: String,
            activeBundleId: String? = chromeExe,
            sentOut: @escaping ([String: Any]) -> Void
        ) throws -> String {
            desktop.setActiveHostId(hostId)
            desktop.flushStageIconCacheForTesting()
            desktop.isReady = { true }
            desktop.isTransportVerified = { true }
            desktop.send = { msg in
                sentOut(msg)
                return true
            }
            desktop.setSupportsDesktopStage(true)
            desktop.setScreenMounted(true)
            #expect(desktop.startSession())
            let sid = try #require(desktop.activeSessionId)
            var stageDict: [String: Any] = [
                "mode": "stage",
                "backend": "win_idd_virtual_display",
                "activeWindowId": "hwnd-1",
                "activeAppName": "Google Chrome",
            ]
            if let activeBundleId {
                stageDict["activeBundleId"] = activeBundleId
            }
            desktop.consumeState([
                "type": "host.desktop.state",
                "protocolVersion": orbisProtocolVersion,
                "platform": "win32",
                "activeSessionId": sid,
                "policy": ["enabled": true, "allowInput": true, "mcpMode": "observe"],
                "permissions": ["screenRecording": "granted", "accessibility": "granted"],
                "displays": [["id": "DISPLAY1", "name": "Primary", "width": 1920, "height": 1080, "scaleFactor": 1.0, "isPrimary": true]],
                "supportedCodecs": ["h264"],
                "stage": stageDict,
            ])
            return sid
        }

        // 1. Cold start on `host-win-A`: sends no knownIconAppIds, receives PNG icons, persists to disk
        var sent1: [[String: Any]] = []
        let desktop1 = RemoteDesktopController(iconCacheRootDirectory: tempRoot)
        let sid1 = try bootStageSession(desktop1, hostId: "host-win-A") { sent1.append($0) }
        sent1.removeAll()
        desktop1.setStageLauncherOpen(true)
        let listReq1 = try #require(sent1.first { ($0["type"] as? String) == "host.desktop.stage.launcher.list" })
        #expect(listReq1["knownIconAppIds"] == nil)

        desktop1.consumeStageLauncherState([
            "type": "host.desktop.stage.launcher.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": listReq1["requestId"] as? String ?? "r1",
            "sessionId": sid1,
            "windows": [],
            "apps": [
                [
                    "appId": chromeExe,
                    "appName": "Google Chrome",
                    "bundleId": chromeExe,
                    "isRunning": true,
                    "windowCount": 1,
                    "iconPngBase64": fakePngA,
                ],
                [
                    "appId": vscodeExe,
                    "appName": "Visual Studio Code",
                    "bundleId": vscodeExe,
                    "isRunning": false,
                    "windowCount": 0,
                    "iconPngBase64": fakePngB,
                ],
            ],
        ])
        desktop1.flushStageIconCacheForTesting()
        desktop1.stopSession(sendStop: false)

        // 2. Brand-new `RemoteDesktopController` after app restart for `host-win-A`:
        // - Bottom-bar `currentStageIconPngBase64` hydrates immediately from per-host store
        // - First `launcher.list` sends persisted `knownIconAppIds` and hydrates Win32 slash/case variants
        // - Distinct app sharing display name never inherits icon; switching to new window never leaks old focused window's icon
        var sent2: [[String: Any]] = []
        let desktop2 = RemoteDesktopController(iconCacheRootDirectory: tempRoot)
        let sid2 = try bootStageSession(desktop2, hostId: "host-win-A") { sent2.append($0) }
        #expect(desktop2.currentStageIconPngBase64 == fakePngA)
        sent2.removeAll()
        desktop2.setStageLauncherOpen(true)
        let listReq2 = try #require(sent2.first { ($0["type"] as? String) == "host.desktop.stage.launcher.list" })
        let knownIds2 = (listReq2["knownIconAppIds"] as? [String]) ?? []
        #expect(knownIds2.contains(chromeExe))
        #expect(knownIds2.contains(vscodeExe))

        desktop2.consumeStageLauncherState([
            "type": "host.desktop.stage.launcher.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": listReq2["requestId"] as? String ?? "r2",
            "sessionId": sid2,
            "windows": [
                [
                    "windowId": "hwnd-1",
                    "pid": 4200,
                    "appName": "Google Chrome",
                    "bundleId": "c:/program files/google/chrome/application/chrome.exe",
                    "title": "Orbis",
                    "bounds": ["x": 0, "y": 0, "width": 1200, "height": 800],
                    "isFocused": true,
                    "isMinimized": false,
                ],
            ],
            "apps": [
                [
                    "appId": chromeExe,
                    "appName": "Google Chrome",
                    "bundleId": chromeExe,
                    "isRunning": true,
                    "windowCount": 1,
                ],
                [
                    "appId": "D:\\CustomWrapper\\chrome-wrapper.exe",
                    "appName": "Google Chrome",
                    "bundleId": "D:\\CustomWrapper\\chrome-wrapper.exe",
                    "isRunning": false,
                    "windowCount": 0,
                ],
            ],
        ])
        #expect(desktop2.stageLauncherApps.first { $0.appId == chromeExe }?.iconPngBase64 == fakePngA)
        #expect(desktop2.stageLauncherApps.first { $0.appId == "D:\\CustomWrapper\\chrome-wrapper.exe" }?.iconPngBase64 == nil)
        #expect(desktop2.stageLauncherWindows.first?.iconPngBase64 == fakePngA)

        desktop2.setStageLauncherOpen(false)
        desktop2.consumeStageEvent([
            "type": "host.desktop.stage.event",
            "sessionId": sid2,
            "eventKind": "focus_changed",
            "windowId": "hwnd-vscode-9",
            "pid": 9100,
            "appName": "Visual Studio Code",
            "bundleId": vscodeExe,
        ])
        #expect(desktop2.currentStageIconPngBase64 == fakePngB)

        // Closing the active window while launcher is closed must clear active icon rather than falling back to stale `isFocused` snapshot
        desktop2.consumeStageEvent([
            "type": "host.desktop.stage.event",
            "sessionId": sid2,
            "eventKind": "window_closed",
            "windowId": "hwnd-vscode-9",
        ])
        #expect(desktop2.currentStageIconPngBase64 == nil)

        // 3. Switching to `host-mac-B` with same `activeBundleId` strictly isolates both `knownIconAppIds` and `currentStageIconPngBase64`
        desktop2.stopSession(sendStop: false)
        var sentB: [[String: Any]] = []
        let sidB = try bootStageSession(desktop2, hostId: "host-mac-B", activeBundleId: chromeExe) { sentB.append($0) }
        #expect(desktop2.currentStageIconPngBase64 == nil)
        sentB.removeAll()
        desktop2.setStageLauncherOpen(true)
        let listReqB = try #require(sentB.first { ($0["type"] as? String) == "host.desktop.stage.launcher.list" })
        #expect(listReqB["knownIconAppIds"] == nil)
        desktop2.consumeStageLauncherState([
            "type": "host.desktop.stage.launcher.state",
            "protocolVersion": orbisProtocolVersion,
            "requestId": listReqB["requestId"] as? String ?? "rb",
            "sessionId": sidB,
            "windows": [],
            "apps": [
                [
                    "appId": "com.apple.Terminal",
                    "appName": "Terminal",
                    "bundleId": "com.apple.Terminal",
                    "isRunning": true,
                    "windowCount": 1,
                    "iconPngBase64": fakePngB,
                ],
            ],
        ])
        desktop2.flushStageIconCacheForTesting()
        desktop2.stopSession(sendStop: false)

        // 4. 512 LRU cap & concurrent write vs `purgeHost` generation fence
        let store = StageHostIconDiskStore(rootDirectory: tempRoot)
        store.setHostId("host-lru")
        store.flushForTesting()
        var bulkApps: [StageLauncherApp] = []
        for idx in 0..<520 {
            bulkApps.append(StageLauncherApp(
                appId: "app.\(idx)",
                appName: "App \(idx)",
                bundleId: "app.\(idx)",
                pid: nil,
                isRunning: false,
                windowCount: 0,
                dockIndex: nil,
                pinyinFull: nil,
                pinyinInitials: nil,
                iconPngBase64: fakePngA
            ))
        }
        _ = store.ingestAndHydrate(apps: bulkApps, windows: [])
        store.flushForTesting()
        let reloadedStore = StageHostIconDiskStore(rootDirectory: tempRoot)
        reloadedStore.setHostId("host-lru")
        reloadedStore.flushForTesting()
        let boundedIds = reloadedStore.knownAppIds()
        #expect(boundedIds.count == 512)
        #expect(!boundedIds.contains("app.0"))
        #expect(boundedIds.contains("app.519"))

        let raceStore = StageHostIconDiskStore(rootDirectory: tempRoot)
        raceStore.setHostId("host-win-A")
        _ = raceStore.ingestAndHydrate(apps: bulkApps, windows: [])
        desktop2.purgeHostIconCache(hostId: "host-win-A")
        raceStore.flushForTesting()
        let verifyPurgedA = StageHostIconDiskStore(rootDirectory: tempRoot)
        verifyPurgedA.setHostId("host-win-A")
        verifyPurgedA.flushForTesting()
        #expect(verifyPurgedA.knownAppIds().isEmpty)

        let verifyKeptB = StageHostIconDiskStore(rootDirectory: tempRoot)
        verifyKeptB.setHostId("host-mac-B")
        verifyKeptB.flushForTesting()
        #expect(verifyKeptB.knownAppIds() == ["com.apple.Terminal"])
    }

    @Test("ADR-0156 independent 3-switch mouse model supports one-shot hold/drag, latched MMB + LMB chording, 0ms instant left click, 5s reliable lease keepalive, and background/target release")
    @MainActor
    func adr0156IndependentThreeSwitchMouseHoldAndChording() throws {
        var sent: [[String: Any]] = []
        var fakeUptime: TimeInterval = 100.0
        let desktop = RemoteDesktopController()
        desktop.monotonicUptime = { fakeUptime }
        desktop.isReady = { true }
        desktop.send = { msg in
            sent.append(msg)
            return true
        }
        desktop.setSupportsDesktopStage(true)
        #expect(desktop.startSession())
        let sid = try #require(desktop.activeSessionId)
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "activeSessionId": sid,
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "1", "name": "Stage", "width": 1440, "height": 900, "isPrimary": true]],
            "stage": [
                "mode": "stage",
                "backend": "cg_virtual_display",
                "activeWindowId": "w-blender-1",
                "activeAppName": "Blender",
            ],
        ])

        func mouseEvents() -> [[String: Any]] {
            sent.filter { ($0["type"] as? String) == "host.desktop.input" }
                .flatMap { ($0["events"] as? [[String: Any]]) ?? [] }
                .filter { ($0["kind"] as? String) == "mouse" }
        }

        // 1. One-shot armed Middle hold/drag auto-closes capsule once stroke finishes
        sent.removeAll()
        desktop.openStageMouseCapsule(arming: .middle, latching: false)
        #expect(desktop.mouseSwitchState.capsuleVisible)
        #expect(desktop.mouseSwitchState.armedOneShot == .middle)
        #expect(!desktop.mouseSwitchState.hasHeldNonLeftButton)
        #expect(mouseEvents().isEmpty)

        let consumed = desktop.consumeArmedOneShotButton()
        #expect(consumed == .middle)
        desktop.setCanvasHeldButton(.middle, pressed: true, normX: 400, normY: 500)
        desktop.sendMouseDragMove(button: "middle", normX: 460, normY: 520)
        desktop.setCanvasHeldButton(.middle, pressed: false, normX: 460, normY: 520)
        desktop.completeOneShotMouseGestureIfIdle()
        #expect(!desktop.mouseSwitchState.capsuleVisible)
        let stroke1 = mouseEvents()
        #expect(stroke1.map { "\($0["action"] ?? ""):\($0["button"] ?? "move")" } == ["down:middle", "move:middle", "up:middle"])

        // 2. Blender / CAD chording: Latch Middle DOWN stationary -> drag Left (LMB down -> relative move -> LMB up) while Middle stays DOWN
        sent.removeAll()
        desktop.toggleModifier(.shift)
        desktop.openStageMouseCapsule(arming: .middle, latching: true)
        #expect(desktop.mouseSwitchState.capsuleVisible)
        #expect(desktop.mouseSwitchState.isLatched(.middle))
        #expect(desktop.mouseSwitchState.hasHeldNonLeftButton)
        #expect(desktop.mouseSwitchState.heldButtons == [.middle])

        // Overlap safety: momentary press + release while already latched emits zero duplicate down/up
        desktop.setMouseButtonMomentary(.middle, pressed: true)
        desktop.setMouseButtonMomentary(.middle, pressed: false)
        #expect(mouseEvents().count == 1)
        #expect(mouseEvents().first?["action"] as? String == "down")
        #expect(mouseEvents().first?["button"] as? String == "middle")
        #expect(mouseEvents().first?["modifiers"] as? [String] == ["shift"])

        // Now drag Left button while Middle stays latched DOWN
        desktop.setCanvasHeldButton(.left, pressed: true)
        #expect(desktop.mouseSwitchState.heldButtons == [.middle, .left])
        desktop.sendTrackpadMove(viewDelta: CGSize(width: 24, height: -16), videoRectSize: CGSize(width: 720, height: 450))
        desktop.setCanvasHeldButton(.left, pressed: false)
        #expect(desktop.mouseSwitchState.heldButtons == [.middle])
        let chordEvents = mouseEvents()
        #expect(chordEvents.contains { ($0["action"] as? String) == "down" && ($0["button"] as? String) == "left" })
        #expect(chordEvents.contains { ($0["action"] as? String) == "move" && (($0["modifiers"] as? [String]) == ["shift"]) })
        #expect(chordEvents.contains { ($0["action"] as? String) == "up" && ($0["button"] as? String) == "left" })
        #expect(!chordEvents.contains { ($0["action"] as? String) == "up" && ($0["button"] as? String) == "middle" })
        // Sticky Shift stays alive until the final held button (Middle) releases!
        #expect(desktop.stickyModifiers.isArmed(.shift))

        desktop.closeStageMouseCapsule()
        #expect(desktop.mouseSwitchState.heldButtons.isEmpty)
        #expect(!desktop.stickyModifiers.isArmed(.shift))
        #expect(mouseEvents().last?["action"] as? String == "up")
        #expect(mouseEvents().last?["button"] as? String == "middle")

        // 3. Reverse Blender chord: Left drag in progress -> mid-drag momentary Middle press & release -> Left release
        sent.removeAll()
        desktop.setCanvasHeldButton(.left, pressed: true, normX: 300, normY: 300)
        desktop.setMouseButtonMomentary(.middle, pressed: true)
        #expect(desktop.mouseSwitchState.heldButtons == [.left, .middle])
        desktop.setMouseButtonMomentary(.middle, pressed: false)
        #expect(desktop.mouseSwitchState.heldButtons == [.left])
        desktop.setCanvasHeldButton(.left, pressed: false, normX: 350, normY: 300)
        #expect(desktop.mouseSwitchState.heldButtons.isEmpty)
        #expect(mouseEvents().map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == [
            "down:left", "down:middle", "up:middle", "up:left"
        ])

        // 4. Per-source momentary ownership, multi-surface canvasTouch tracking, mid-hold modifier live clear, discrete click unlatch, and Left latch close
        sent.removeAll()
        desktop.noteCanvasTouch(active: true, surface: .canvas, beganNewTouch: true)
        let gen1 = desktop.mouseSwitchState.canvasTouchGeneration
        #expect(desktop.mouseSwitchState.canvasTouchActive)
        desktop.noteCanvasTouch(active: true, surface: .deckTrackpad, beganNewTouch: true)
        #expect(desktop.mouseSwitchState.canvasTouchGeneration > gen1)
        desktop.noteCanvasTouch(active: false, surface: .canvas)
        #expect(desktop.mouseSwitchState.canvasTouchActive)
        desktop.noteCanvasTouch(active: false, surface: .deckTrackpad)
        #expect(!desktop.mouseSwitchState.canvasTouchActive)

        desktop.setMouseButtonMomentary(.right, source: .capsule, pressed: true)
        desktop.setMouseButtonMomentary(.right, source: .deckBar, pressed: true)
        desktop.setMouseButtonMomentary(.right, source: .capsule, pressed: false)
        #expect(desktop.mouseSwitchState.heldButtons == [.right])
        desktop.setMouseButtonMomentary(.right, source: .deckBar, pressed: false)
        #expect(desktop.mouseSwitchState.heldButtons.isEmpty)

        // Mid-hold modifier toggle OFF emits explicit empty `modifiers: []` so Helpers unlatch live
        sent.removeAll()
        desktop.toggleLockModifier(.shift)
        desktop.setMouseButtonLatched(.middle, locked: true)
        desktop.toggleLockModifier(.shift)
        let clearModEv = try #require(mouseEvents().last)
        #expect(clearModEv["action"] as? String == "move")
        #expect((clearModEv["modifiers"] as? [String]) == [])

        // Discrete click on already-latched Middle unlatches cleanly via `up` instead of desyncing Host `heldMouseButtons`
        sent.removeAll()
        desktop.sendTrackpadClick(button: "middle")
        #expect(!desktop.mouseSwitchState.isLatched(.middle))
        #expect(mouseEvents().map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == ["up:middle"])

        // Closing capsule releases latched Left (`dragLocked`) too
        desktop.setMouseButtonLatched(.left, locked: true, openCapsule: true)
        #expect(desktop.dragLocked)
        desktop.closeStageMouseCapsule()
        #expect(!desktop.dragLocked)
        #expect(desktop.mouseSwitchState.heldButtons.isEmpty)

        // 5. Zero-delay (0ms) Left click chording while Shift + Middle is held:
        //    Hold Shift + Middle -> tap Capsule [左键] -> immediately emits click:left(shift) with zero timer lag,
        //    preserving Shift until Middle is released (`up:middle(shift)`).
        sent.removeAll()
        desktop.toggleModifier(.shift)
        desktop.setMouseButtonMomentary(.middle, source: .capsule, pressed: true)
        desktop.tapStageMouseCapsuleButton(.left)
        #expect(desktop.stickyModifiers.isArmed(.shift))
        desktop.setMouseButtonMomentary(.middle, source: .capsule, pressed: false)
        #expect(!desktop.stickyModifiers.isArmed(.shift))
        let causalChord = mouseEvents()
        #expect(causalChord.map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == [
            "down:middle", "click:left", "up:middle"
        ])
        #expect(causalChord[0]["modifiers"] as? [String] == ["shift"])
        #expect(causalChord[1]["modifiers"] as? [String] == ["shift"])
        #expect(causalChord[2]["modifiers"] as? [String] == ["shift"])

        // 6. Direct & trackpad clicks emit immediately (0ms), and tapping an already-latched Left button unlatches cleanly:
        sent.removeAll()
        desktop.sendDirectTap(normX: 250, normY: 350, button: "left")
        desktop.sendDirectTap(normX: 252, normY: 351, button: "left", doubleClick: true)
        #expect(mouseEvents().map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == [
            "click:left", "double_click:left"
        ])

        sent.removeAll()
        desktop.setMouseButtonLatched(.left, locked: true, openCapsule: true)
        #expect(desktop.dragLocked)
        desktop.tapStageMouseCapsuleButton(.left)
        #expect(!desktop.dragLocked)
        #expect(mouseEvents().map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == ["down:left", "up:left"])

        // 7. Reliable 5s hold-lease renewal survives local stationary touches & unreliable moves well within 15s (P1-04):
        sent.removeAll()
        fakeUptime = 200.0
        desktop.setMouseButtonLatched(.right, locked: true, normX: 500, normY: 500)
        #expect(!desktop.sendHeldMouseLeaseKeepaliveIfDue(nowUptime: 203.0))
        // Stationary overlap touch & unreliable trackpad move at t=203s must NOT postpone the t=205s reliable renewal!
        fakeUptime = 203.0
        desktop.setCanvasHeldButton(.right, pressed: true, normX: 500, normY: 500)
        desktop.sendTrackpadMove(viewDelta: CGSize(width: 10, height: 6), videoRectSize: CGSize(width: 720, height: 450))
        desktop.setCanvasHeldButton(.right, pressed: false)
        sent.removeAll()
        fakeUptime = 205.0
        #expect(desktop.sendHeldMouseLeaseKeepaliveIfDue(nowUptime: 205.0))
        #expect(mouseEvents().count == 1)
        #expect(mouseEvents().first?["action"] as? String == "move")
        #expect(!desktop.sendHeldMouseLeaseKeepaliveIfDue(nowUptime: 208.0))
        #expect(desktop.sendHeldMouseLeaseKeepaliveIfDue(nowUptime: 210.0))
        desktop.setMouseButtonLatched(.right, locked: false)

        // 8. Source-owned latches, momentary Left background hold detection, atomic pointer-mode release, modifier hygiene, and Stage/Desktop mode transitions
        sent.removeAll()
        desktop.setMouseButtonMomentary(.left, source: .capsule, pressed: true)
        #expect(desktop.mouseSwitchState.hasBackgroundHeldLeftButton)
        desktop.setMouseButtonMomentary(.left, source: .capsule, pressed: false)
        #expect(!desktop.mouseSwitchState.hasBackgroundHeldLeftButton)
        // C-Deck `.deckBar` latch MUST survive closing floating Capsule `[✕]`, while `.capsule` latch releases
        desktop.setMouseButtonLatched(.middle, locked: true, source: .deckBar, openCapsule: false)
        desktop.setMouseButtonLatched(.right, locked: true, source: .capsule, openCapsule: true)
        #expect(desktop.mouseSwitchState.heldButtons == [.middle, .right])
        sent.removeAll()
        desktop.closeStageMouseCapsule()
        #expect(desktop.mouseSwitchState.heldButtons == [.middle])
        #expect(mouseEvents().map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == ["up:right"])
        desktop.setMouseButtonLatched(.middle, locked: false, source: .deckBar, openCapsule: false)
        #expect(desktop.mouseSwitchState.heldButtons.isEmpty)

        // Switching pointerMode releases all held buttons (latched Left/Middle/Right, momentary, and canvasHeld) atomically
        desktop.setPointerMode(.direct)
        desktop.setDragLocked(true)
        desktop.setMouseButtonLatched(.middle, locked: true, source: .deckBar, openCapsule: false)
        desktop.setCanvasHeldButton(.right, pressed: true, normX: 500, normY: 500)
        #expect(desktop.mouseSwitchState.heldButtons == [.left, .middle, .right])
        sent.removeAll()
        desktop.setPointerMode(.trackpad)
        #expect(!desktop.dragLocked)
        #expect(desktop.mouseSwitchState.heldButtons.isEmpty)
        #expect(mouseEvents().map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == ["up:left", "up:right", "up:middle"])
        desktop.setPointerMode(.direct)

        // One-shot Ctrl + immediate Left click followed by Tab applies Ctrl ONLY to click:left, not Tab
        sent.removeAll()
        desktop.toggleModifier(.ctrl)
        desktop.sendDirectTap(normX: 300, normY: 300, button: "left")
        desktop.sendKeyPress("Tab")
        let inputEventsAfterTab = sent.filter { ($0["type"] as? String) == "host.desktop.input" }
            .flatMap { ($0["events"] as? [[String: Any]]) ?? [] }
        #expect(inputEventsAfterTab.count == 2)
        #expect(inputEventsAfterTab[0]["action"] as? String == "click")
        #expect(inputEventsAfterTab[0]["modifiers"] as? [String] == ["ctrl"])
        #expect(inputEventsAfterTab[1]["key"] as? String == "Tab")
        #expect((inputEventsAfterTab[1]["modifiers"] as? [String] ?? []).isEmpty)

        // Committing Stage text while Shift + Middle is held preserves Shift
        desktop.toggleModifier(.shift)
        desktop.setMouseButtonLatched(.middle, locked: true, openCapsule: true)
        desktop.sendStageTextCommit(text: "hello")
        #expect(desktop.stickyModifiers.isArmed(.shift))

        // Passive `focus_changed` to another window (`w-blender-1 -> w-terminal-2`) releases latched Middle
        sent.removeAll()
        desktop.consumeStageEvent([
            "type": "host.desktop.stage.event",
            "sessionId": sid,
            "eventKind": "focus_changed",
            "windowId": "w-terminal-2",
            "pid": 902,
            "appName": "Terminal",
        ])
        #expect(desktop.mouseSwitchState.heldButtons.isEmpty)
        #expect(mouseEvents().map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == ["up:middle"])

        // Passive `window_closed` of the active window releases held buttons cleanly
        desktop.setMouseButtonLatched(.right, locked: true, openCapsule: true)
        sent.removeAll()
        desktop.consumeStageEvent([
            "type": "host.desktop.stage.event",
            "sessionId": sid,
            "eventKind": "window_closed",
            "windowId": "w-terminal-2",
        ])
        #expect(desktop.mouseSwitchState.heldButtons.isEmpty)
        #expect(mouseEvents().map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == ["up:right"])

        // Periodic Desktop Mode `host.desktop.state` (`desktop -> desktop`) MUST NOT release an active drag, whereas `stage -> desktop` DOES release
        desktop.consumeState([
            "type": "host.desktop.state",
            "platform": "darwin",
            "activeSessionId": sid,
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "1", "name": "Main", "width": 1440, "height": 900, "scaleFactor": 2.0, "isPrimary": true]],
            "stage": ["mode": "desktop", "backend": "desktop"],
        ])
        desktop.setDragLocked(true)
        sent.removeAll()
        desktop.consumeState([
            "type": "host.desktop.state",
            "platform": "darwin",
            "activeSessionId": sid,
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "1", "name": "Main", "width": 1440, "height": 900, "scaleFactor": 2.0, "isPrimary": true]],
            "stage": ["mode": "desktop", "backend": "desktop"],
        ])
        #expect(desktop.dragLocked)
        #expect(mouseEvents().isEmpty)
        desktop.setDragLocked(false)

        // 8b. Stage Scroll Wheel (`wheelLocked`), Middle-Wheel Scrub kinematics & Sticky Modifier preservation across wheel ticks:
        #expect(abs(stageMouseWheelGainY(isMacHost: true, notchSpan: 18.0) - 2.0) < 0.001)
        #expect(abs(stageMouseWheelGainY(isMacHost: false, notchSpan: 15.0) - 8.0) < 0.001)
        #expect(stageMouseWheelGainX(isMacHost: true, notchSpan: 18.0) > 0)
        #expect(stageMouseWheelGainX(isMacHost: false, notchSpan: 18.0) < 0)
        #expect(!shouldActivateMiddleButtonWheelScrub(totalDx: 4.0, totalDy: 5.5))
        #expect(shouldActivateMiddleButtonWheelScrub(totalDx: 1.0, totalDy: 7.5))
        #expect(shouldActivateMiddleButtonWheelScrub(totalDx: -10.5, totalDy: 2.0))
        let preScrubGen = desktop.mouseSwitchState.canvasTouchGeneration
        desktop.noteCanvasTouch(active: true, surface: .wheelScrub, beganNewTouch: true)
        #expect(desktop.mouseSwitchState.canvasTouchActive)
        #expect(desktop.mouseSwitchState.canvasTouchGeneration == preScrubGen + 1)
        desktop.noteCanvasTouch(active: false, surface: .wheelScrub)
        #expect(!desktop.mouseSwitchState.canvasTouchActive)

        // Arming a one-shot button and enabling `wheelLocked` mutually clear `armedOneShot` <-> `wheelLocked`,
        // while preserving latched/momentary held buttons (`RMB + Wheel`) and keeping capsule open on idle check
        desktop.openStageMouseCapsule(arming: .right, latching: false)
        #expect(desktop.mouseSwitchState.armedOneShot == .right)
        #expect(!desktop.mouseSwitchState.wheelLocked)
        desktop.setMouseButtonLatched(.right, locked: true, source: .capsule, openCapsule: true)
        #expect(desktop.toggleStageWheelLocked())
        #expect(desktop.mouseSwitchState.wheelLocked)
        #expect(desktop.mouseSwitchState.armedOneShot == nil)
        #expect(desktop.mouseSwitchState.isLatched(.right))
        desktop.setMouseButtonLatched(.right, locked: false, source: .capsule, openCapsule: true)
        desktop.completeOneShotMouseGestureIfIdle()
        #expect(desktop.mouseSwitchState.capsuleVisible)
        #expect(desktop.mouseSwitchState.wheelLocked)

        // Arming Middle one-shot clears `wheelLocked` so next 1-finger canvas touch fires Middle instead of scrolling
        desktop.tapStageMouseCapsuleButton(.middle)
        #expect(desktop.mouseSwitchState.armedOneShot == .middle)
        #expect(!desktop.mouseSwitchState.wheelLocked)
        _ = desktop.consumeArmedOneShotButton()
        #expect(desktop.setStageWheelLocked(true))
        desktop.toggleStageMouseCapsule()
        #expect(!desktop.mouseSwitchState.capsuleVisible)
        #expect(!desktop.mouseSwitchState.wheelLocked)

        // Short radial flick (`armStageOneShotMouseButton`) arms one-shot Right/Middle WITHOUT popping open top capsule bar,
        // and unlatching a previously dwell-latched button auto-closes the capsule when nothing else remains active
        #expect(stageRadialLatchDwellSec >= 0.70)
        #expect(stageRadialLatchStillSlopPt >= 4)
        #expect(stageCapsuleMomentaryHoldMs >= 200)
        #expect(stageCapsuleLatchHoldMs >= 550)
        #expect(desktop.armStageOneShotMouseButton(.right) == .right)
        #expect(!desktop.mouseSwitchState.capsuleVisible)
        #expect(desktop.mouseSwitchState.armedOneShot == .right)
        #expect(desktop.armStageOneShotMouseButton(.right) == nil)
        #expect(!desktop.mouseSwitchState.capsuleVisible)
        #expect(desktop.mouseSwitchState.armedOneShot == nil)
        desktop.openStageMouseCapsule(arming: .right, latching: true)
        #expect(desktop.mouseSwitchState.capsuleVisible)
        #expect(desktop.mouseSwitchState.isLatched(.right))
        #expect(desktop.armStageOneShotMouseButton(.right) == nil)
        #expect(!desktop.mouseSwitchState.isLatched(.right))
        #expect(!desktop.mouseSwitchState.capsuleVisible)

        // Sticky `Ctrl` stays attached across consecutive scroll wheel ticks (`began -> changed -> ended`) without premature consumption
        sent.removeAll()
        for mod in RemoteDesktopModifier.allCases {
            if desktop.stickyModifiers.isLocked(mod) {
                desktop.toggleLockModifier(mod)
            } else if desktop.stickyModifiers.isArmed(mod) {
                desktop.toggleModifier(mod)
            }
        }
        desktop.toggleModifier(.ctrl)
        desktop.sendTrackpadScroll(deltaX: 0, deltaY: 36, scrollPhase: .began, normX: 420, normY: 580)
        desktop.sendTrackpadScroll(deltaX: 0, deltaY: 72, scrollPhase: .changed)
        desktop.sendTrackpadScroll(deltaX: 0, deltaY: 0, scrollPhase: .ended)
        let scrollEvs = mouseEvents()
        #expect(scrollEvs.count == 3)
        #expect(scrollEvs.allSatisfy { ($0["action"] as? String) == "scroll" && ($0["modifiers"] as? [String]) == ["ctrl"] })
        #expect(desktop.stickyModifiers.isArmed(.ctrl))
        desktop.toggleModifier(.ctrl)

        // 9. Background grace releases all concurrently held buttons in deterministic order [.left, .right, .middle]
        desktop.setStageWheelLocked(true)
        desktop.setMouseButtonLatched(.middle, locked: true)
        desktop.setMouseButtonMomentary(.right, source: .deckKeycap, pressed: true)
        desktop.setCanvasHeldButton(.left, pressed: true)
        sent.removeAll()
        desktop.enterBackgroundGrace(graceSeconds: 30)
        #expect(desktop.mouseSwitchState.heldButtons.isEmpty)
        #expect(!desktop.mouseSwitchState.wheelLocked)
        #expect(!desktop.dragLocked)
        #expect(mouseEvents().map { "\($0["action"] ?? ""):\($0["button"] ?? "")" } == [
            "up:left", "up:right", "up:middle"
        ])
    }

    @Test("ADR-0156 1-in-flight stop-and-wait UDP reliable control queue preserves causal down->up FIFO across packet loss and fallback")
    func adr0156UdpReliableControlStopAndWaitFifoAndFallback() async throws {
        let hostSock = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        #expect(hostSock >= 0)
        defer { Darwin.close(hostSock) }

        var tv = timeval(tv_sec: 2, tv_usec: 0)
        _ = withUnsafePointer(to: &tv) { ptr in
            Darwin.setsockopt(hostSock, SOL_SOCKET, SO_RCVTIMEO, ptr, socklen_t(MemoryLayout<timeval>.size))
        }

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.bind(hostSock, saPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        #expect(bindRes == 0)

        var boundAddr = sockaddr_in()
        var boundLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &boundAddr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.getsockname(hostSock, saPtr, &boundLen)
            }
        }
        let hostPort = Int(UInt16(bigEndian: boundAddr.sin_port))

        let rawKey = Data((0..<32).map { UInt8(($0 + 17) & 0xff) })
        let key = SymmetricKey(data: rawKey)
        let keyB64 = Base64URL.encode(rawKey)
        let token = "orbis-udp-fifo-tok-0156"
        let tokenBytes = Data(token.utf8)

        final class EventLog: @unchecked Sendable {
            private let lock = NSLock()
            private var items: [String] = []
            func append(_ item: String) { lock.withLock { items.append(item) } }
            func snapshot() -> [String] { lock.withLock { items } }
        }
        let ackLog = EventLog()
        let fallbackLog = EventLog()

        let client = RemoteDesktopUdpClient()
        defer { client.stop() }
        client.steadyKeepaliveTickInterval = 50
        client.connect(offer: RemoteDesktopUdpOffer(
            sessionKey: keyB64,
            token: token,
            candidates: [RemoteDesktopUdpCandidate(address: "127.0.0.1", port: hostPort, family: "ipv4")],
            supportsDirectControl: true
        ))

        // Activate UDP client via loopback PING -> PONG
        var peerStorage = sockaddr_storage()
        var peerLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
        var buf = [UInt8](repeating: 0, count: 1500)
        let probeBytes = withUnsafeMutablePointer(to: &peerStorage) { sPtr in
            sPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.recvfrom(hostSock, &buf, buf.count, 0, saPtr, &peerLen)
            }
        }
        #expect(probeBytes > 0)
        let probeData = Data(bytes: buf, count: probeBytes)
        let probe = try #require(try? RemoteDesktopUdpPacket.decodeHandshakeWithSeq(
            probeData,
            expectedType: RemoteDesktopUdpPacket.pingType,
            key: key,
            expectedToken: token
        ))
        let pong = try RemoteDesktopUdpPacket.encodePing(
            token: token,
            key: key,
            clientSeq: probe.clientSeq,
            packetType: RemoteDesktopUdpPacket.pongType
        )
        withUnsafePointer(to: &peerStorage) { sPtr in
            sPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                pong.withUnsafeBytes { raw in
                    if let base = raw.baseAddress {
                        _ = Darwin.sendto(hostSock, base, raw.count, 0, saPtr, peerLen)
                    }
                }
            }
        }
        try await Task.sleep(for: .milliseconds(35))

        func decodeDirectControlPacket(_ data: Data) -> (seq: UInt32, label: String)? {
            guard data.count > 8 + 12 + tokenBytes.count + 4 + 16,
                  data[4] == RemoteDesktopUdpPacket.controlType else {
                return nil
            }
            let header = data.subdata(in: 0..<8)
            guard let nonce = try? AES.GCM.Nonce(data: data.subdata(in: 8..<20)),
                  let box = try? AES.GCM.SealedBox(
                      nonce: nonce,
                      ciphertext: data.subdata(in: 20..<(data.count - 16)),
                      tag: data.subdata(in: (data.count - 16)..<data.count)
                  ),
                  let plain = try? AES.GCM.open(box, using: key, authenticating: header),
                  plain.starts(with: tokenBytes) else {
                return nil
            }
            let seqStart = tokenBytes.count
            var seqBE: UInt32 = 0
            _ = withUnsafeMutableBytes(of: &seqBE) { dst in
                plain.copyBytes(to: dst, from: seqStart..<(seqStart + 4))
            }
            let jsonSlice = plain.subdata(in: (seqStart + 4)..<plain.count)
            let obj = (try? JSONSerialization.jsonObject(with: jsonSlice)) as? [String: Any]
            return (UInt32(bigEndian: seqBE), (obj?["op"] as? String) ?? "")
        }

        func receiveNextDirectControl() -> (seq: UInt32, label: String)? {
            for _ in 0..<8 {
                let n = Darwin.recv(hostSock, &buf, buf.count, 0)
                guard n > 0 else { return nil }
                let pkt = Data(bytes: buf, count: n)
                if let dec = decodeDirectControlPacket(pkt) {
                    return dec
                }
            }
            return nil
        }

        func sendControlAck(seq: UInt32) throws {
            let ack = try RemoteDesktopUdpPacket.encodePing(
                token: token,
                key: key,
                clientSeq: seq,
                packetType: RemoteDesktopUdpPacket.controlAckType
            )
            withUnsafePointer(to: &peerStorage) { sPtr in
                sPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    ack.withUnsafeBytes { raw in
                        if let base = raw.baseAddress {
                            _ = Darwin.sendto(hostSock, base, raw.count, 0, saPtr, peerLen)
                        }
                    }
                }
            }
        }

        // 1. Enqueue `down` and `up` back-to-back, DROP the initial `down` datagram (no ACK):
        //    Host MUST receive `down` retransmission (same seq!) BEFORE `up` is ever transmitted!
        let downData = try JSONSerialization.data(withJSONObject: ["op": "down:middle"])
        let upData = try JSONSerialization.data(withJSONObject: ["op": "up:middle"])
        client.sendDirectControl(
            jsonData: downData,
            requiresAck: true,
            onAcked: { ackLog.append("down") },
            onFallback: { fallbackLog.append("down") }
        )
        client.sendDirectControl(
            jsonData: upData,
            requiresAck: true,
            onAcked: { ackLog.append("up") },
            onFallback: { fallbackLog.append("up") }
        )

        let firstAttempt = try #require(receiveNextDirectControl())
        #expect(firstAttempt.label == "down:middle")
        #expect(ackLog.snapshot().isEmpty)

        // Do NOT ACK `firstAttempt` -> next packet on socket MUST be retransmission of `down:middle`, NEVER `up:middle`!
        let secondAttempt = try #require(receiveNextDirectControl())
        #expect(secondAttempt.label == "down:middle")
        #expect(secondAttempt.seq == firstAttempt.seq)

        // Now ACK `down:middle` -> `up:middle` immediately transmits next!
        try sendControlAck(seq: secondAttempt.seq)
        let upAttempt = try #require(receiveNextDirectControl())
        #expect(upAttempt.label == "up:middle")
        #expect(upAttempt.seq != secondAttempt.seq)
        try sendControlAck(seq: upAttempt.seq)
        try await Task.sleep(for: .milliseconds(25))
        #expect(ackLog.snapshot() == ["down", "up"])
        #expect(fallbackLog.snapshot().isEmpty)

        // 2. Total UDP blackhole (0 ACKs across all 3 retries):
        //    MUST drain `[blackhole:down, blackhole:up]` to `onFallback` in strict FIFO order and enter cooldown!
        let bhDown = try JSONSerialization.data(withJSONObject: ["op": "bh:down"])
        let bhUp = try JSONSerialization.data(withJSONObject: ["op": "bh:up"])
        let bhPost = try JSONSerialization.data(withJSONObject: ["op": "bh:post"])
        client.sendDirectControl(jsonData: bhDown, requiresAck: true, onFallback: { fallbackLog.append("bh:down") })
        client.sendDirectControl(jsonData: bhUp, requiresAck: true, onFallback: { fallbackLog.append("bh:up") })

        for _ in 0..<40 where fallbackLog.snapshot().count < 2 {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(fallbackLog.snapshot() == ["bh:down", "bh:up"])

        // During the 2s post-timeout cooldown, new reliable packets route straight to fallback in causal order
        client.sendDirectControl(jsonData: bhPost, requiresAck: true, onFallback: { fallbackLog.append("bh:post") })
        try await Task.sleep(for: .milliseconds(20))
        #expect(fallbackLog.snapshot() == ["bh:down", "bh:up", "bh:post"])
    }

    @Test("ADR-0158 Stage Plugin 6 Porcelain primitives, wrap-safe rotary dial ticks, gimbal-lock-free IMU quaternion delta, and surface/state lifecycle")
    @MainActor
    func adr0158StagePluginPrimitivesKinematicsAndLifecycle() throws {
        // 1. Bidirectional feature gating (`host.desktop.stage.plugins.v1` requires both sides + `host.desktop.stage.v1`)
        #expect(readyAdmitsDesktopStagePlugins([
            "hostFeatures": [hostRemoteDesktopFeature, hostDesktopStageFeature, hostDesktopStagePluginsFeature],
            "deviceFeatures": [hostRemoteDesktopFeature, hostDesktopStageFeature, hostDesktopStagePluginsFeature],
        ]))
        #expect(!readyAdmitsDesktopStagePlugins([
            "hostFeatures": [hostRemoteDesktopFeature, hostDesktopStageFeature],
            "deviceFeatures": [hostRemoteDesktopFeature, hostDesktopStageFeature, hostDesktopStagePluginsFeature],
        ]))

        // 2. Rotary dial wrap-safe tick math across `-pi / +pi` seam (24 detents/rev = pi/12 rad/tick)
        let cwWrap = computeStageDialAngleDeltaTicks(
            prevAngleRad: .pi - 0.10,
            nextAngleRad: -.pi + 0.20,
            accumulatedRad: 0.0
        )
        #expect(cwWrap.ticks == 1)
        let ccwWrap = computeStageDialAngleDeltaTicks(
            prevAngleRad: -.pi + 0.10,
            nextAngleRad: .pi - 0.20,
            accumulatedRad: 0.0
        )
        #expect(ccwWrap.ticks == -1)

        // 3. Gimbal-lock-free relative body-frame IMU orientation even when phone is held upright at 90 deg pitch!
        let s45 = sqrt(0.5)
        let anchorVertical90 = (w: s45, x: s45, y: 0.0, z: 0.0)
        // Panning 30 deg left around phone's body +Y axis (`q_current = q_anchor * q_body_yaw(30deg)`)
        let half30 = 15.0 * .pi / 180.0
        let cy = cos(half30), sy = sin(half30)
        let curPanned = (
            w: anchorVertical90.w * cy,
            x: anchorVertical90.x * cy,
            y: anchorVertical90.w * sy,
            z: anchorVertical90.x * sy
        )
        let relImu = computeStageRelativeImuDegrees(anchorQuat: anchorVertical90, currentQuat: curPanned)
        #expect(abs(relImu.yaw - 30.0) < 0.15)
        #expect(abs(relImu.pitch) < 0.15)
        #expect(abs(relImu.roll) < 0.15)

        // 4. RemoteDesktopController surface, state patch, 220ms slider echo guard, IMU & shuttle wire encoding, and teardown
        var sent: [[String: Any]] = []
        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.send = { msg in
            sent.append(msg)
            return true
        }
        desktop.setSupportsDesktopStage(true)
        desktop.setSupportsDesktopStagePlugins(true)
        #expect(desktop.startSession())
        let sid = try #require(desktop.activeSessionId)
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "activeSessionId": sid,
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "1", "name": "Stage", "width": 1440, "height": 900, "isPrimary": true]],
            "stage": ["mode": "stage", "backend": "cg_virtual_display", "activeWindowId": "w-1"],
        ])

        let rawSurfaceDict: [String: Any] = [
            "type": "host.desktop.stage.plugin.surface",
            "sessionId": sid,
            "revision": 1,
            "surface": [
                "pluginId": "blender-studio",
                "title": "Blender 3D 专业工作台",
                "titleEn": "Blender 3D Workstation",
                "shortTitle": "Blender 台",
                "shortTitleEn": "Blender",
                "status": ["id": "workspace_status", "actionId": "undo_action", "actionLabel": "撤销"],
                "sections": [
                    [
                        "id": "main",
                        "controls": [
                            ["kind": "imu", "id": "viewport_nav_pad", "label": "3D 视口导航", "tone": "accent"],
                            ["kind": "dial", "id": "transport_dial", "label": "飞梭", "shuttle": true, "unit": "f"],
                            ["kind": "slider", "id": "dof_fstop", "label": "景深", "min": 0.8, "max": 16.0, "step": 0.2, "unit": "f/", "precision": 1],
                            ["kind": "slider", "id": "subsurf_levels", "label": "视口细分", "min": 0, "max": 6, "step": 1, "unit": "lv", "precision": 0],
                            ["kind": "segmented", "id": "object_mode", "options": [["id": "OBJECT", "label": "物体"], ["id": "EDIT", "label": "编辑"], ["id": "SCULPT", "label": "雕刻"]]],
                            ["kind": "scrub", "id": "timeline_scrub", "label": "搓帧"],
                            ["kind": "button", "id": "auto_key_toggle", "label": "自动录帧", "behavior": "toggle"],
                        ],
                    ],
                ],
                "pinnedIds": ["auto_key_toggle"],
            ],
            "state": [
                "workspace_status": ["text": "Project.blend · Cube [物体] · F1/250", "tone": "neutral"],
                "dof_fstop": 2.4,
                "subsurf_levels": 0,
                "transport_dial": 1,
                "auto_key_toggle": true,
                "object_mode": "OBJECT",
            ],
        ]
        // Round-trip through real JSONSerialization (where JSON 0 and 1 become NSNumber that can bridge to Bool)
        let wireData = try JSONSerialization.data(withJSONObject: rawSurfaceDict)
        let wireDecoded = try #require(try JSONSerialization.jsonObject(with: wireData) as? [String: Any])
        desktop.consumeStagePluginSurface(wireDecoded)
        let surf = try #require(desktop.stagePluginSurface)
        #expect(surf.pluginId == "blender-studio")
        #expect(surf.sections.first?.controls.count == 7)
        if case .slider(let dofCtrl) = surf.sections[0].controls[2] {
            #expect(dofCtrl.formattedValue(1.4) == "f/1.4")
        } else {
            Issue.record("Expected dof_fstop slider at index 2")
        }
        if case .slider(let subCtrl) = surf.sections[0].controls[3] {
            #expect(subCtrl.min == 0.0)
            #expect(subCtrl.step == 1.0)
            #expect(subCtrl.formattedValue(0) == "0 lv")
        } else {
            Issue.record("Expected subsurf_levels slider with min=0, step=1 to survive JSONSerialization")
        }
        #expect(desktop.stagePluginState["subsurf_levels"] == .number(0))
        #expect(desktop.stagePluginState["transport_dial"] == .number(1))
        #expect(desktop.stagePluginState["auto_key_toggle"] == .bool(true))

        // Local slider drag sets optimistic value & guards against stale server patch within 220ms
        sent.removeAll()
        desktop.sendStagePluginAction(controlId: "dof_fstop", event: .change, value: .number(1.2))
        #expect(desktop.stagePluginState["dof_fstop"]?.numberValue == 1.2)
        desktop.consumeStagePluginState([
            "type": "host.desktop.stage.plugin.state",
            "sessionId": sid,
            "pluginId": "blender-studio",
            "revision": 2,
            "patch": ["dof_fstop": 2.4, "auto_key_toggle": true],
            "notice": "已开启自动录帧",
        ])
        #expect(desktop.stagePluginState["dof_fstop"]?.numberValue == 1.2)
        #expect(desktop.stagePluginState["auto_key_toggle"]?.boolValue == true)
        #expect(desktop.stageNotice == "已开启自动录帧")

        // IMU down -> imu sample -> up & shuttle brake=0 serialize properly
        sent.removeAll()
        desktop.sendStagePluginAction(controlId: "director_imu", event: .down)
        desktop.sendStagePluginAction(
            controlId: "director_imu",
            event: .imu,
            imu: StagePluginImuSample(pitch: 14.5, yaw: -22.0, roll: 2.5)
        )
        desktop.sendStagePluginAction(controlId: "director_imu", event: .up)
        desktop.sendStagePluginAction(controlId: "transport_dial", event: .shuttle, value: .number(0))

        let pluginActions = sent.filter { ($0["type"] as? String) == "host.desktop.stage.plugin.action" }
        #expect(pluginActions.map { $0["event"] as? String ?? "" } == ["down", "imu", "up", "shuttle"])
        let imuDict = try #require(pluginActions[1]["imu"] as? [String: Double])
        #expect(imuDict["yaw"] == -22.0)

        // Null surface clears plugin state cleanly
        desktop.consumeStagePluginSurface([
            "type": "host.desktop.stage.plugin.surface",
            "sessionId": sid,
            "revision": 5,
            "surface": NSNull(),
            "state": [:],
        ])
        #expect(desktop.stagePluginSurface == nil)
        #expect(desktop.stagePluginState.isEmpty)
        desktop.stopSession(sendStop: false)
    }

    @Test("Stage switching curtain confirms on post-switch windowId transitions without process-name heuristics")
    func stageSwitchingCurtainWindowTransitionConfirmation() {
        let chromeLnk = "C:\\Users\\demo\\TaskBar\\Google Chrome.lnk"
        // 1. App launch from empty Stage (`originWindowId == nil`) confirms as soon as any staged windowId arrives
        let emptyLaunch = StageSwitchingTarget(
            appId: chromeLnk,
            bundleId: chromeLnk,
            appName: "Google Chrome",
            windowId: nil,
            originWindowId: nil,
            pid: nil,
            iconPngBase64: nil
        )
        #expect(!shouldConfirmStageSwitch(target: emptyLaunch, activeWindowId: nil))
        #expect(!shouldConfirmStageSwitch(target: emptyLaunch, activeWindowId: ""))
        #expect(shouldConfirmStageSwitch(target: emptyLaunch, activeWindowId: "28314078"))

        // 2. App launch / new_window from occupied Stage (`originWindowId == "win-prev"`) ignores stale pre-switch windowId
        let occupiedLaunch = StageSwitchingTarget(
            appId: chromeLnk,
            bundleId: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            appName: "Google Chrome",
            windowId: nil,
            originWindowId: "win-prev",
            pid: 23304,
            iconPngBase64: nil
        )
        #expect(!shouldConfirmStageSwitch(target: occupiedLaunch, activeWindowId: "win-prev"))
        #expect(
            !shouldConfirmStageSwitch(
                target: occupiedLaunch,
                activeWindowId: "win-late-unity",
                activeBundleId: "D:\\Unity\\Hub\\Editor\\2022.3.62f1\\Editor\\Unity.exe"
            )
        )
        #expect(
            shouldConfirmStageSwitch(
                target: occupiedLaunch,
                activeWindowId: "28314078",
                activeBundleId: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
            )
        )

        let blenderLauncherTarget = StageSwitchingTarget(
            appId: "D:\\Blender\\blender-launcher.exe",
            bundleId: "D:\\Blender\\blender-launcher.exe",
            appName: "Blender",
            windowId: nil,
            originWindowId: "win-prev",
            pid: nil,
            iconPngBase64: nil
        )
        #expect(
            shouldConfirmStageSwitch(
                target: blenderLauncherTarget,
                activeWindowId: "win-blender",
                activeBundleId: "D:\\Blender\\blender.exe"
            )
        )

        // 3. Window-targeted focus (`windowId == "win-chrome-2"`) ignores another window of the same app (`"win-chrome-1"`)
        let windowFocus = StageSwitchingTarget(
            appId: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            bundleId: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            appName: "chrome",
            windowId: "win-chrome-2",
            originWindowId: "win-chrome-1",
            pid: 23304,
            iconPngBase64: nil
        )
        #expect(!shouldConfirmStageSwitch(target: windowFocus, activeWindowId: "win-chrome-1"))
        #expect(shouldConfirmStageSwitch(target: windowFocus, activeWindowId: "win-chrome-2"))
    }
}
