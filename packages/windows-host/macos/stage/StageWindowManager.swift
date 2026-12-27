import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

// MARK: - Shared Stage Runtime & Capture Target

struct StageCaptureTarget: Equatable {
    let mode: String // "stage" | "desktop"
    let displayID: CGDirectDisplayID?
    let displayBounds: CGRect
    let windowID: CGWindowID?
    let pid: pid_t?
    let appName: String?
    let bundleId: String?
    var localShownArea: CGRect
    let viewport: CGSize
    var reflowCount: Int
    var lastMeasuredFrame: CGRect

    var globalShownArea: CGRect {
        localShownArea.offsetBy(dx: displayBounds.minX, dy: displayBounds.minY)
    }

    func mapNormalizedPoint(normX: Double, normY: Double) -> CGPoint {
        let area = globalShownArea
        let cx = max(0.0, min(1000.0, normX))
        let cy = max(0.0, min(1000.0, normY))
        let gx = Double(area.minX) + (cx / 1000.0) * Double(max(1.0, area.width - 1.0))
        let gy = Double(area.minY) + (cy / 1000.0) * Double(max(1.0, area.height - 1.0))
        return CGPoint(x: gx, y: gy)
    }

    func normalizeGlobalRect(_ rect: CGRect) -> [String: Double]? {
        let area = globalShownArea
        guard area.width > 0, area.height > 0 else { return nil }
        let clipped = rect.intersection(area)
        guard !clipped.isNull, !clipped.isEmpty else { return nil }
        let x = max(0.0, min(1000.0, ((Double(clipped.minX) - Double(area.minX)) / Double(area.width)) * 1000.0))
        let y = max(0.0, min(1000.0, ((Double(clipped.minY) - Double(area.minY)) / Double(area.height)) * 1000.0))
        let w = max(0.0, min(1000.0 - x, (Double(clipped.width) / Double(area.width)) * 1000.0))
        let h = max(0.0, min(1000.0 - y, (Double(clipped.height) / Double(area.height)) * 1000.0))
        return [
            "x": (x * 10.0).rounded() / 10.0,
            "y": (y * 10.0).rounded() / 10.0,
            "width": (w * 10.0).rounded() / 10.0,
            "height": (h * 10.0).rounded() / 10.0,
        ]
    }
}

final class StageRuntime: @unchecked Sendable {
    static let shared = StageRuntime()
    let lock = NSLock()

    var display: StageDisplay? = nil
    var activeTarget: StageCaptureTarget? = nil
    var mode: String = "desktop"
    var backend: String = "desktop"
    var viewport: CGSize = CGSize(width: 390, height: 844)
    var scale: Double = 2.0
    var openAppGeneration: UInt64 = 0
    var activeOpenAppGen: UInt64 = 0
    var lastRemoteInteractionAtMs: UInt64 = 0

    func markRemoteInteraction() {
        lock.lock()
        lastRemoteInteractionAtMs = monotonicMillis()
        lock.unlock()
    }

    func hasRecentRemoteInteraction(withinMs: UInt64 = 2_800) -> Bool {
        lock.lock()
        let last = lastRemoteInteractionAtMs
        let active = mode == "stage"
        lock.unlock()
        guard active, last > 0 else { return false }
        let now = monotonicMillis()
        return now >= last ? (now - last <= withinMs) : true
    }

    func currentTarget() -> StageCaptureTarget? {
        lock.lock()
        defer { lock.unlock() }
        return activeTarget
    }

    func currentDisplay() -> StageDisplay? {
        lock.lock()
        defer { lock.unlock() }
        return display
    }

    func updateTarget(_ target: StageCaptureTarget?) {
        lock.lock()
        activeTarget = target
        lock.unlock()
    }

    func nextOpenAppGeneration() -> UInt64 {
        lock.lock()
        openAppGeneration &+= 1
        activeOpenAppGen = 0
        let gen = openAppGeneration
        lock.unlock()
        return gen
    }

    func beginOpenAppGeneration() -> UInt64 {
        lock.lock()
        openAppGeneration &+= 1
        activeOpenAppGen = openAppGeneration
        let gen = openAppGeneration
        lock.unlock()
        return gen
    }

    func finishOpenAppGeneration(_ gen: UInt64) {
        lock.lock()
        if activeOpenAppGen == gen {
            activeOpenAppGen = 0
        }
        lock.unlock()
    }

    func hasInFlightOpenApp() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeOpenAppGen != 0 && activeOpenAppGen == openAppGeneration
    }

    func isOpenAppGenerationCurrent(_ gen: UInt64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return openAppGeneration == gen
    }
}

// MARK: - AX Window Identity & Utilities

func stageAXWindowID(_ window: AXUIElement) -> CGWindowID? {
    enum Bridge {
        typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
        static let getWindow = dlsym(dlopen(nil, RTLD_LAZY), "_AXUIElementGetWindow").map {
            unsafeBitCast($0, to: GetWindow.self)
        }
    }
    var id = kCGNullWindowID
    guard Bridge.getWindow?(window, &id) == .success, id != kCGNullWindowID else {
        return nil
    }
    return id
}

func stageAXApplication(_ pid: pid_t) -> AXUIElement {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.08)
    return app
}

func stageAXValue(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
}

func stageAXElement(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
    guard let value = stageAXValue(element, attribute),
          CFGetTypeID(value) == AXUIElementGetTypeID() else {
        return nil
    }
    return (value as! AXUIElement)
}

func stageAXRole(_ element: AXUIElement) -> String {
    axCopyString(element, kAXRoleAttribute as String) ?? ""
}

func stageIsDialogPanel(_ window: AXUIElement) -> Bool {
    let identifier = axCopyString(window, kAXIdentifierAttribute as String)
    return identifier == "open-panel" ||
        identifier == "save-panel" ||
        axCopyBool(window, kAXModalAttribute as String) == true ||
        (stageAXElement(window, kAXCancelButtonAttribute as String) != nil &&
            stageAXElement(window, kAXFullScreenButtonAttribute as String) == nil)
}

func stageIsStandardWindow(_ window: AXUIElement) -> Bool {
    guard stageAXRole(window) == "AXWindow",
          axCopyString(window, kAXSubroleAttribute as String) == kAXStandardWindowSubrole as String else {
        return false
    }
    return !stageIsDialogPanel(window)
}

/// Primary stageable top-level window fallback when an app has no regular document window
/// (e.g. `Preview` / `QuickTime Player` opening a standalone `"打开"` file chooser `id=open-panel`,
/// or an app opening a Welcome / Sign-In / fixed-size Settings dialog without a green zoom button).
/// Excludes borderless buttonless splash banners (e.g. JetBrains / JVM startup splash screens).
func stageIsStageablePrimaryWindow(_ window: AXUIElement) -> Bool {
    guard stageAXRole(window) == "AXWindow" else { return false }
    let subrole = axCopyString(window, kAXSubroleAttribute as String) ?? ""
    if subrole == "AXFloatingWindow" || subrole == "AXSheet" || subrole == "AXUnknown" {
        return false
    }
    guard subrole == (kAXStandardWindowSubrole as String) ||
          subrole == "AXDialog" ||
          subrole == "AXSystemDialog" else {
        return false
    }
    if let bounds = axCopyBounds(window), (bounds.width < 160 || bounds.height < 120) {
        return false
    }
    let hasControl = stageAXElement(window, kAXCloseButtonAttribute as String) != nil ||
        stageAXElement(window, kAXMinimizeButtonAttribute as String) != nil ||
        stageAXElement(window, kAXFullScreenButtonAttribute as String) != nil ||
        stageAXElement(window, kAXCancelButtonAttribute as String) != nil ||
        stageAXElement(window, kAXDefaultButtonAttribute as String) != nil
    if hasControl {
        return true
    }
    // Frameless Electron / Tauri / Flutter windows (e.g. QQ login, Clash Verge) and Apple first-launch
    // onboarding dialogs (e.g. Freeform "欢迎使用无边记" AXDialog at layer=8 with inner SwiftUI "继续" button)
    // lack standard traffic-light attributes: accept when subrole is standard/dialog and sizable (>= 240 x 180).
    // Borderless JVM/JetBrains startup splash screens have subrole == "AXUnknown" and were already rejected above.
    if let bounds = axCopyBounds(window) {
        return bounds.width >= 240 && bounds.height >= 180
    }
    return false
}

func stageIsPanel(_ element: AXUIElement) -> Bool {
    let role = stageAXRole(element)
    if role == "AXSheet" || role == "AXDrawer" { return true }
    guard role == "AXWindow" else { return false }
    let subrole = axCopyString(element, kAXSubroleAttribute as String) ?? ""
    return ["AXSheet", "AXDialog", "AXSystemDialog", "AXFloatingWindow"].contains(subrole) || stageIsDialogPanel(element)
}

func stageCGFrame(_ row: [String: Any]) -> CGRect? {
    guard let dict = row[kCGWindowBounds as String] as? NSDictionary else { return nil }
    var rect = CGRect.zero
    guard CGRectMakeWithDictionaryRepresentation(dict as CFDictionary, &rect), stageValidFrame(rect) else {
        return nil
    }
    return rect
}

func stageWait(until deadlineMs: UInt64, pollMs: UInt64 = 15, _ condition: () -> Bool) -> Bool {
    if condition() { return true }
    while monotonicMillis() < deadlineMs {
        let remaining = deadlineMs - monotonicMillis()
        let sleepMs = min(pollMs, remaining)
        if sleepMs > 0 {
            usleep(useconds_t(sleepMs * 1_000))
        }
        if condition() { return true }
    }
    return condition()
}

struct StageWindowIdentity: Equatable {
    let id: CGWindowID
    let pid: pid_t

    func info() -> [String: Any]? {
        guard let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]] else {
            return nil
        }
        return rows.first { row in
            (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value == id &&
                (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
        }
    }

    func frame() -> CGRect? {
        info().flatMap(stageCGFrame)
    }

    func owns(_ window: AXUIElement) -> Bool {
        var owner: pid_t = 0
        guard AXUIElementGetPid(window, &owner) == .success, owner == pid else { return false }
        return stageAXWindowID(window) == id
    }

    func resolve() -> AXUIElement? {
        guard AXIsProcessTrusted() else { return nil }
        let appAx = stageAXApplication(pid)
        for win in axCopyChildren(appAx, kAXWindowsAttribute as String) {
            AXUIElementSetMessagingTimeout(win, 0.05)
            if owns(win) {
                return win
            }
        }
        return nil
    }
}

// MARK: - Stage Window Manager (Optimistic Placement & Window Actions)

final class StageWindowManager: @unchecked Sendable {
    static let shared = StageWindowManager()

    private struct OriginalWindowMeta {
        let frame: CGRect
        let wasMinimized: Bool
        let wasFullScreen: Bool
    }

    private struct SettledViewportKey: Hashable {
        let windowId: CGWindowID
        let viewportWidth: Int
        let viewportHeight: Int
    }

    private var settledSizes: [SettledViewportKey: CGSize] = [:]

    private func resolvePid(windowId: CGWindowID, explicitPid: pid_t?) -> pid_t? {
        if let p = explicitPid, p > 0 { return p }
        guard let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId) as? [[String: Any]],
              let row = rows.first,
              let p = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              p > 0 else {
            return nil
        }
        return pid_t(p)
    }

    private func appHidden(_ app: NSRunningApplication) -> Bool {
        axCopyBool(stageAXApplication(app.processIdentifier), kAXHiddenAttribute as String) ?? app.isHidden
    }

    private func setWindowFrame(_ element: AXUIElement, to rect: CGRect, moveFirst: Bool) {
        var point = rect.origin
        var size = rect.size
        guard let pVal = AXValueCreate(.cgPoint, &point),
              let sVal = AXValueCreate(.cgSize, &size) else {
            return
        }
        if moveFirst {
            _ = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, pVal)
            _ = AXUIElementSetAttributeValue(element, kAXSizeAttribute as CFString, sVal)
            _ = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, pVal)
        } else {
            _ = AXUIElementSetAttributeValue(element, kAXSizeAttribute as CFString, sVal)
            _ = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, pVal)
        }
    }

    private func attachedPanelRect(for identity: StageWindowIdentity, window: AXUIElement, frame: CGRect, displayBounds: CGRect) -> CGRect? {
        var panelUnion: CGRect? = nil
        for child in axCopyChildren(window).prefix(24) {
            AXUIElementSetMessagingTimeout(child, 0.03)
            guard stageIsPanel(child),
                  let rect = axCopyBounds(child),
                  stageValidFrame(rect),
                  rect.intersects(displayBounds) else {
                continue
            }
            panelUnion = panelUnion?.union(rect) ?? rect
        }
        let appAx = stageAXApplication(identity.pid)
        if let focused = stageAXElement(appAx, kAXFocusedWindowAttribute as String),
           !CFEqual(focused, window),
           stageIsPanel(focused),
           let rect = axCopyBounds(focused),
           stageValidFrame(rect),
           rect.intersects(frame) && rect.intersects(displayBounds) {
            panelUnion = panelUnion?.union(rect) ?? rect
        }
        return panelUnion
    }

    private func prepareWindowOnce(
        identity: StageWindowIdentity,
        axWindow: inout AXUIElement?
    ) -> (ready: Bool, meta: OriginalWindowMeta?) {
        guard let app = NSRunningApplication(processIdentifier: identity.pid), !app.isTerminated else {
            return (false, nil)
        }
        let preFrame = identity.frame() ?? axWindow.flatMap(axCopyBounds) ?? .zero
        var wasMinimized = false
        var wasFullScreen = false

        // Cross-space windows can be absent from AXWindows until app activates once.
        if axWindow == nil, identity.info() != nil {
            _ = runOnMainSync { app.activate(options: [.activateIgnoringOtherApps]) }
            _ = stageWait(until: monotonicMillis() + 250) {
                axWindow = identity.resolve()
                return axWindow != nil
            }
        }

        if appHidden(app) {
            let appAx = stageAXApplication(identity.pid)
            if AXUIElementSetAttributeValue(appAx, kAXHiddenAttribute as CFString, kCFBooleanFalse) != .success {
                _ = runOnMainSync { app.unhide() }
            }
            _ = stageWait(until: monotonicMillis() + 400) {
                !app.isTerminated && !self.appHidden(app)
            }
            if axWindow == nil {
                axWindow = identity.resolve()
            }
        }

        if let win = axWindow {
            if axCopyBool(win, kAXMinimizedAttribute as String) == true {
                wasMinimized = true
                _ = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                _ = stageWait(until: monotonicMillis() + 450) {
                    axCopyBool(win, kAXMinimizedAttribute as String) != true
                }
            }
            if axCopyBool(win, "AXFullScreen") == true {
                wasFullScreen = true
                _ = AXUIElementSetAttributeValue(win, "AXFullScreen" as CFString, kCFBooleanFalse)
                _ = stageWait(until: monotonicMillis() + 800) {
                    axCopyBool(win, "AXFullScreen") != true
                }
                axWindow = identity.resolve() ?? win
            }
        }

        let capturedFrame = stageValidFrame(preFrame) ? preFrame : (identity.frame() ?? axWindow.flatMap(axCopyBounds) ?? .zero)
        let meta = stageValidFrame(capturedFrame)
            ? OriginalWindowMeta(frame: capturedFrame, wasMinimized: wasMinimized, wasFullScreen: wasFullScreen)
            : nil
        return (!app.isTerminated && (identity.info() != nil || axWindow != nil), meta)
    }

    private func placeWindowOptimistically(
        identity: StageWindowIdentity,
        viewport: CGSize,
        area: StageDisplayArea,
        previousTarget: StageCaptureTarget?
    ) -> (geometry: StageWindowGeometry, localShownArea: CGRect, meta: OriginalWindowMeta?)? {
        var axWin = identity.resolve()
        let prep = prepareWindowOnce(identity: identity, axWindow: &axWin)
        guard prep.ready else { return nil }

        guard let win = axWin else {
            // AX unavailable (e.g., permission or non-AX surface): read CG bounds if already on display.
            guard let cgFrame = identity.frame(),
                  let local = area.clampedLocalCrop(cgFrame) else {
                return nil
            }
            return (StageWindowGeometry(frame: cgFrame), local, prep.meta)
        }

        let currentFrame = identity.frame() ?? axCopyBounds(win) ?? .zero
        let alreadyOnVirtual = area.bounds.contains(CGPoint(x: currentFrame.midX, y: currentFrame.midY))

        // Park the outgoing staged window into the off-crop bottom-right corner of the virtual display
        // so translucent vibrancy sidebars on the newly staged window never bleed the old window behind them,
        // without flashing the outgoing window back onto the physical display.
        if let prev = previousTarget,
           prev.mode == "stage",
           let prevWid = prev.windowID,
           let prevPid = prev.pid,
           prevWid != identity.id {
            if let prevAx = StageWindowIdentity(id: prevWid, pid: prevPid).resolve() {
                var parkOrigin = CGPoint(
                    x: max(area.bounds.minX + 16, area.bounds.maxX - 48),
                    y: max(area.bounds.minY + 40, area.bounds.maxY - 48)
                )
                if let pVal = AXValueCreate(.cgPoint, &parkOrigin) {
                    _ = AXUIElementSetAttributeValue(prevAx, kAXPositionAttribute as CFString, pVal)
                }
            }
        }

        let cacheKey = SettledViewportKey(
            windowId: identity.id,
            viewportWidth: Int(viewport.width.rounded()),
            viewportHeight: Int(viewport.height.rounded())
        )

        // Reuse known minWidth-settled size for (windowId, viewport) so revisits fit in 1 pass instead of 2.
        var desiredRect = stageFitFrame(viewport: viewport, in: area.usable)
        if let cachedSize = settledSizes[cacheKey], cachedSize.width >= 100, cachedSize.height >= 100 {
            desiredRect = stageFitFrame(
                viewport: viewport,
                in: area.usable,
                after: StageWindowGeometry(frame: CGRect(origin: area.usable.origin, size: cachedSize))
            )
        } else if let prev = previousTarget,
                  prev.windowID == identity.id,
                  prev.pid == identity.pid,
                  prev.viewport == viewport,
                  alreadyOnVirtual,
                  stageValidFrame(currentFrame) {
            desiredRect = stageFitFrame(viewport: viewport, in: area.usable, after: StageWindowGeometry(frame: currentFrame))
        }

        // Activate and raise before/with frame commit so WindowServer prioritizes this window immediately.
        _ = runOnMainSync {
            NSRunningApplication(processIdentifier: identity.pid)?.activate(options: [.activateIgnoringOtherApps])
        }
        setWindowFrame(win, to: desiredRect, moveFirst: !alreadyOnVirtual)
        _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)

        // Fast settle check (<= 55ms, 10ms poll): exit immediately once inside virtual display and either
        // matches desiredRect or two consecutive polls return the same clamped WindowServer frame.
        var previousPolledFrame: CGRect? = nil
        _ = stageWait(until: monotonicMillis() + 55, pollMs: 10) {
            guard let f = identity.frame() ?? axCopyBounds(win) else { return false }
            let inBounds = area.bounds.contains(CGPoint(x: f.minX + 4, y: f.minY + 4))
            guard inBounds else {
                previousPolledFrame = f
                return false
            }
            if stageSameFrame(f, desiredRect, tolerance: 2.0) {
                return true
            }
            if let last = previousPolledFrame, stageSameFrame(f, last, tolerance: 0.5) {
                return true
            }
            previousPolledFrame = f
            return false
        }

        var actualFrame = identity.frame() ?? axCopyBounds(win) ?? desiredRect
        var panel = attachedPanelRect(for: identity, window: win, frame: actualFrame, displayBounds: area.bounds)
        var geom = StageWindowGeometry(frame: actualFrame, panel: panel)

        // If the app enforced a minimum width/height larger than the trial viewport, do ONE fast proportional refit.
        let refit = stageFitFrame(viewport: viewport, in: area.usable, after: geom)
        if !stageSameFrame(actualFrame, refit, tolerance: 2.0) &&
            (actualFrame.width > desiredRect.width + 2.0 || actualFrame.height > desiredRect.height + 2.0 || panel != nil) {
            setWindowFrame(win, to: refit, moveFirst: false)
            var prevRefitPoll: CGRect? = nil
            _ = stageWait(until: monotonicMillis() + 40, pollMs: 10) {
                guard let f = identity.frame() ?? axCopyBounds(win) else { return false }
                if stageSameFrame(f, refit, tolerance: 2.0) { return true }
                if let last = prevRefitPoll, stageSameFrame(f, last, tolerance: 0.5) { return true }
                prevRefitPoll = f
                return false
            }
            actualFrame = identity.frame() ?? axCopyBounds(win) ?? actualFrame
            panel = attachedPanelRect(for: identity, window: win, frame: actualFrame, displayBounds: area.bounds)
            geom = StageWindowGeometry(frame: actualFrame, panel: panel)
        }

        if stageValidFrame(geom.visible) {
            settledSizes[cacheKey] = geom.visible.size
        }

        let localCrop = area.localCrop(geom.visible)
            ?? area.clampedLocalCrop(geom.visible)
            ?? CGRect(origin: area.usable.origin.applying(CGAffineTransform(translationX: -area.bounds.minX, y: -area.bounds.minY)),
                      size: desiredRect.size)
        return (geom, localCrop, prep.meta)
    }

    private func discoverFrontmostStandardWindow() -> StageWindowIdentity? {
        let regularApps: [pid_t: String] = runOnMainSync {
            var map: [pid_t: String] = [:]
            for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular && !app.isTerminated {
                map[app.processIdentifier] = app.bundleIdentifier ?? ""
            }
            return map
        }
        guard !regularApps.isEmpty,
              let rawList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        let ownPid = getpid()
        let axTrusted = AXIsProcessTrusted()
        var axStandardCache: [pid_t: Set<CGWindowID>] = [:]
        func isStandard(pid: pid_t, windowId: CGWindowID) -> Bool {
            guard axTrusted else { return true }
            if let cached = axStandardCache[pid] {
                return cached.contains(windowId)
            }
            var set = Set<CGWindowID>()
            let deadline = monotonicMillis() + 90
            for win in axCopyChildren(stageAXApplication(pid), kAXWindowsAttribute as String) {
                guard monotonicMillis() < deadline else { break }
                AXUIElementSetMessagingTimeout(win, 0.035)
                if stageIsStandardWindow(win), let wid = stageAXWindowID(win) {
                    set.insert(wid)
                }
            }
            axStandardCache[pid] = set
            return set.isEmpty || set.contains(windowId)
        }

        var fallbackHostCandidate: StageWindowIdentity? = nil
        for entry in rawList {
            let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            guard layer == 0 else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.01 else { continue }
            let pid = pid_t((entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
            guard pid > 0, pid != ownPid, let bundleId = regularApps[pid] else { continue }
            let winNum = CGWindowID((entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0)
            guard winNum != kCGNullWindowID,
                  let rect = stageCGFrame(entry),
                  rect.width >= 120,
                  rect.height >= 120,
                  isStandard(pid: pid, windowId: winNum) else {
                continue
            }
            let candidate = StageWindowIdentity(id: winNum, pid: pid)
            if bundleId == "com.orbis.host" {
                if fallbackHostCandidate == nil {
                    fallbackHostCandidate = candidate
                }
                continue
            }
            return candidate
        }
        return fallbackHostCandidate
    }

    // MARK: - `stage.configure`

    func handleConfigure(
        params: [String: Any],
        stream: StreamController,
        observer: StageObserver,
        writer: PacketWriter? = nil,
        bumpGeneration: Bool = true
    ) -> Result<[String: Any], HelperError> {
        let runtime = StageRuntime.shared
        if bumpGeneration {
            _ = runtime.nextOpenAppGeneration()
        }

        let requestedMode = ((params["stageMode"] as? String) ?? "desktop").lowercased()
        if requestedMode != "stage" {
            exitStage(stream: stream, observer: observer)
            return .success([
                "ok": true,
                "stageMode": "desktop",
                "backend": "desktop",
                "activeWindowId": NSNull(),
                "displayId": NSNull(),
                "privacyCoverActive": false,
            ])
        }

        var viewport = runtime.viewport
        var scale = runtime.scale
        if let vp = params["viewportPoints"] as? [String: Any] {
            let w = (vp["width"] as? NSNumber)?.doubleValue ?? Double(viewport.width)
            let h = (vp["height"] as? NSNumber)?.doubleValue ?? Double(viewport.height)
            let s = (vp["scale"] as? NSNumber)?.doubleValue ?? scale
            if w > 0, h > 0 {
                viewport = CGSize(width: max(120, min(8192, w)), height: max(120, min(8192, h)))
            }
            scale = max(1.0, min(4.0, s))
        }
        runtime.lock.lock()
        runtime.viewport = viewport
        runtime.scale = scale
        let existingDisplay = runtime.display
        let previousTarget = runtime.activeTarget
        runtime.lock.unlock()

        let allowVirtual = (params["allowVirtualDisplay"] as? Bool) ?? true
        let activeDisplay: StageDisplay?
        if let existing = existingDisplay, existing.isReady {
            activeDisplay = existing
        } else if allowVirtual {
            activeDisplay = StageDisplay.create(scale: scale)
        } else {
            activeDisplay = nil
        }

        guard let vdisplay = activeDisplay,
              let area = StageDisplayArea(vdisplay) else {
            exitStage(stream: stream, observer: observer)
            return .success([
                "ok": true,
                "stageMode": "desktop",
                "backend": "desktop",
                "activeWindowId": NSNull(),
                "displayId": NSNull(),
            ])
        }

        runtime.lock.lock()
        runtime.display = vdisplay
        runtime.mode = "stage"
        runtime.backend = "cg_virtual_display"
        runtime.lock.unlock()

        let explicitTargetCleared = (params["targetWindowId"] is NSNull)
        let rawTargetWinId: String? = {
            if explicitTargetCleared { return nil }
            if let s = params["targetWindowId"] as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                return t.isEmpty ? nil : t
            }
            if let n = params["targetWindowId"] as? NSNumber {
                return n.stringValue
            }
            if let prevId = previousTarget?.windowID, prevId != kCGNullWindowID {
                return String(prevId)
            }
            return nil
        }()
        let explicitPid = (params["pid"] as? NSNumber).map { pid_t($0.int32Value) }
        let wantPrivacyCover = (params["privacyCover"] as? Bool) ?? StagePrivacyCover.shared.isRequested

        // Fast-path: if only privacyCover changed while active target & viewport match, avoid re-placing window.
        if let prev = previousTarget,
           prev.mode == "stage",
           prev.displayID == vdisplay.id,
           stageSameFrame(CGRect(origin: .zero, size: prev.viewport), CGRect(origin: .zero, size: viewport)),
           let prevWin = prev.windowID,
           rawTargetWinId == String(prevWin),
           params["privacyCover"] != nil {
            let coverActive = StagePrivacyCover.shared.setEnabled(
                wantPrivacyCover,
                virtualDisplayId: vdisplay.id,
                writer: writer
            )
            var fastRes: [String: Any] = [
                "ok": true,
                "stageMode": "stage",
                "backend": "cg_virtual_display",
                "activeWindowId": String(prevWin),
                "displayId": String(vdisplay.id),
                "privacyCoverActive": coverActive,
                "shownArea": [
                    "x": Int(prev.localShownArea.minX.rounded()),
                    "y": Int(prev.localShownArea.minY.rounded()),
                    "width": max(1, Int(prev.localShownArea.width.rounded())),
                    "height": max(1, Int(prev.localShownArea.height.rounded())),
                ],
            ]
            if let pid = prev.pid { fastRes["activePid"] = Int(pid) }
            if let name = prev.appName, !name.isEmpty { fastRes["activeAppName"] = name }
            if let bid = prev.bundleId, !bid.isEmpty { fastRes["activeBundleId"] = bid }
            return .success(fastRes)
        }

        var activeWindowId: String? = nil
        var activePid: pid_t? = nil
        var activeAppName: String? = nil
        var activeBundleId: String? = nil
        var originalMeta: OriginalWindowMeta? = nil
        var localShownArea: CGRect
        var measuredFrame: CGRect = .zero

        if let rawId = rawTargetWinId, let winNum = CGWindowID(rawId), winNum != kCGNullWindowID {
            guard let pid = resolvePid(windowId: winNum, explicitPid: explicitPid) else {
                return .failure(HelperError(code: "window_not_found"))
            }
            let identity = StageWindowIdentity(id: winNum, pid: pid)
            guard let placed = placeWindowOptimistically(
                identity: identity,
                viewport: viewport,
                area: area,
                previousTarget: previousTarget
            ) else {
                return .failure(HelperError(code: "stage_place_window_failed"))
            }
            activeWindowId = String(winNum)
            activePid = pid
            localShownArea = placed.localShownArea
            measuredFrame = placed.geometry.frame
            originalMeta = placed.meta

            let appMeta: (name: String?, bundleId: String?) = runOnMainSync {
                let app = NSRunningApplication(processIdentifier: pid)
                return (app?.localizedName, app?.bundleIdentifier)
            }
            if Self.isSystemPromptAgent(bundleId: appMeta.bundleId) {
                activeAppName = (params["expectedAppName"] as? String) ?? appMeta.name
                activeBundleId = (params["expectedBundleId"] as? String) ?? appMeta.bundleId
            } else {
                activeAppName = appMeta.name
                activeBundleId = appMeta.bundleId
            }
        } else if !explicitTargetCleared,
                  let autoCandidate = discoverFrontmostStandardWindow(),
                  let placed = placeWindowOptimistically(
                      identity: autoCandidate,
                      viewport: viewport,
                      area: area,
                      previousTarget: previousTarget
                  ) {
            activeWindowId = String(autoCandidate.id)
            activePid = autoCandidate.pid
            localShownArea = placed.localShownArea
            measuredFrame = placed.geometry.frame
            originalMeta = placed.meta

            let appMeta: (name: String?, bundleId: String?) = runOnMainSync {
                let app = NSRunningApplication(processIdentifier: autoCandidate.pid)
                return (app?.localizedName, app?.bundleIdentifier)
            }
            activeAppName = appMeta.name
            activeBundleId = appMeta.bundleId
        } else {
            let defaultRect = stageFitFrame(viewport: viewport, in: area.usable)
            localShownArea = area.localCrop(defaultRect)
                ?? CGRect(origin: vdisplay.usableArea.origin, size: defaultRect.size)
        }

        let target = StageCaptureTarget(
            mode: "stage",
            displayID: vdisplay.id,
            displayBounds: area.bounds,
            windowID: activeWindowId.flatMap { CGWindowID($0) },
            pid: activePid,
            appName: activeAppName,
            bundleId: activeBundleId,
            localShownArea: localShownArea,
            viewport: viewport,
            reflowCount: 0,
            lastMeasuredFrame: measuredFrame
        )
        runtime.updateTarget(target)

        StageInput.shared.setStageAsciiKeyboard(true)
        if previousTarget?.mode == "stage" {
            StageCursor.shared.resetShape()
        } else {
            StageCursor.shared.reset()
        }
        let privacyCoverActive = StagePrivacyCover.shared.setEnabled(
            wantPrivacyCover,
            virtualDisplayId: vdisplay.id,
            writer: writer
        )
        _ = stream.applyStageCapture(target)
        observer.observe(target: target)

        var res: [String: Any] = [
            "ok": true,
            "stageMode": "stage",
            "backend": "cg_virtual_display",
            "activeWindowId": activeWindowId as Any? ?? NSNull(),
            "displayId": String(vdisplay.id),
            "privacyCoverActive": privacyCoverActive,
            "shownArea": [
                "x": Int(localShownArea.minX.rounded()),
                "y": Int(localShownArea.minY.rounded()),
                "width": max(1, Int(localShownArea.width.rounded())),
                "height": max(1, Int(localShownArea.height.rounded())),
            ],
        ]
        if let activePid { res["activePid"] = Int(activePid) }
        if let activeAppName, !activeAppName.isEmpty { res["activeAppName"] = activeAppName }
        if let activeBundleId, !activeBundleId.isEmpty { res["activeBundleId"] = activeBundleId }
        if let orig = originalMeta {
            res["originalFrame"] = [
                "x": Int(orig.frame.minX.rounded()),
                "y": Int(orig.frame.minY.rounded()),
                "width": max(1, Int(orig.frame.width.rounded())),
                "height": max(1, Int(orig.frame.height.rounded())),
            ]
            res["wasMinimized"] = orig.wasMinimized
            res["wasFullScreen"] = orig.wasFullScreen
        }
        return .success(res)
    }

    func exitStage(stream: StreamController, observer: StageObserver) {
        observer.stop()
        StagePrivacyCover.shared.teardown()
        StageCursor.shared.reset()
        StageInput.shared.setStageAsciiKeyboard(false)
        let runtime = StageRuntime.shared
        runtime.lock.lock()
        runtime.activeTarget = nil
        runtime.mode = "desktop"
        runtime.backend = "desktop"
        runtime.lastRemoteInteractionAtMs = 0
        let oldDisplay = runtime.display
        runtime.display = nil
        runtime.lock.unlock()
        settledSizes.removeAll()
        _ = stream.applyStageCapture(nil)
        _ = oldDisplay // Released after stream stops referencing virtual display.
    }

    /// Adopts a newly focused or newly spawned standard window (e.g., from App Menu `"新建窗口"`, `"设置…"`,
    /// `⌘N`/`⌘,`, or clicking an external link on the phone) directly onto the Stage virtual display and
    /// emits `focus_changed` with `originalFrame` + `shownArea` so Host `StageLedger` WAL-tracks it.
    func adoptFocusedWindowOnStage(
        windowId: CGWindowID,
        pid: pid_t,
        appName: String,
        bundleId: String,
        stream: StreamController,
        observer: StageObserver,
        writer: PacketWriter
    ) {
        guard windowId != kCGNullWindowID,
              let cur = StageRuntime.shared.currentTarget(),
              cur.mode == "stage",
              StageRuntime.shared.currentDisplay()?.isReady == true else {
            return
        }
        if cur.windowID == windowId && cur.pid == pid {
            return
        }
        let cfgParams: [String: Any] = [
            "stageMode": "stage",
            "targetWindowId": String(windowId),
            "pid": Int(pid),
        ]
        guard case .success(let res) = handleConfigure(
            params: cfgParams,
            stream: stream,
            observer: observer,
            writer: writer,
            bumpGeneration: false
        ) else {
            return
        }
        var event: [String: Any] = [
            "event": "stage.event",
            "eventKind": "focus_changed",
            "windowId": String(windowId),
            "pid": Int(pid),
        ]
        let resolvedName = (res["activeAppName"] as? String) ?? appName
        let resolvedBundle = (res["activeBundleId"] as? String) ?? bundleId
        if !resolvedName.isEmpty { event["appName"] = String(resolvedName.prefix(256)) }
        if !resolvedBundle.isEmpty { event["bundleId"] = String(resolvedBundle.prefix(256)) }
        if let shown = res["shownArea"] as? [String: Any] {
            event["shownArea"] = shown
        }
        if let orig = res["originalFrame"] as? [String: Any] {
            event["originalFrame"] = orig
            if let wasMin = res["wasMinimized"] as? Bool { event["wasMinimized"] = wasMin }
            if let wasFs = res["wasFullScreen"] as? Bool { event["wasFullScreen"] = wasFs }
        }
        writer.sendJsonObject(event)
    }

    // MARK: - `stage.window.action`

    func handleWindowAction(
        params: [String: Any],
        stream: StreamController,
        observer: StageObserver,
        writer: PacketWriter? = nil
    ) -> Result<[String: Any], HelperError> {
        let action = ((params["action"] as? String) ?? "").lowercased()
        switch action {
        case "focus":
            return handleActionFocus(params: params, stream: stream, observer: observer, writer: writer)
        case "open_app":
            return handleActionOpenApp(params: params, stream: stream, observer: observer, writer: writer)
        case "new_window":
            return handleActionNewWindow(params: params, stream: stream, observer: observer, writer: writer)
        case "close":
            return handleActionClose(params: params)
        case "restore":
            return handleActionRestore(params: params)
        default:
            return .failure(HelperError(code: "unsupported_stage_action"))
        }
    }

    private func handleActionFocus(
        params: [String: Any],
        stream: StreamController,
        observer: StageObserver,
        writer: PacketWriter? = nil
    ) -> Result<[String: Any], HelperError> {
        let rawWid = (params["windowId"] as? String) ?? (params["windowId"] as? NSNumber)?.stringValue
        guard let widStr = rawWid, let wid = CGWindowID(widStr), wid != kCGNullWindowID else {
            return .failure(HelperError(code: "invalid_window_id"))
        }
        let explicitPid = (params["pid"] as? NSNumber).map { pid_t($0.int32Value) }
        guard let pid = resolvePid(windowId: wid, explicitPid: explicitPid) else {
            return .failure(HelperError(code: "window_not_found"))
        }

        let runtime = StageRuntime.shared
        if runtime.currentDisplay()?.isReady == true {
            var cfgParams: [String: Any] = [
                "stageMode": "stage",
                "targetWindowId": String(wid),
                "pid": Int(pid),
            ]
            if let vp = params["viewportPoints"] {
                cfgParams["viewportPoints"] = vp
            }
            switch handleConfigure(params: cfgParams, stream: stream, observer: observer, writer: writer) {
            case .success(var res):
                res["action"] = "focus"
                res["windowId"] = String(wid)
                res["pid"] = Int(pid)
                return .success(res)
            case .failure(let err):
                return .failure(err)
            }
        }

        // Desktop mode fallback: activate and raise window directly.
        let identity = StageWindowIdentity(id: wid, pid: pid)
        var axWin = identity.resolve()
        let prep = prepareWindowOnce(identity: identity, axWindow: &axWin)
        guard prep.ready else { return .failure(HelperError(code: "window_not_found")) }
        if let win = axWin {
            _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
            _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
        }
        _ = runOnMainSync {
            NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps])
        }
        return .success([
            "ok": true,
            "action": "focus",
            "windowId": String(wid),
            "pid": Int(pid),
        ])
    }

    private func findExistingStandardWindow(
        bundleId: String?,
        appName: String?,
        pid: pid_t?,
        allowPrimaryDialogFallback: Bool = true
    ) -> (windowId: CGWindowID, pid: pid_t, appName: String, bundleId: String)? {
        let runningApps: [(pid: pid_t, name: String, bundleId: String)] = runOnMainSync {
            NSWorkspace.shared.runningApplications
                .filter { app in
                    guard !app.isTerminated else { return false }
                    if app.activationPolicy == .regular { return true }
                    if app.activationPolicy == .accessory {
                        return StageLauncher.isTopLevelUserAppPath(app.bundleURL?.path)
                    }
                    return false
                }
                .map { ($0.processIdentifier, $0.localizedName ?? "", $0.bundleIdentifier ?? "") }
        }
        let lowerBundle = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let lowerName = appName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let matchedPids: [pid_t: (name: String, bundleId: String)] = Dictionary(
            uniqueKeysWithValues: runningApps.compactMap { app in
                if let targetPid = pid, targetPid > 0, app.pid == targetPid {
                    return (app.pid, (app.name, app.bundleId))
                }
                if !lowerBundle.isEmpty, app.bundleId.lowercased() == lowerBundle {
                    return (app.pid, (app.name, app.bundleId))
                }
                if !lowerName.isEmpty, app.name.lowercased() == lowerName {
                    return (app.pid, (app.name, app.bundleId))
                }
                return nil
            }
        )
        guard !matchedPids.isEmpty else { return nil }

        let axTrusted = AXIsProcessTrusted()
        guard let rows = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        var minimizedOrHiddenStandard: (CGWindowID, pid_t, String, String)? = nil
        var primaryDialogOnscreen: (CGWindowID, pid_t, String, String)? = nil
        var primaryDialogOffscreen: (CGWindowID, pid_t, String, String)? = nil
        var untrustedOnscreenFallback: (CGWindowID, pid_t, String, String)? = nil

        for row in rows {
            let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            // Layer 0 = normal windows; Layer 8 = NSModalPanelWindowLevel (e.g. Freeform Welcome dialog, standalone Open panels).
            guard layer == 0 || layer == 8 else { continue }
            let alpha = (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.01 else { continue }
            let ownerPid = pid_t((row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
            guard let appMeta = matchedPids[ownerPid] else { continue }
            guard let rect = stageCGFrame(row), rect.width >= 120, rect.height >= 120 else { continue }
            let winNum = CGWindowID((row[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0)
            guard winNum != kCGNullWindowID else { continue }
            let isOnscreen = (row[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false

            let identity = StageWindowIdentity(id: winNum, pid: ownerPid)
            if let axWin = identity.resolve() {
                if stageIsStandardWindow(axWin) {
                    if isOnscreen {
                        return (winNum, ownerPid, appMeta.name, appMeta.bundleId)
                    }
                    if minimizedOrHiddenStandard == nil {
                        minimizedOrHiddenStandard = (winNum, ownerPid, appMeta.name, appMeta.bundleId)
                    }
                } else if allowPrimaryDialogFallback && stageIsStageablePrimaryWindow(axWin) {
                    if isOnscreen {
                        if primaryDialogOnscreen == nil {
                            primaryDialogOnscreen = (winNum, ownerPid, appMeta.name, appMeta.bundleId)
                        }
                    } else if primaryDialogOffscreen == nil {
                        primaryDialogOffscreen = (winNum, ownerPid, appMeta.name, appMeta.bundleId)
                    }
                }
            } else if !axTrusted && isOnscreen {
                // Never treat unresolvable `isOnscreen == false` CGWindow buffers as live windows:
                // AppKit retains closed (`orderOut:`) NSWindow buffers in CGWindowList (e.g. Mail, Activity Monitor).
                let title = ((row[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !title.isEmpty && untrustedOnscreenFallback == nil {
                    untrustedOnscreenFallback = (winNum, ownerPid, appMeta.name, appMeta.bundleId)
                }
            }
        }
        return minimizedOrHiddenStandard
            ?? primaryDialogOnscreen
            ?? primaryDialogOffscreen
            ?? untrustedOnscreenFallback
    }

    private func resolveAppUrl(bundleId: String?, appName: String?) -> URL? {
        let roots = StageLauncher.applicationSearchDirectories()
        if let bid = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines), !bid.isEmpty {
            if let url = runOnMainSync({ NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid) }),
               FileManager.default.fileExists(atPath: url.path) {
                return url
            }
            let lowerBid = bid.lowercased()
            for root in roots {
                guard let urls = try? FileManager.default.contentsOfDirectory(
                    at: URL(fileURLWithPath: root),
                    includingPropertiesForKeys: nil
                ) else { continue }
                for url in urls where url.pathExtension == "app" {
                    if let b = Bundle(url: url)?.bundleIdentifier, b.lowercased() == lowerBid {
                        return url
                    }
                }
            }
        }
        if let name = appName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            for root in roots {
                let direct = "\(root)/\(name).app"
                if FileManager.default.fileExists(atPath: direct) {
                    return URL(fileURLWithPath: direct)
                }
            }
        }
        return nil
    }

    func handleActionOpenAppAsync(
        params: [String: Any],
        gen: UInt64,
        stageQueue: DispatchQueue,
        stream: StreamController,
        observer: StageObserver,
        writer: PacketWriter? = nil
    ) -> Result<[String: Any], HelperError> {
        return performOpenApp(
            params: params,
            gen: gen,
            stageQueue: stageQueue,
            stream: stream,
            observer: observer,
            writer: writer
        )
    }

    private static let systemPromptBundleIds: Set<String> = [
        "com.apple.coreservices.uiagent",
        "com.apple.UserNotificationCenter",
        "com.apple.SecurityAgent",
    ]

    static func isSystemPromptAgent(bundleId: String?) -> Bool {
        guard let bundleId, !bundleId.isEmpty else { return false }
        return systemPromptBundleIds.contains(bundleId)
    }

    private func collectAxStaticStrings(_ root: AXUIElement, maxDepth: Int = 4, budget: inout Int) -> [String] {
        guard budget > 0 else { return [] }
        budget -= 1
        var out: [String] = []
        let role = stageAXRole(root)
        if role == "AXStaticText" || role == "AXWindow" || role == "AXSheet" {
            if let v = axCopyString(root, kAXValueAttribute as String), !v.isEmpty { out.append(v) }
            if let t = axCopyString(root, kAXTitleAttribute as String), !t.isEmpty { out.append(t) }
            if let d = axCopyString(root, kAXDescriptionAttribute as String), !d.isEmpty { out.append(d) }
        }
        guard maxDepth > 0 else { return out }
        for child in axCopyChildren(root).prefix(12) {
            if budget <= 0 { break }
            AXUIElementSetMessagingTimeout(child, 0.03)
            out.append(contentsOf: collectAxStaticStrings(child, maxDepth: maxDepth - 1, budget: &budget))
        }
        return out
    }

    /// Detects macOS Gatekeeper (`CoreServicesUIAgent`), TCC privacy (`UserNotificationCenter`), or `SecurityAgent`
    /// modal alerts blocking a cold-launched app so Stage can surface the system alert directly to the remote user
    /// instead of timing out invisibly on the physical display.
    private func findBlockingSystemPromptWindow(
        matchingNames: [String],
        fallbackBundleId: String,
        allowAnyPromptIfProcessBlocked: Bool = false
    ) -> (windowId: CGWindowID, pid: pid_t, appName: String, bundleId: String)? {
        guard AXIsProcessTrusted() else { return nil }
        let needles = Array(
            Set(
                matchingNames
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { $0.count >= 2 }
            )
        )
        guard !needles.isEmpty || allowAnyPromptIfProcessBlocked else { return nil }

        let promptAgents: [(pid: pid_t, bundleId: String)] = runOnMainSync {
            Self.systemPromptBundleIds.flatMap { bid in
                NSRunningApplication.runningApplications(withBundleIdentifier: bid)
                    .filter { !$0.isTerminated }
                    .map { ($0.processIdentifier, bid) }
            }
        }
        guard !promptAgents.isEmpty else { return nil }

        var anyFallback: (windowId: CGWindowID, pid: pid_t, appName: String, bundleId: String)? = nil
        for agent in promptAgents {
            let appAx = stageAXApplication(agent.pid)
            for win in axCopyChildren(appAx, kAXWindowsAttribute as String).prefix(6) {
                AXUIElementSetMessagingTimeout(win, 0.04)
                guard let wid = stageAXWindowID(win), wid != kCGNullWindowID,
                      let frame = StageWindowIdentity(id: wid, pid: agent.pid).frame() ?? axCopyBounds(win),
                      frame.width >= 160, frame.height >= 100 else {
                    continue
                }
                var budget = 36
                let texts = collectAxStaticStrings(win, maxDepth: 4, budget: &budget).joined(separator: " ")
                let displayLabel = needles.first ?? "System Alert"
                let resolvedBid = fallbackBundleId.isEmpty ? agent.bundleId : fallbackBundleId
                if needles.contains(where: { texts.localizedCaseInsensitiveContains($0) }) {
                    return (wid, agent.pid, displayLabel, resolvedBid)
                }
                if allowAnyPromptIfProcessBlocked && anyFallback == nil {
                    anyFallback = (wid, agent.pid, displayLabel, resolvedBid)
                }
            }
        }
        return anyFallback
    }

    private func handleActionOpenApp(
        params: [String: Any],
        stream: StreamController,
        observer: StageObserver,
        writer: PacketWriter? = nil
    ) -> Result<[String: Any], HelperError> {
        let gen = StageRuntime.shared.beginOpenAppGeneration()
        defer { StageRuntime.shared.finishOpenAppGeneration(gen) }
        return performOpenApp(
            params: params,
            gen: gen,
            stageQueue: nil,
            stream: stream,
            observer: observer,
            writer: writer
        )
    }

    private func stageFoundWindowLockedOrSync(
        windowId: CGWindowID,
        pid: pid_t,
        appName: String,
        bundleId: String,
        launched: Bool,
        params: [String: Any],
        gen: UInt64,
        stageQueue: DispatchQueue?,
        stream: StreamController,
        observer: StageObserver,
        writer: PacketWriter?
    ) -> Result<[String: Any], HelperError> {
        let runPlacement = { () -> Result<[String: Any], HelperError> in
            if !StageRuntime.shared.isOpenAppGenerationCurrent(gen) {
                return .failure(HelperError(code: "stage_action_cancelled"))
            }
            var res: [String: Any] = [
                "ok": true,
                "action": "open_app",
                "windowId": String(windowId),
                "pid": Int(pid),
                "appName": appName,
                "bundleId": bundleId,
                "launched": launched,
            ]
            if StageRuntime.shared.currentDisplay()?.isReady == true && (params["placeOnStage"] as? Bool ?? true) {
                var cfgParams: [String: Any] = [
                    "stageMode": "stage",
                    "targetWindowId": String(windowId),
                    "pid": Int(pid),
                ]
                if !appName.isEmpty { cfgParams["expectedAppName"] = appName }
                if !bundleId.isEmpty { cfgParams["expectedBundleId"] = bundleId }
                if let vp = params["viewportPoints"] {
                    cfgParams["viewportPoints"] = vp
                }
                switch self.handleConfigure(
                    params: cfgParams,
                    stream: stream,
                    observer: observer,
                    writer: writer,
                    bumpGeneration: false
                ) {
                case .success(let cfgRes):
                    for (k, v) in cfgRes where res[k] == nil {
                        res[k] = v
                    }
                case .failure(let err):
                    return .failure(err)
                }
            }
            return .success(res)
        }
        if let q = stageQueue {
            return q.sync(execute: runPlacement)
        }
        return runPlacement()
    }

    private func performOpenApp(
        params: [String: Any],
        gen: UInt64,
        stageQueue: DispatchQueue?,
        stream: StreamController,
        observer: StageObserver,
        writer: PacketWriter?
    ) -> Result<[String: Any], HelperError> {
        let bundleId = (params["bundleId"] as? String) ?? (params["appId"] as? String)
        let appName = params["appName"] as? String
        let explicitPid = (params["pid"] as? NSNumber).map { pid_t($0.int32Value) }

        if !StageRuntime.shared.isOpenAppGenerationCurrent(gen) {
            return .failure(HelperError(code: "stage_action_cancelled"))
        }

        if let existing = findExistingStandardWindow(bundleId: bundleId, appName: appName, pid: explicitPid) {
            let placed = stageFoundWindowLockedOrSync(
                windowId: existing.windowId,
                pid: existing.pid,
                appName: existing.appName,
                bundleId: existing.bundleId,
                launched: false,
                params: params,
                gen: gen,
                stageQueue: stageQueue,
                stream: stream,
                observer: observer,
                writer: writer
            )
            switch placed {
            case .success:
                return placed
            case .failure(let err) where err.code == "stage_action_cancelled":
                return placed
            case .failure:
                // Existing window disappeared or rejected placement; fall through to openApplication reopen.
                break
            }
        }

        guard let appUrl = resolveAppUrl(bundleId: bundleId, appName: appName) else {
            return .failure(HelperError(code: "app_not_found"))
        }

        let appBundle = Bundle(url: appUrl)
        let resolvedBundleId = appBundle?.bundleIdentifier ?? bundleId ?? ""
        var candidateNames: [String] = []
        if let appName, !appName.isEmpty { candidateNames.append(appName) }
        let fileStem = appUrl.deletingPathExtension().lastPathComponent
        if !fileStem.isEmpty { candidateNames.append(fileStem) }
        let dispName = FileManager.default.displayName(atPath: appUrl.path)
            .replacingOccurrences(of: ".app", with: "")
        if !dispName.isEmpty { candidateNames.append(dispName) }
        if let cfDisp = appBundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String, !cfDisp.isEmpty {
            candidateNames.append(cfDisp)
        }
        if let cfName = appBundle?.object(forInfoDictionaryKey: "CFBundleName") as? String, !cfName.isEmpty {
            candidateNames.append(cfName)
        }

        let wasAlreadyRunning: Bool = runOnMainSync {
            if let explicitPid, explicitPid > 0,
               let app = NSRunningApplication(processIdentifier: explicitPid),
               !app.isTerminated {
                return true
            }
            if !resolvedBundleId.isEmpty {
                return NSRunningApplication.runningApplications(withBundleIdentifier: resolvedBundleId)
                    .contains(where: { !$0.isTerminated })
            }
            return false
        }

        final class LaunchBox: @unchecked Sendable {
            let lock = NSLock()
            var pid: pid_t = 0
            var ok = false
            var done = false

            func finish(pid: pid_t, ok: Bool) {
                lock.lock()
                self.pid = pid
                self.ok = ok
                self.done = true
                lock.unlock()
            }

            func snapshot() -> (done: Bool, ok: Bool, pid: pid_t) {
                lock.lock()
                defer { lock.unlock() }
                return (done, ok, pid)
            }
        }
        let box = LaunchBox()
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        NSWorkspace.shared.openApplication(at: appUrl, configuration: cfg) { app, err in
            if err == nil, let app {
                box.finish(pid: app.processIdentifier, ok: true)
            } else {
                box.finish(pid: 0, ok: false)
            }
        }

        // Unified preemptible wait up to 20s on background queue (covers cold Gatekeeper/XProtect verification,
        // heavy native/JVM IDEs, and macOS Gatekeeper / TCC system alert dialogs).
        // Preempts within <=45ms whenever a newer switch or configure request arrives.
        var foundWindow: (windowId: CGWindowID, pid: pid_t, appName: String, bundleId: String)? = nil
        var stagedSystemPrompt = false
        let startWait = monotonicMillis()
        let deadline = startWait + 20_000
        var sentNewWindowFallback = false
        while monotonicMillis() < deadline {
            if !StageRuntime.shared.isOpenAppGenerationCurrent(gen) {
                return .failure(HelperError(code: "stage_action_cancelled"))
            }
            let snap = box.snapshot()
            if let found = findExistingStandardWindow(
                bundleId: resolvedBundleId.isEmpty ? bundleId : resolvedBundleId,
                appName: appName ?? fileStem,
                pid: snap.pid > 0 ? snap.pid : nil
            ) {
                foundWindow = found
                break
            }
            let elapsed = monotonicMillis() - startWait
            let isProcessBlockedInStartup: Bool = {
                guard elapsed >= 4_500, snap.pid > 0 else { return false }
                return stageAXElement(stageAXApplication(snap.pid), kAXMenuBarAttribute as String) == nil
            }()
            if elapsed >= 550,
               let promptWin = findBlockingSystemPromptWindow(
                   matchingNames: candidateNames,
                   fallbackBundleId: resolvedBundleId,
                   allowAnyPromptIfProcessBlocked: isProcessBlockedInStartup
               ) {
                foundWindow = promptWin
                stagedSystemPrompt = true
                break
            }
            if snap.done && !snap.ok && elapsed >= 250 {
                return .failure(HelperError(code: "launch_app_failed"))
            }
            if wasAlreadyRunning,
               !sentNewWindowFallback,
               snap.pid > 0,
               elapsed >= 650,
               let running = NSRunningApplication(processIdentifier: snap.pid),
               !running.isTerminated,
               running.activationPolicy == .regular {
                sentNewWindowFallback = true
                _ = runOnMainSync { running.activate(options: [.activateIgnoringOtherApps]) }
                usleep(25_000)
                if let src = CGEventSource(stateID: .hidSystemState),
                   let down = CGEvent(keyboardEventSource: src, virtualKey: 45, keyDown: true),
                   let up = CGEvent(keyboardEventSource: src, virtualKey: 45, keyDown: false) {
                    down.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                    up.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                    down.flags = .maskCommand
                    up.flags = .maskCommand
                    down.post(tap: .cghidEventTap)
                    up.post(tap: .cghidEventTap)
                }
            }
            usleep(45_000)
        }

        guard let win = foundWindow else {
            return .failure(HelperError(code: "app_window_timeout"))
        }

        if stagedSystemPrompt {
            StageRuntime.shared.markRemoteInteraction()
        }

        return stageFoundWindowLockedOrSync(
            windowId: win.windowId,
            pid: win.pid,
            appName: win.appName,
            bundleId: win.bundleId,
            launched: true,
            params: params,
            gen: gen,
            stageQueue: stageQueue,
            stream: stream,
            observer: observer,
            writer: writer
        )
    }

    private func handleActionNewWindow(
        params: [String: Any],
        stream: StreamController,
        observer: StageObserver,
        writer: PacketWriter? = nil
    ) -> Result<[String: Any], HelperError> {
        let targetPid: pid_t? = (params["pid"] as? NSNumber).map { pid_t($0.int32Value) }
            ?? StageRuntime.shared.currentTarget()?.pid
        guard let pid = targetPid, pid > 0,
              let app = NSRunningApplication(processIdentifier: pid),
              !app.isTerminated else {
            return .failure(HelperError(code: "app_not_found"))
        }

        let beforeIds = Set(
            axCopyChildren(stageAXApplication(pid), kAXWindowsAttribute as String)
                .compactMap(stageAXWindowID)
        )
        StageRuntime.shared.markRemoteInteraction()
        _ = runOnMainSync { app.activate(options: [.activateIgnoringOtherApps]) }
        usleep(40_000)
        // Send Cmd+N to create a new window
        if let src = CGEventSource(stateID: .hidSystemState),
           let down = CGEvent(keyboardEventSource: src, virtualKey: 45, keyDown: true),
           let up = CGEvent(keyboardEventSource: src, virtualKey: 45, keyDown: false) {
            down.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
            up.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
            down.flags = .maskCommand
            up.flags = .maskCommand
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }

        var createdWid: CGWindowID? = nil
        let deadline = monotonicMillis() + 2_000
        while monotonicMillis() < deadline {
            let current = axCopyChildren(stageAXApplication(pid), kAXWindowsAttribute as String)
            if let fresh = current.first(where: { win in
                guard let id = stageAXWindowID(win) else { return false }
                return !beforeIds.contains(id) && stageIsStandardWindow(win)
            }), let wid = stageAXWindowID(fresh) {
                createdWid = wid
                break
            }
            usleep(40_000)
        }

        var res: [String: Any] = [
            "ok": true,
            "action": "new_window",
            "pid": Int(pid),
        ]
        if let wid = createdWid {
            res["windowId"] = String(wid)
            if StageRuntime.shared.currentDisplay()?.isReady == true && (params["placeOnStage"] as? Bool ?? true) {
                var cfgParams: [String: Any] = [
                    "stageMode": "stage",
                    "targetWindowId": String(wid),
                    "pid": Int(pid),
                ]
                if let vp = params["viewportPoints"] {
                    cfgParams["viewportPoints"] = vp
                }
                if case .success(let cfgRes) = handleConfigure(
                    params: cfgParams,
                    stream: stream,
                    observer: observer,
                    writer: writer
                ) {
                    for (k, v) in cfgRes where res[k] == nil {
                        res[k] = v
                    }
                }
            }
        }
        return .success(res)
    }

    private func handleActionClose(params: [String: Any]) -> Result<[String: Any], HelperError> {
        let active = StageRuntime.shared.currentTarget()
        let rawWid = (params["windowId"] as? String)
            ?? (params["windowId"] as? NSNumber)?.stringValue
            ?? active?.windowID.map(String.init)
        guard let widStr = rawWid, let wid = CGWindowID(widStr), wid != kCGNullWindowID else {
            return .failure(HelperError(code: "invalid_window_id"))
        }
        let explicitPid = (params["pid"] as? NSNumber).map { pid_t($0.int32Value) } ?? active?.pid
        guard let pid = resolvePid(windowId: wid, explicitPid: explicitPid) else {
            return .failure(HelperError(code: "window_not_found"))
        }
        let identity = StageWindowIdentity(id: wid, pid: pid)
        guard let axWin = identity.resolve() else {
            return .failure(HelperError(code: "accessibility_denied"))
        }
        guard let closeBtn = stageAXElement(axWin, kAXCloseButtonAttribute as String),
              AXUIElementPerformAction(closeBtn, kAXPressAction as CFString) == .success else {
            return .failure(HelperError(code: "close_button_unavailable"))
        }
        return .success([
            "ok": true,
            "action": "close",
            "windowId": String(wid),
            "pid": Int(pid),
        ])
    }

    private func handleActionRestore(params: [String: Any]) -> Result<[String: Any], HelperError> {
        let rawWid = (params["windowId"] as? String) ?? (params["windowId"] as? NSNumber)?.stringValue
        guard let widStr = rawWid, let wid = CGWindowID(widStr), wid != kCGNullWindowID else {
            return .failure(HelperError(code: "invalid_window_id"))
        }
        let explicitPid = (params["pid"] as? NSNumber).map { pid_t($0.int32Value) }
        guard let pid = resolvePid(windowId: wid, explicitPid: explicitPid) else {
            return .failure(HelperError(code: "window_not_found"))
        }
        let identity = StageWindowIdentity(id: wid, pid: pid)
        guard let axWin = identity.resolve() else {
            return .failure(HelperError(code: "window_not_found"))
        }

        if let rf = params["restoreFrame"] as? [String: Any],
           let x = (rf["x"] as? NSNumber)?.doubleValue,
           let y = (rf["y"] as? NSNumber)?.doubleValue,
           let w = (rf["width"] as? NSNumber)?.doubleValue,
           let h = (rf["height"] as? NSNumber)?.doubleValue,
           w >= 32, h >= 32 {
            let targetRect = CGRect(x: x, y: y, width: w, height: h)
            setWindowFrame(axWin, to: targetRect, moveFirst: true)
        }

        let wasFullScreen = (params["wasFullScreen"] as? Bool) ?? false
        let wasMinimized = (params["wasMinimized"] as? Bool) ?? false
        if wasFullScreen {
            _ = AXUIElementSetAttributeValue(axWin, "AXFullScreen" as CFString, kCFBooleanTrue)
        } else if wasMinimized {
            _ = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
        }

        return .success([
            "ok": true,
            "action": "restore",
            "windowId": String(wid),
            "pid": Int(pid),
        ])
    }

    // MARK: - Bounded Async Drift Reflow (Invoked by StageObserver)

    func reconcileLayoutDrift(
        stream: StreamController,
        writer: PacketWriter
    ) {
        let runtime = StageRuntime.shared
        guard var target = runtime.currentTarget(),
              target.mode == "stage",
              let wid = target.windowID,
              let pid = target.pid,
              let vdisplay = runtime.currentDisplay(),
              vdisplay.isReady,
              let area = StageDisplayArea(vdisplay) else {
            return
        }

        let identity = StageWindowIdentity(id: wid, pid: pid)
        let axWin = identity.resolve()
        guard let currentFrame = identity.frame() ?? axWin.flatMap(axCopyBounds) else {
            writer.sendJsonObject([
                "event": "stage.event",
                "eventKind": "window_closed",
                "windowId": String(wid),
                "pid": Int(pid),
            ])
            return
        }

        var panel = axWin.flatMap { attachedPanelRect(for: identity, window: $0, frame: currentFrame, displayBounds: area.bounds) }
        var geom = StageWindowGeometry(frame: currentFrame, panel: panel)

        // At most 2 bounded reflow corrections per window target; stop if constrained size is unchanged.
        if let win = axWin,
           target.reflowCount < 2,
           !stageSameFrame(currentFrame, target.lastMeasuredFrame, tolerance: 2.0) {
            let nextFit = stageFitFrame(viewport: target.viewport, in: area.usable, after: geom)
            if !stageSameFrame(currentFrame, nextFit, tolerance: 2.0) {
                target.reflowCount += 1
                setWindowFrame(win, to: nextFit, moveFirst: !area.bounds.contains(currentFrame.origin))
                _ = stageWait(until: monotonicMillis() + 60, pollMs: 15) {
                    guard let f = identity.frame() ?? axCopyBounds(win) else { return false }
                    return stageSameFrame(f, nextFit, tolerance: 2.0)
                }
                if let updatedFrame = identity.frame() ?? axCopyBounds(win) {
                    panel = attachedPanelRect(for: identity, window: win, frame: updatedFrame, displayBounds: area.bounds)
                    geom = StageWindowGeometry(frame: updatedFrame, panel: panel)
                }
            }
        }

        target.lastMeasuredFrame = geom.frame
        let nextLocal = area.localCrop(geom.visible) ?? area.clampedLocalCrop(geom.visible) ?? target.localShownArea
        let changed = !stageSameFrame(nextLocal, target.localShownArea, tolerance: 2.0)
        target.localShownArea = nextLocal
        runtime.updateTarget(target)

        if changed {
            _ = stream.applyStageCapture(target)
            writer.sendJsonObject([
                "event": "stage.event",
                "eventKind": "layout_updated",
                "windowId": String(wid),
                "pid": Int(pid),
                "shownArea": [
                    "x": Int(nextLocal.minX.rounded()),
                    "y": Int(nextLocal.minY.rounded()),
                    "width": max(1, Int(nextLocal.width.rounded())),
                    "height": max(1, Int(nextLocal.height.rounded())),
                ],
            ])
        }
    }
}

// MARK: - Self-Test (--self-test-stage)

func runSelfTestStage() -> Int32 {
    // 1. StageDisplay.workArea AppKit bottom-left -> CG top-left + 32pt Dock floor
    let frame = CGRect(x: -2560, y: 0, width: 2560, height: 2560)
    let visible = CGRect(x: -2560, y: 0, width: 2560, height: 2536) // 24pt menu bar, 0pt Dock
    let work = StageDisplay.workArea(frame: frame, visible: visible)
    guard work == CGRect(x: 0, y: 24, width: 2560, height: 2504) else {
        fputs("workArea failed: \(work)\n", stderr)
        return 1
    }

    // 2. StageDisplayArea bounds, localCrop, clampedLocalCrop
    let bounds = CGRect(x: -2560, y: -200, width: 2560, height: 2560)
    guard let area = StageDisplayArea(bounds: bounds, local: work) else {
        fputs("StageDisplayArea init failed\n", stderr)
        return 2
    }
    let viewport = CGSize(width: 360, height: 800)
    let trial = stageFitFrame(viewport: viewport, in: area.usable)
    guard trial == CGRect(x: -2560, y: -176, width: 360, height: 800),
          area.localCrop(trial) == CGRect(x: 0, y: 24, width: 360, height: 800),
          area.localCrop(trial.offsetBy(dx: 0, dy: -1)) == nil else {
        fputs("trial fit / localCrop failed: \(trial)\n", stderr)
        return 3
    }

    // 3. Proportional fit when min-width > viewport width (360x800 -> min 720 => 720x1600)
    let wider = StageWindowGeometry(frame: CGRect(origin: trial.origin, size: CGSize(width: 720, height: 800)))
    let refitPortrait = stageFitFrame(viewport: viewport, in: area.usable, after: wider)
    guard refitPortrait.size == CGSize(width: 720, height: 1600) else {
        fputs("portrait refit failed: \(refitPortrait)\n", stderr)
        return 4
    }

    // 4. 2560 logical side allows 1000pt min-width on 20:9 phone (360x800 -> 1000x2222) without height cap
    let wide1000 = StageWindowGeometry(frame: CGRect(origin: trial.origin, size: CGSize(width: 1000, height: 800)))
    let refit1000 = stageFitFrame(viewport: viewport, in: area.usable, after: wide1000)
    guard refit1000.size == CGSize(width: 1000, height: 2222) else {
        fputs("1000pt refit failed: \(refit1000)\n", stderr)
        return 5
    }

    // 5. kCap ceiling preserves aspect ratio
    let capped = stageFitFrame(viewport: viewport, in: CGRect(x: 0, y: 0, width: 1200, height: 1000), after: wider)
    guard capped.size == CGSize(width: 450, height: 1000) else {
        fputs("kCap fit failed: \(capped)\n", stderr)
        return 6
    }

    // 6. Landscape proportional fit
    let landscape = stageFitFrame(
        viewport: CGSize(width: 800, height: 360),
        in: area.usable,
        after: StageWindowGeometry(frame: CGRect(origin: trial.origin, size: CGSize(width: 800, height: 720)))
    )
    guard landscape.size == CGSize(width: 1600, height: 720) else {
        fputs("landscape fit failed: \(landscape)\n", stderr)
        return 7
    }

    // 7. Sheet overhang origin shift
    let sheet = CGRect(x: trial.minX - 180, y: trial.minY + 32, width: 720, height: 400)
    let withSheet = StageWindowGeometry(frame: trial, panel: sheet)
    let sheetFit = stageFitFrame(viewport: viewport, in: area.usable, after: withSheet)
    guard sheetFit.size == CGSize(width: 720, height: 1600),
          sheetFit.minX == trial.minX + 180 else {
        fputs("sheet overhang fit failed: \(sheetFit)\n", stderr)
        return 8
    }

    // 8. Normalized coordinate mapping <-> global shownArea
    let target = StageCaptureTarget(
        mode: "stage",
        displayID: 99,
        displayBounds: bounds,
        windowID: 42,
        pid: 123,
        appName: "TestApp",
        bundleId: "com.test.app",
        localShownArea: CGRect(x: 0, y: 24, width: 720, height: 1600),
        viewport: viewport,
        reflowCount: 0,
        lastMeasuredFrame: CGRect(x: -2560, y: -176, width: 720, height: 1600)
    )
    let topLeft = target.mapNormalizedPoint(normX: 0, normY: 0)
    let botRight = target.mapNormalizedPoint(normX: 1000, normY: 1000)
    guard abs(topLeft.x - (-2560.0)) < 0.01,
          abs(topLeft.y - (-176.0)) < 0.01,
          abs(botRight.x - (-2560.0 + 719.0)) < 0.01,
          abs(botRight.y - (-176.0 + 1599.0)) < 0.01 else {
        fputs("coordinate mapping failed: tl=\(topLeft) br=\(botRight)\n", stderr)
        return 9
    }

    let caretGlobal = CGRect(x: -2560 + 360, y: -176 + 800, width: 2, height: 20)
    guard let caretNorm = target.normalizeGlobalRect(caretGlobal),
          abs((caretNorm["x"] ?? -1) - 500.0) <= 0.2,
          abs((caretNorm["y"] ?? -1) - 500.0) <= 0.2 else {
        fputs("caret normalization failed\n", stderr)
        return 10
    }

    // 9. Pinyin indexing check
    let py = stagePinyin("备忘录")
    guard py.full == "beiwanglu", py.initials == "bwl" else {
        fputs("pinyin failed: \(py)\n", stderr)
        return 11
    }

    // 10. Menu shortcut formatting, privacy physical-screen guard, and cursor geometry classification
    guard stageFormatMenuShortcutFromRaw(cmdChar: "n", modifiersMask: 0, virtualKey: nil) == "⌘N",
          stageFormatMenuShortcutFromRaw(cmdChar: "s", modifiersMask: 1, virtualKey: nil) == "⇧⌘S",
          stageFormatMenuShortcutFromRaw(cmdChar: "i", modifiersMask: 2, virtualKey: nil) == "⌥⌘I",
          stageFormatMenuShortcutFromRaw(cmdChar: nil, modifiersMask: 8, virtualKey: 53) == "⎋" else {
        fputs("menu shortcut formatting failed\n", stderr)
        return 12
    }
    guard stageShouldCoverPhysicalDisplay(displayId: 1, virtualDisplayId: 99, vendorNumber: 0x0610) == true,
          stageShouldCoverPhysicalDisplay(displayId: 99, virtualDisplayId: 99, vendorNumber: 0x0610) == false,
          stageShouldCoverPhysicalDisplay(displayId: 42, virtualDisplayId: 99, vendorNumber: 0x4F52) == false else {
        fputs("privacy physical screen filter failed\n", stderr)
        return 13
    }
    guard stageClassifyCursorGeometry(size: CGSize(width: 23, height: 22), hotSpot: CGPoint(x: 12, y: 11), tiffLength: 0, referenceFingerprints: []) == "ibeam",
          stageClassifyCursorGeometry(size: CGSize(width: 32, height: 32), hotSpot: CGPoint(x: 12, y: 8), tiffLength: 0, referenceFingerprints: []) == "pointing",
          stageClassifyCursorGeometry(size: CGSize(width: 30, height: 24), hotSpot: CGPoint(x: 15, y: 12), tiffLength: 0, referenceFingerprints: []) == "resize_ew" else {
        fputs("cursor geometry classifier failed\n", stderr)
        return 14
    }

    print(#"{"ok":true,"platform":"darwin","test":"stage-core","portrait":[720,1600],"wide1000":[1000,2222],"landscape":[1600,720]}"#)
    return 0
}
