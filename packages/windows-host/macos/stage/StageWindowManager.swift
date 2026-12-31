import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

// MARK: - Shared Stage Runtime & Capture Target

struct StageModalParentEntry: Equatable {
    let windowId: CGWindowID
    let pid: pid_t
    let appName: String
    let bundleId: String
}

struct StageCaptureTarget: Equatable {
    let mode: String // "stage" | "desktop"
    let displayID: CGDirectDisplayID?
    let displayBounds: CGRect
    let windowID: CGWindowID?
    let pid: pid_t?
    let appName: String?
    let bundleId: String?
    var documentPath: String? = nil
    var localShownArea: CGRect
    let viewport: CGSize
    var reflowCount: Int
    var lastMeasuredFrame: CGRect
    var lastVisibleFrame: CGRect = .zero
    var lastTransientPopupUnion: CGRect? = nil
    var hadAttachedPanel: Bool = false
    var isModalDialog: Bool = false
    var isResizable: Bool = true
    var hadExpandedSplitColumns: Bool = false
    var clampedPortraitMinWidth: CGFloat? = nil
    var lastWidthExpandAtMs: UInt64 = 0
    var escapeRecoveryCount: Int = 0
    var lastReflowAtMs: UInt64 = 0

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

func stagePhysicalDisplayBoundsList() -> [CGRect] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 32)
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(32, &ids, &count) == .success else { return [] }
    let mainId = CGMainDisplayID()
    var primary: [CGRect] = []
    var secondary: [CGRect] = []
    for did in ids.prefix(Int(count)) where CGDisplayVendorNumber(did) != StageDisplay.vendor {
        let bounds = CGDisplayBounds(did)
        guard stageValidFrame(bounds) else { continue }
        if did == mainId {
            primary.append(bounds)
        } else {
            secondary.append(bounds)
        }
    }
    return primary + secondary
}

/// Resolves the physical-monitor cursor target when rescuing the system pointer off the headless
/// `StageDisplay` (either on `exitStage` or on live physical Mac mouse movement):
/// - Returns `livePoint` unchanged when already inside an active physical display;
/// - Clamps smoothly to the nearest physical bezel (`<= 96pt` overshoot, preserving perpendicular axis)
///   so brushing a physical monitor's edge never loses the cursor into the virtual display;
/// - Restores `savedPhysicalPoint` when the cursor was parked deep inside `StageDisplay` by remote Stage input;
/// - Falls back to the primary physical display center when `savedPhysicalPoint` is absent or stale.
func stageResolvePhysicalCursorRestorePoint(
    livePoint: CGPoint,
    savedPhysicalPoint: CGPoint?,
    physicalDisplays: [CGRect]
) -> CGPoint? {
    guard !physicalDisplays.isEmpty else { return nil }

    func clampInside(_ pt: CGPoint, _ rect: CGRect) -> CGPoint {
        let insetX = min(2.0, max(0.5, rect.width * 0.25))
        let insetY = min(2.0, max(0.5, rect.height * 0.25))
        let safe = rect.insetBy(dx: insetX, dy: insetY)
        return CGPoint(
            x: max(safe.minX, min(safe.maxX, pt.x)),
            y: max(safe.minY, min(safe.maxY, pt.y))
        )
    }

    if physicalDisplays.contains(where: { $0.contains(livePoint) }) {
        return livePoint
    }

    var bestBezelCandidate: CGPoint? = nil
    var bestBezelDist = CGFloat.greatestFiniteMagnitude
    for rect in physicalDisplays {
        let clamped = clampInside(livePoint, rect)
        let dist = hypot(livePoint.x - clamped.x, livePoint.y - clamped.y)
        if dist < bestBezelDist {
            bestBezelDist = dist
            bestBezelCandidate = clamped
        }
    }
    if bestBezelDist <= 96.0, let bezelPt = bestBezelCandidate {
        return bezelPt
    }

    if let saved = savedPhysicalPoint,
       let matchingRect = physicalDisplays.first(where: { $0.insetBy(dx: -4.0, dy: -4.0).contains(saved) }) {
        return clampInside(saved, matchingRect)
    }

    let primary = physicalDisplays[0]
    return clampInside(CGPoint(x: primary.midX, y: primary.midY), primary)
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
    var targetFps: Int = 120
    var openAppGeneration: UInt64 = 0
    var activeOpenAppGen: UInt64 = 0
    var lastRemoteInteractionAtMs: UInt64 = 0
    var lastRemotePointerAtMs: UInt64 = 0
    var lastSyntheticWarpAtMs: UInt64 = 0
    var lastStageVirtualWarpAtMs: UInt64 = 0
    var lastPhysicalCursorPoint: CGPoint? = nil
    var modalParentStack: [StageModalParentEntry] = []
    var onRemoteInteraction: (() -> Void)? = nil
    var onRemotePointerHover: (() -> Void)? = nil
    var physicalInputIdleProvider: (() -> UInt64)? = nil
    private var mainThreadPhysicalCursorMonitor: Any? = nil

    func setPhysicalInputIdleProvider(_ provider: (() -> UInt64)?) {
        lock.lock()
        physicalInputIdleProvider = provider
        lock.unlock()
    }

    func recordSyntheticCursorWarp() {
        lock.lock()
        lastSyntheticWarpAtMs = monotonicMillis()
        lock.unlock()
    }

    func recordStageVirtualCursorWarp() {
        let now = monotonicMillis()
        lock.lock()
        lastSyntheticWarpAtMs = now
        lastStageVirtualWarpAtMs = now
        lock.unlock()
    }

    func recordPhysicalCursorIfOnPhysicalDisplay() {
        guard let loc = CGEvent(source: nil)?.location else { return }
        let phys = stagePhysicalDisplayBoundsList()
        guard phys.contains(where: { $0.contains(loc) }) else { return }
        lock.lock()
        lastPhysicalCursorPoint = loc
        lock.unlock()
    }

    private func isStageVirtualDisplayActive() -> Bool {
        lock.lock()
        let active = (mode == "stage" && display != nil)
        lock.unlock()
        return active
    }

    private func hasRecentRemoteStagePointerActivity(withinMs: UInt64 = 450, warpGraceMs: UInt64 = 220) -> Bool {
        let now = monotonicMillis()
        lock.lock()
        let lastAct = max(lastRemoteInteractionAtMs, lastRemotePointerAtMs)
        let lastVirtualWarp = lastStageVirtualWarpAtMs
        lock.unlock()
        if lastVirtualWarp > 0 && (now < lastVirtualWarp || now - lastVirtualWarp <= warpGraceMs) {
            return true
        }
        if lastAct > 0 && (now < lastAct || now - lastAct <= withinMs) {
            return true
        }
        return false
    }

    func restoreCursorToPhysicalDisplayIfNeeded() {
        guard let loc = CGEvent(source: nil)?.location else { return }
        let phys = stagePhysicalDisplayBoundsList()
        guard !phys.isEmpty, !phys.contains(where: { $0.contains(loc) }) else { return }
        lock.lock()
        let saved = lastPhysicalCursorPoint
        lock.unlock()
        guard let target = stageResolvePhysicalCursorRestorePoint(
            livePoint: loc,
            savedPhysicalPoint: saved,
            physicalDisplays: phys
        ) else {
            return
        }
        recordSyntheticCursorWarp()
        CGWarpMouseCursorPosition(target)
        CGAssociateMouseAndMouseCursorPosition(1)
        lock.lock()
        lastPhysicalCursorPoint = target
        lock.unlock()
        let anyButtonDown =
            CGEventSource.buttonState(.hidSystemState, button: .left) ||
            CGEventSource.buttonState(.hidSystemState, button: .right) ||
            CGEventSource.buttonState(.hidSystemState, button: .center)
        if !anyButtonDown,
           let src = CGEventSource(stateID: .hidSystemState),
           let mv = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: target, mouseButton: .left) {
            mv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
            mv.flags = CGEventSource.flagsState(.hidSystemState).intersection(kOrbisManagedModifierMask)
            mv.post(tap: .cghidEventTap)
        }
    }

    func reconcilePhysicalCursorMonitorAsync() {
        DispatchQueue.main.async { [weak self] in
            self?.reconcilePhysicalCursorMonitorOnMain()
        }
    }

    private func reconcilePhysicalCursorMonitorOnMain() {
        let wantMonitor = isStageVirtualDisplayActive()
        if !wantMonitor {
            if let mon = mainThreadPhysicalCursorMonitor {
                NSEvent.removeMonitor(mon)
                mainThreadPhysicalCursorMonitor = nil
            }
            return
        }
        guard mainThreadPhysicalCursorMonitor == nil else { return }
        let mask: NSEvent.EventTypeMask = [
            .mouseMoved,
            .leftMouseDragged,
            .rightMouseDragged,
            .otherMouseDragged,
            .leftMouseDown,
            .rightMouseDown,
            .otherMouseDown,
        ]
        mainThreadPhysicalCursorMonitor = NSEvent.addGlobalMonitorForEvents(matching: mask) { [weak self] event in
            self?.handleGlobalPhysicalMouseOnMain(event)
        }
    }

    private func handleGlobalPhysicalMouseOnMain(_ event: NSEvent) {
        if let cg = event.cgEvent,
           cg.getIntegerValueField(.eventSourceUserData) == kOrbisEventUserData {
            return
        }
        guard isStageVirtualDisplayActive(),
              let loc = CGEvent(source: nil)?.location else {
            return
        }
        let phys = stagePhysicalDisplayBoundsList()
        guard !phys.isEmpty else { return }
        if phys.contains(where: { $0.contains(loc) }) {
            lock.lock()
            lastPhysicalCursorPoint = loc
            lock.unlock()
            return
        }
        guard !hasRecentRemoteStagePointerActivity() else { return }
        restoreCursorToPhysicalDisplayIfNeeded()
    }

    func physicalInputIdleMs() -> UInt64 {
        lock.lock()
        let provider = physicalInputIdleProvider
        let lastWarp = lastSyntheticWarpAtMs
        lock.unlock()
        let raw = provider?() ?? 999_999
        if lastWarp > 0 {
            let now = monotonicMillis()
            let sinceWarp = now >= lastWarp ? (now - lastWarp) : 0
            if sinceWarp <= 450 && abs(Int64(raw) - Int64(sinceWarp)) <= 220 {
                return max(raw, 5_000)
            }
        }
        return raw
    }

    /// Anchors the system cursor inside the Stage virtual display whenever a remote Stage action
    /// activates or launches a macOS app while physical mouse/keyboard input is idle (>= 350ms).
    /// Prevents apps that center their window onto `NSEvent.mouseLocation` inside
    /// `applicationDidBecomeActive:` / `applicationShouldHandleReopen:` (e.g. `Gemini.app`)
    /// from snapping off the Stage virtual display onto a physical monitor.
    func anchorCursorOnVirtualDisplayIfIdle(in preferredGlobalRect: CGRect? = nil) {
        lock.lock()
        let vdisplay = display
        let curTarget = activeTarget
        let vp = viewport
        lock.unlock()

        guard let vdisplay, vdisplay.isReady, let area = StageDisplayArea(vdisplay) else { return }
        let liveCursor = CGEvent(source: nil)?.location
        if let liveCursor, area.bounds.insetBy(dx: 4.0, dy: 4.0).contains(liveCursor) {
            return
        }
        let idleMs = physicalInputIdleMs()
        guard idleMs >= 350 else { return }
        // Never yank the physical cursor off a physical monitor's auto-hidden Dock / Menu Bar hover band
        // while the Mac user recently hovered there (< 3.5s), preventing physical Mac Dock pop/collapse flicker.
        if let liveCursor, idleMs < 3_500 {
            var dispIds = [CGDirectDisplayID](repeating: 0, count: 16)
            var dispCount: UInt32 = 0
            if CGGetOnlineDisplayList(16, &dispIds, &dispCount) == .success {
                for did in dispIds.prefix(Int(dispCount)) where CGDisplayVendorNumber(did) != StageDisplay.vendor {
                    let b = CGDisplayBounds(did)
                    if b.contains(liveCursor) && (liveCursor.y >= b.maxY - 92.0 || liveCursor.y <= b.minY + 32.0) {
                        return
                    }
                }
            }
        }
        let targetArea: CGRect = {
            if let preferredGlobalRect, stageValidFrame(preferredGlobalRect), area.bounds.intersects(preferredGlobalRect) {
                return preferredGlobalRect.intersection(area.bounds)
            }
            if let curTarget, curTarget.mode == "stage", curTarget.displayID == vdisplay.id,
               stageValidFrame(curTarget.globalShownArea), area.bounds.intersects(curTarget.globalShownArea) {
                return curTarget.globalShownArea.intersection(area.bounds)
            }
            return stageFitFrame(viewport: vp, in: area.usable)
        }()
        guard stageValidFrame(targetArea) else { return }
        let rawPt = StageCursor.shared.globalPoint(in: targetArea)
        let insetX = min(16.0, max(2.0, targetArea.width * 0.2))
        let insetY = min(16.0, max(2.0, targetArea.height * 0.2))
        let safeRect = targetArea.insetBy(dx: insetX, dy: insetY)
        let pt = CGPoint(
            x: max(safeRect.minX, min(safeRect.maxX, rawPt.x)),
            y: max(safeRect.minY, min(safeRect.maxY, rawPt.y))
        )
        recordPhysicalCursorIfOnPhysicalDisplay()
        recordStageVirtualCursorWarp()
        CGWarpMouseCursorPosition(pt)
        CGAssociateMouseAndMouseCursorPosition(1)
        if let src = CGEventSource(stateID: .hidSystemState),
           let mv = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
            mv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
            mv.flags = []
            mv.post(tap: .cghidEventTap)
        }
        StageCursor.shared.recordGlobalPoint(pt, in: targetArea)
    }

    func currentScale() -> Double {
        lock.lock()
        defer { lock.unlock() }
        return scale
    }

    func markRemoteInteraction() {
        var hook: (() -> Void)? = nil
        lock.lock()
        lastRemoteInteractionAtMs = monotonicMillis()
        if mode == "stage" {
            hook = onRemoteInteraction
        }
        lock.unlock()
        hook?()
    }

    func setRemoteInteractionHook(_ hook: (() -> Void)?) {
        lock.lock()
        onRemoteInteraction = hook
        lock.unlock()
    }

    func setRemotePointerHoverHook(_ hook: (() -> Void)?) {
        lock.lock()
        onRemotePointerHover = hook
        lock.unlock()
    }

    func recordRemotePointerActivity() {
        lock.lock()
        lastRemotePointerAtMs = monotonicMillis()
        lock.unlock()
    }

    func notifyRemotePointerHover() {
        var hook: (() -> Void)? = nil
        lock.lock()
        lastRemotePointerAtMs = monotonicMillis()
        if mode == "stage" {
            hook = onRemotePointerHover
        }
        lock.unlock()
        hook?()
    }

    func updateActiveDocumentPath(windowId: CGWindowID, pid: pid_t, documentPath: String?) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard var cur = activeTarget,
              cur.mode == "stage",
              cur.windowID == windowId,
              cur.pid == pid else {
            return false
        }
        if cur.documentPath == documentPath {
            return false
        }
        cur.documentPath = documentPath
        activeTarget = cur
        return true
    }

    func clearModalParentStack() {
        lock.lock()
        modalParentStack.removeAll()
        lock.unlock()
    }

    func drainModalParents() -> [StageModalParentEntry] {
        lock.lock()
        let drained = modalParentStack
        modalParentStack.removeAll()
        lock.unlock()
        return drained
    }

    @discardableResult
    func pushModalParent(_ entry: StageModalParentEntry) -> StageModalParentEntry? {
        guard entry.windowId != kCGNullWindowID, entry.pid > 0 else { return nil }
        lock.lock()
        defer { lock.unlock() }
        modalParentStack.removeAll { $0.windowId == entry.windowId }
        var evicted: StageModalParentEntry? = nil
        if modalParentStack.count >= 16 {
            evicted = modalParentStack.removeFirst()
        }
        modalParentStack.append(entry)
        return evicted
    }

    func containsModalParent(windowId: CGWindowID) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return modalParentStack.contains { $0.windowId == windowId }
    }

    @discardableResult
    func consumeModalParentsUpTo(windowId: CGWindowID) -> [StageModalParentEntry] {
        lock.lock()
        defer { lock.unlock() }
        guard let idx = modalParentStack.lastIndex(where: { $0.windowId == windowId }) else {
            return []
        }
        let skipped = Array(modalParentStack[(idx + 1)..<modalParentStack.count])
        modalParentStack.removeSubrange(idx..<modalParentStack.count)
        return skipped
    }

    func popLiveModalParent(excluding excludedWindowId: CGWindowID? = nil) -> StageModalParentEntry? {
        while true {
            lock.lock()
            guard let candidate = modalParentStack.popLast() else {
                lock.unlock()
                return nil
            }
            lock.unlock()
            if let excludedWindowId, candidate.windowId == excludedWindowId {
                continue
            }
            let identity = StageWindowIdentity(id: candidate.windowId, pid: candidate.pid)
            if identity.resolve() != nil {
                return candidate
            }
            if let info = identity.info(),
               (info[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true {
                return candidate
            }
        }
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

func stageIsMinimizedStandardWindowAttributes(
    role: String,
    subrole: String,
    identifier: String,
    isMinimized: Bool,
    isModal: Bool,
    hasMinimizeOrFullScreenButton: Bool
) -> Bool {
    guard role == "AXWindow", isMinimized, !isModal else {
        return false
    }
    if identifier == "open-panel" || identifier == "save-panel" || identifier == "NSAlert" {
        return false
    }
    guard subrole == (kAXStandardWindowSubrole as String) || subrole == "AXDialog" else {
        return false
    }
    return hasMinimizeOrFullScreenButton
}

func stageIsMinimizedStandardWindow(_ window: AXUIElement) -> Bool {
    let role = stageAXRole(window)
    guard role == "AXWindow",
          axCopyBool(window, kAXMinimizedAttribute as String) == true else {
        return false
    }
    let isModal = axCopyBool(window, kAXModalAttribute as String) == true
    let identifier = axCopyString(window, kAXIdentifierAttribute as String) ?? ""
    let subrole = axCopyString(window, kAXSubroleAttribute as String) ?? ""
    let hasMinOrFs = stageAXElement(window, kAXMinimizeButtonAttribute as String) != nil ||
        stageAXElement(window, kAXFullScreenButtonAttribute as String) != nil
    return stageIsMinimizedStandardWindowAttributes(
        role: role,
        subrole: subrole,
        identifier: identifier,
        isMinimized: true,
        isModal: isModal,
        hasMinimizeOrFullScreenButton: hasMinOrFs
    )
}

func stageIsDialogPanel(_ window: AXUIElement) -> Bool {
    if stageIsMinimizedStandardWindow(window) {
        return false
    }
    let identifier = axCopyString(window, kAXIdentifierAttribute as String) ?? ""
    if identifier == "open-panel" || identifier == "save-panel" || identifier == "NSAlert" {
        return true
    }
    if axCopyBool(window, kAXModalAttribute as String) == true {
        return true
    }
    let subrole = axCopyString(window, kAXSubroleAttribute as String) ?? ""
    if subrole == "AXDialog" || subrole == "AXSystemDialog" {
        return true
    }
    let hasFullScreen = stageAXElement(window, kAXFullScreenButtonAttribute as String) != nil
    if !hasFullScreen && stageAXElement(window, kAXCancelButtonAttribute as String) != nil {
        return true
    }
    if subrole.isEmpty && !hasFullScreen && stageAXElement(window, kAXDefaultButtonAttribute as String) != nil {
        return true
    }
    return false
}

func stageIsStandardWindow(_ window: AXUIElement) -> Bool {
    guard stageAXRole(window) == "AXWindow" else { return false }
    if stageIsMinimizedStandardWindow(window) {
        return true
    }
    let subrole = axCopyString(window, kAXSubroleAttribute as String) ?? ""
    guard subrole == (kAXStandardWindowSubrole as String) || subrole == "AXFullScreenWindow" else {
        return false
    }
    return !stageIsDialogPanel(window)
}

func stageIsWindowSizeSettable(_ window: AXUIElement) -> Bool {
    var settable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(window, kAXSizeAttribute as CFString, &settable) == .success else {
        return true
    }
    return settable.boolValue
}

func stageIsWindowOnVirtualDisplay(_ frame: CGRect, area: StageDisplayArea) -> Bool {
    guard stageValidFrame(frame) else { return false }
    if area.bounds.contains(CGPoint(x: frame.midX, y: frame.midY)) {
        return true
    }
    let clipped = frame.intersection(area.bounds)
    guard !clipped.isNull, stageValidFrame(clipped) else { return false }
    let winArea = max(1.0, frame.width * frame.height)
    return (clipped.width * clipped.height) >= (winArea * 0.5)
}

/// Primary stageable top-level window / modal dialog / file picker check.
/// Accepts native AppKit AND Electron/Chromium/Qt file pickers (`id=open-panel` / `save-panel` where
/// `AXSubrole` is often `""`), modal confirm/settings/login alerts (`AXDialog`, `AXSystemDialog`, `modal=true`),
/// and frameless desktop windows while excluding borderless splash banners (`AXUnknown`) and tooltips/overlays.
func stageIsStageablePrimaryWindow(_ window: AXUIElement) -> Bool {
    guard stageAXRole(window) == "AXWindow" else { return false }
    let subrole = axCopyString(window, kAXSubroleAttribute as String) ?? ""
    let isDialog = stageIsDialogPanel(window)
    if !isDialog {
        if subrole == "AXFloatingWindow" ||
            subrole == "AXSheet" ||
            subrole == "AXUnknown" ||
            subrole == "AXSystemFloatingWindow" {
            return false
        }
        guard subrole == (kAXStandardWindowSubrole as String) ||
              subrole == "AXFullScreenWindow" ||
              subrole == "AXDialog" ||
              subrole == "AXSystemDialog" ||
              subrole.isEmpty else {
            return false
        }
    } else if subrole == "AXSheet" {
        return false
    }
    let minWidth: CGFloat = isDialog ? 160.0 : 160.0
    let minHeight: CGFloat = isDialog ? 96.0 : 120.0
    if let bounds = axCopyBounds(window), (bounds.width < minWidth || bounds.height < minHeight) {
        return false
    }
    let hasControl = isDialog ||
        stageAXElement(window, kAXCloseButtonAttribute as String) != nil ||
        stageAXElement(window, kAXMinimizeButtonAttribute as String) != nil ||
        stageAXElement(window, kAXFullScreenButtonAttribute as String) != nil ||
        stageAXElement(window, kAXCancelButtonAttribute as String) != nil ||
        stageAXElement(window, kAXDefaultButtonAttribute as String) != nil
    if hasControl {
        return true
    }
    if subrole.isEmpty {
        guard let wid = stageAXWindowID(window),
              let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]],
              let row = rows.first else {
            return false
        }
        let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
        let alpha = (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0.0
        guard (layer == 0 || layer == 8), alpha > 0.05 else {
            return false
        }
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

/// Interactive derived auxiliary/floating window classifier (ADR-0148 §3.3):
/// Accepts focused inspectors, floating palettes (`AXFloatingWindow`), settings boxes, and standalone popups
/// (`CGWindowLayer` in `{0, 3, 8}`, `>= 160x100`, with window close button or modal/dialog controls) spawned by
/// the currently staged app during a remote interaction, while strictly excluding `layer >= 20` transient menus/tooltips
/// and borderless anchored child bubbles (`kAXCloseButtonAttribute == nil && !stageIsDialogPanel`), which stay overlaid
/// in-place on the parent window via `stageComputeTransientPopupUnionFromRows`.
func stageIsAdoptableDerivedAuxiliaryWindow(_ window: AXUIElement, pid: pid_t) -> Bool {
    guard stageAXRole(window) == "AXWindow" else { return false }
    let subrole = axCopyString(window, kAXSubroleAttribute as String) ?? ""
    if subrole == "AXSheet" { return false }
    let isDialog = stageIsDialogPanel(window)
    let hasCloseOrDialogControl = isDialog ||
        stageAXElement(window, kAXCloseButtonAttribute as String) != nil ||
        stageAXElement(window, kAXCancelButtonAttribute as String) != nil ||
        stageAXElement(window, kAXDefaultButtonAttribute as String) != nil
    guard hasCloseOrDialogControl else { return false }
    guard let wid = stageAXWindowID(window),
          wid != kCGNullWindowID else {
        return false
    }
    let identity = StageWindowIdentity(id: wid, pid: pid)
    guard let row = identity.info() else { return false }
    let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
    let alpha = (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0.0
    let onscreen = (row[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
    guard onscreen, alpha > 0.05, (layer == 0 || layer == 3 || layer == 8) else {
        return false
    }
    guard let bounds = axCopyBounds(window) ?? stageCGFrame(row),
          stageValidFrame(bounds),
          bounds.width >= 160.0,
          bounds.height >= 100.0 else {
        return false
    }
    return true
}

/// Pure Z-ordered compositor popup-overhang union over `CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements])`
/// rows (ADR-0148 §3.2). Walks front-to-back, halts `layer <= 0` scanning once `primaryWindowId` is reached, filters out
/// macOS per-display menu-bar strips, physical-monitor neighbors, and off-crop parked-window quarantine corners, and returns
/// non-nil ONLY when a foreground popup/menu genuinely overhangs `primaryFrame` by `> 1.5pt`.
func stageComputeTransientPopupUnionFromRows(
    _ rows: [[String: Any]],
    primaryWindowId: CGWindowID,
    primaryPid: pid_t,
    companionPids: Set<pid_t> = [],
    excludedSameAppWindowIds: Set<CGWindowID> = [],
    primaryFrame: CGRect,
    area: StageDisplayArea,
    ownPid: pid_t = getpid()
) -> CGRect? {
    guard primaryWindowId != kCGNullWindowID,
          primaryPid > 0,
          stageValidFrame(primaryFrame) else {
        return nil
    }
    let proximityEnvelope = primaryFrame.insetBy(dx: -640.0, dy: -480.0)
    let leftParkQuarantine = CGRect(
        x: area.bounds.minX,
        y: area.bounds.maxY - 96.0,
        width: 96.0,
        height: 96.0
    )
    let rightParkQuarantine = CGRect(
        x: area.bounds.maxX - 96.0,
        y: area.bounds.maxY - 96.0,
        width: 96.0,
        height: 96.0
    )
    var seenPrimary = false
    var unionRect: CGRect? = nil

    for row in rows {
        let winNum = CGWindowID((row[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0)
        if winNum == primaryWindowId {
            seenPrimary = true
            continue
        }
        let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        if layer < 0 || layer > 500 {
            continue
        }
        if seenPrimary && layer <= 0 {
            continue
        }
        let ownerPid = pid_t((row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
        if ownerPid <= 0 || ownerPid == ownPid {
            continue
        }
        guard ownerPid == primaryPid || companionPids.contains(ownerPid) else {
            continue
        }
        if layer == 0 && excludedSameAppWindowIds.contains(winNum) {
            continue
        }
        let alpha = (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        guard alpha > 0.01 else {
            continue
        }
        if stageClassifySystemWindowOverlayRow(row, ownPid: ownPid) != nil {
            continue
        }
        guard let rect = stageCGFrame(row),
              rect.width >= 24.0,
              rect.height >= 24.0 else {
            continue
        }
        let isTopMenuBarBackdrop = rect.minY <= area.bounds.minY + 4.0 &&
            (rect.maxY <= area.usable.minY + 6.0 || rect.width >= area.bounds.width * 0.80)
        if isTopMenuBarBackdrop {
            continue
        }
        if leftParkQuarantine.contains(rect.origin) || rightParkQuarantine.contains(rect.origin) {
            continue
        }
        let onVirtual = rect.intersection(area.bounds)
        guard !onVirtual.isNull,
              onVirtual.width >= max(16.0, rect.width * 0.5),
              onVirtual.height >= max(16.0, rect.height * 0.5) else {
            continue
        }
        guard rect.intersects(proximityEnvelope) else {
            continue
        }
        unionRect = unionRect?.union(onVirtual) ?? onVirtual
    }

    guard let u = unionRect else {
        return nil
    }
    let overhangsPrimary = u.minX < primaryFrame.minX - 1.5 ||
        u.minY < primaryFrame.minY - 1.5 ||
        u.maxX > primaryFrame.maxX + 1.5 ||
        u.maxY > primaryFrame.maxY + 1.5
    return overhangsPrimary ? u : nil
}

private enum StageCompanionServiceCache {
    static let lock = NSLock()
    static var cachedAtMs: UInt64 = 0
    static var cachedPids: Set<pid_t> = []
    static let companionBundleIds: [String] = [
        "com.apple.appkit.xpc.openAndSavePanelService",
        "com.apple.SafariPlatformSupport.Helper",
        "com.apple.QuickLookUIService",
        "com.apple.AuthenticationServicesCore.AuthenticationServicesAgent",
    ]

    static func currentPids() -> Set<pid_t> {
        let now = monotonicMillis()
        lock.lock()
        if cachedAtMs > 0 && now >= cachedAtMs && (now - cachedAtMs) < 350 {
            let pids = cachedPids
            lock.unlock()
            return pids
        }
        lock.unlock()

        let resolved: Set<pid_t> = runOnMainSync {
            var out = Set<pid_t>()
            for bid in companionBundleIds {
                for app in NSRunningApplication.runningApplications(withBundleIdentifier: bid) where !app.isTerminated {
                    out.insert(app.processIdentifier)
                }
            }
            return out
        }
        lock.lock()
        cachedAtMs = monotonicMillis()
        cachedPids = resolved
        lock.unlock()
        return resolved
    }
}

func stageLiveTransientPopupUnionRect(
    for identity: StageWindowIdentity,
    primaryFrame: CGRect,
    area: StageDisplayArea
) -> CGRect? {
    guard identity.id != kCGNullWindowID,
          identity.pid > 0,
          stageValidFrame(primaryFrame),
          let rows = CGWindowListCopyWindowInfo(
              [.optionOnScreenOnly, .excludeDesktopElements],
              kCGNullWindowID
          ) as? [[String: Any]] else {
        return nil
    }
    var hasForegroundSameAppLayerZeroOverhang = false
    for row in rows {
        let winNum = CGWindowID((row[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0)
        if winNum == identity.id {
            break
        }
        let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        let ownerPid = pid_t((row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
        guard layer == 0,
              ownerPid == identity.pid,
              let rect = stageCGFrame(row),
              rect.width >= 160.0,
              rect.height >= 100.0,
              rect.intersects(area.bounds) else {
            continue
        }
        let overhangs = rect.minX < primaryFrame.minX - 1.5 ||
            rect.minY < primaryFrame.minY - 1.5 ||
            rect.maxX > primaryFrame.maxX + 1.5 ||
            rect.maxY > primaryFrame.maxY + 1.5
        if overhangs {
            hasForegroundSameAppLayerZeroOverhang = true
            break
        }
    }

    var excludedLayerZeroIds = Set<CGWindowID>()
    if hasForegroundSameAppLayerZeroOverhang && AXIsProcessTrusted() {
        let appAx = stageAXApplication(identity.pid)
        for win in axCopyChildren(appAx, kAXWindowsAttribute as String).prefix(12) {
            AXUIElementSetMessagingTimeout(win, 0.03)
            guard let wid = stageAXWindowID(win), wid != identity.id else {
                continue
            }
            if stageIsStandardWindow(win) ||
                stageIsStageablePrimaryWindow(win) ||
                stageIsAdoptableDerivedAuxiliaryWindow(win, pid: identity.pid) {
                excludedLayerZeroIds.insert(wid)
            }
        }
    }

    return stageComputeTransientPopupUnionFromRows(
        rows,
        primaryWindowId: identity.id,
        primaryPid: identity.pid,
        companionPids: StageCompanionServiceCache.currentPids(),
        excludedSameAppWindowIds: excludedLayerZeroIds,
        primaryFrame: primaryFrame,
        area: area
    )
}

func stageIsPanel(_ element: AXUIElement) -> Bool {
    let role = stageAXRole(element)
    if role == "AXSheet" || role == "AXDrawer" { return true }
    guard role == "AXWindow" else { return false }
    let subrole = axCopyString(element, kAXSubroleAttribute as String) ?? ""
    return ["AXSheet", "AXDialog", "AXSystemDialog", "AXFloatingWindow"].contains(subrole) || stageIsDialogPanel(element)
}

/// Reads raw AX position + size even for 0-width / 0.5pt-width `AXSplitter` dividers on macOS Tahoe.
private func stageCopyRawAxRect(_ elem: AXUIElement) -> CGRect? {
    var pRef: CFTypeRef?
    var sRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(elem, kAXPositionAttribute as CFString, &pRef) == .success,
          AXUIElementCopyAttributeValue(elem, kAXSizeAttribute as CFString, &sRef) == .success,
          let pv = pRef,
          let sv = sRef,
          CFGetTypeID(pv) == AXValueGetTypeID(),
          CFGetTypeID(sv) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pv as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sv as! AXValue, .cgSize, &sz),
          pt.x.isFinite, pt.y.isFinite,
          sz.width.isFinite, sz.height.isFinite,
          sz.width >= 0.0, sz.height >= 0.0 else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

enum StageSplitColumnsState: Equatable {
    case expanded
    case collapsed
    case indeterminate
}

/// Inspects up to depth 3 of `window`'s AX hierarchy (`<= 150ms` bounded budget) to classify whether a primary
/// `AXSplitGroup` (`NSSplitView` / SwiftUI `NavigationSplitView`) currently has `>= 2` expanded columns open.
/// Returns `.indeterminate` if the target app's main thread is busy animating and exceeds the AX budget, so Stage
/// never mistakes an in-flight open animation for a collapsed single-column state.
func stageWindowSplitColumnsState(_ window: AXUIElement, windowFrame: CGRect? = nil) -> StageSplitColumnsState {
    guard AXIsProcessTrusted() else { return .indeterminate }
    let refFrame = windowFrame ?? axCopyBounds(window) ?? .zero
    guard stageValidFrame(refFrame), refFrame.width >= 320.0, refFrame.height >= 160.0 else {
        return .collapsed
    }
    let deadline = monotonicMillis() + 150
    var timedOut = false
    let skipRoles: Set<String> = [
        "AXToolbar",
        "AXMenuBar",
        "AXButton",
        "AXStaticText",
        "AXTextField",
        "AXTextArea",
        "AXImage",
        "AXScrollBar",
        "AXTitleUIElement",
    ]

    func walk(_ element: AXUIElement, depth: Int) -> Bool {
        guard depth <= 3 else { return false }
        if monotonicMillis() >= deadline {
            timedOut = true
            return false
        }
        for child in axCopyChildren(element).prefix(14) {
            if monotonicMillis() >= deadline {
                timedOut = true
                return false
            }
            AXUIElementSetMessagingTimeout(child, 0.045)
            let role = stageAXRole(child)
            if role.isEmpty || skipRoles.contains(role) {
                continue
            }
            if role == "AXSplitGroup" {
                if let sb = axCopyBounds(child),
                   stageValidFrame(sb),
                   sb.width >= refFrame.width * 0.55,
                   sb.height >= refFrame.height * 0.40 {
                    var directChildren: [(role: String, bounds: CGRect)] = []
                    let rawSub = axCopyChildren(child).prefix(10)
                    for sub in rawSub {
                        if monotonicMillis() >= deadline {
                            timedOut = true
                            return false
                        }
                        AXUIElementSetMessagingTimeout(sub, 0.035)
                        let sRole = stageAXRole(sub)
                        if let sRect = stageCopyRawAxRect(sub) {
                            directChildren.append((role: sRole, bounds: sRect))
                        }
                    }
                    if stageSplitGroupHasExpandedColumns(splitBounds: sb, children: directChildren) {
                        return true
                    }
                }
            }
            if depth < 3 && walk(child, depth: depth + 1) {
                return true
            }
            if timedOut {
                return false
            }
        }
        return false
    }

    if walk(window, depth: 0) {
        return .expanded
    }
    return timedOut ? .indeterminate : .collapsed
}

/// Measures the true unclipped horizontal content envelope of `window` (`<= 110ms` bounded budget).
/// Many modern declarative desktop UI frameworks (SwiftUI `NSHostingView` without `.contentMinSize`,
/// Electron/Web `overflow: hidden` shells, Qt/QML) allow `AXWindow.size.width` to shrink to `390pt`
/// while internal non-horizontally-scrollable subviews/toolbars/composers retain a larger intrinsic `minWidth`
/// and clip off both left and right edges of the window buffer.
/// Stops at horizontally scrollable containers (`AXHorizontalScrollBar != nil`) and virtualized document
/// views (`AXWebArea`, `AXTable`, `AXOutline`, `AXList`, `AXGrid`) so legitimate scrollable content never
/// inflates window width.
func stageMeasureUnclippedContentMinWidth(_ window: AXUIElement, windowFrame: CGRect) -> CGFloat {
    guard AXIsProcessTrusted(),
          stageValidFrame(windowFrame),
          windowFrame.width >= 160.0,
          windowFrame.height >= 120.0 else {
        return windowFrame.width
    }
    let deadline = monotonicMillis() + 110
    var minX = windowFrame.minX
    var maxX = windowFrame.maxX
    let stopDocumentRoles: Set<String> = [
        "AXWebArea",
        "AXTable",
        "AXOutline",
        "AXList",
        "AXGrid",
        "AXMenuBar",
    ]
    let leafControlRoles: Set<String> = [
        "AXButton",
        "AXPopUpButton",
        "AXMenuButton",
        "AXSegmentedControl",
        "AXTextField",
        "AXSearchField",
        "AXCheckBox",
        "AXRadioButton",
    ]

    func walk(_ elem: AXUIElement, depth: Int) {
        guard depth <= 6, monotonicMillis() < deadline else { return }
        AXUIElementSetMessagingTimeout(elem, 0.035)
        let role = stageAXRole(elem)
        if role.isEmpty || stopDocumentRoles.contains(role) || role == "AXScrollBar" {
            return
        }
        guard let r = axCopyBounds(elem),
              stageValidFrame(r),
              r.width >= 16.0,
              r.width <= 1_600.0,
              r.height >= 14.0 else {
            return
        }
        guard r.maxY > windowFrame.minY + 6.0 && r.minY < windowFrame.maxY - 6.0 else {
            return
        }
        // Reject stale un-translated child coordinates when Chromium/Electron asynchronously updates
        // its AX subtree 1-2 ticks after `windowFrame.origin.x` moved across the virtual display.
        guard r.maxX > windowFrame.minX + 4.0,
              r.minX < windowFrame.maxX - 4.0,
              r.minX >= windowFrame.minX - 80.0,
              r.maxX <= windowFrame.maxX + 120.0 else {
            return
        }
        if role == "AXToolbar" {
            let toolbarOverflows = (r.minX < windowFrame.minX - 3.0) || (r.maxX > windowFrame.maxX + 3.0)
            if toolbarOverflows {
                minX = min(minX, r.minX)
                maxX = max(maxX, r.maxX)
            }
            return
        }
        if role == "AXScrollArea" {
            let hasHorizontalScrollBar = stageAXElement(elem, kAXHorizontalScrollBarAttribute as String) != nil
            if hasHorizontalScrollBar {
                return
            }
            for child in axCopyChildren(elem).prefix(16) {
                if monotonicMillis() >= deadline { return }
                walk(child, depth: depth + 1)
            }
            return
        }
        // Only measure interactive leaf controls (never passive AXScrollArea / AXGroup containers, which in
        // SwiftUI can retain a historical high-water-mark frame width and cause a positive-feedback ratchet).
        if leafControlRoles.contains(role) {
            minX = min(minX, r.minX)
            maxX = max(maxX, r.maxX)
            return
        }
        guard depth < 6 else { return }
        for child in axCopyChildren(elem).prefix(16) {
            if monotonicMillis() >= deadline { return }
            walk(child, depth: depth + 1)
        }
    }

    for child in axCopyChildren(window).prefix(16) {
        if monotonicMillis() >= deadline { break }
        walk(child, depth: 1)
    }
    let span = maxX - minX
    if span > windowFrame.width + 4.0 {
        return min(2_400.0, (span + 18.0).rounded(.up))
    }
    return windowFrame.width
}

func stageEffectiveWindowGeometry(
    window: AXUIElement,
    frame: CGRect,
    panel: CGRect?,
    isResizable: Bool,
    isModal: Bool
) -> StageWindowGeometry {
    guard isResizable && !isModal && stageValidFrame(frame) else {
        return StageWindowGeometry(frame: frame, panel: panel)
    }
    let requiredW = stageMeasureUnclippedContentMinWidth(window, windowFrame: frame)
    guard requiredW > frame.width + 4.0 else {
        return StageWindowGeometry(frame: frame, panel: panel)
    }
    let expandedFrame = CGRect(x: frame.minX, y: frame.minY, width: requiredW, height: frame.height)
    return StageWindowGeometry(frame: expandedFrame, panel: panel)
}

/// Finds an attached `AXSheet` / `AXDrawer` for `window`, checking BOTH `window`'s direct `AXChildren`
/// (native AppKit sheets) AND `appAx`'s `AXWindows` list for `role == "AXSheet"` / `subrole == "AXSheet"`
/// (Chromium / Electron sheets, which expose `AXSheet` at depth 0 of `appAx.AXWindows` rather than `win.AXChildren`).
func stageFindAttachedSheet(window: AXUIElement, pid: pid_t, windowFrame: CGRect? = nil) -> AXUIElement? {
    for child in axCopyChildren(window).prefix(24) {
        AXUIElementSetMessagingTimeout(child, 0.03)
        let role = stageAXRole(child)
        let sub = axCopyString(child, kAXSubroleAttribute as String) ?? ""
        if role == "AXSheet" || role == "AXDrawer" || sub == "AXSheet" {
            return child
        }
    }
    let envelope = (windowFrame ?? axCopyBounds(window)).map { $0.insetBy(dx: -800, dy: -600) }
    let appAx = stageAXApplication(pid)
    for item in axCopyChildren(appAx, kAXWindowsAttribute as String).prefix(12) {
        if CFEqual(item, window) { continue }
        AXUIElementSetMessagingTimeout(item, 0.03)
        let role = stageAXRole(item)
        let sub = axCopyString(item, kAXSubroleAttribute as String) ?? ""
        guard role == "AXSheet" || sub == "AXSheet" else { continue }
        if let env = envelope, let rect = axCopyBounds(item), stageValidFrame(rect) {
            if !rect.intersects(env) { continue }
        }
        return item
    }
    return nil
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

func stageIsPosixPidAlive(_ pid: pid_t) -> Bool {
    guard pid > 1 else { return false }
    if Darwin.kill(pid, 0) == 0 {
        return true
    }
    return errno == EPERM
}

/// Terminates target POSIX process(es) with a bounded graceful phase followed by automatic
/// `SIGKILL` escalation so background-resident or completely hung/beachballing apps never survive.
@discardableResult
func stageTerminatePosixPids(
    _ pids: [pid_t],
    gracefulTimeoutMs: UInt64 = 420,
    forceTimeoutMs: UInt64 = 240,
    requestGracefulQuit: (pid_t) -> Void,
    requestForceQuit: ((pid_t) -> Void)? = nil,
    reapChildren: Bool = false
) -> Bool {
    let uniquePids = Array(Set(pids.filter { $0 > 1 && $0 != getpid() && $0 != getppid() }))
    guard !uniquePids.isEmpty else { return false }

    func allExited() -> Bool {
        for p in uniquePids {
            if reapChildren {
                var status: Int32 = 0
                _ = Darwin.waitpid(p, &status, WNOHANG)
            }
            if stageIsPosixPidAlive(p) {
                return false
            }
        }
        return true
    }

    for p in uniquePids where stageIsPosixPidAlive(p) {
        requestGracefulQuit(p)
    }
    if stageWait(until: monotonicMillis() + gracefulTimeoutMs, pollMs: 20, allExited) {
        return true
    }

    for p in uniquePids where stageIsPosixPidAlive(p) {
        requestForceQuit?(p)
        _ = Darwin.kill(p, SIGKILL)
    }
    return stageWait(until: monotonicMillis() + forceTimeoutMs, pollMs: 15, allExited)
}

// MARK: - macOS System Window Overlays (Mission Control / App Exposé / Show Desktop) & Managed Spaces

/// Pure classifier for `CGWindowListCopyWindowInfo([.optionOnScreenOnly])` entries belonging to
/// macOS `WindowManager` / `Dock` overlays (`Ctrl+↑` / `F3` Mission Control, `Ctrl+↓` App Exposé,
/// `F11` / `Fn+H` / click-wallpaper Show Desktop). Ignores normal Dock strips, Notification Center,
/// Siri background layers, and Orbis's own privacy curtain windows.
func stageClassifySystemWindowOverlayRow(_ row: [String: Any], ownPid: pid_t = getpid()) -> String? {
    let ownerPid = pid_t((row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
    if ownerPid == ownPid {
        return nil
    }
    let alpha = (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
    guard alpha > 0.01 else { return nil }
    let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    let owner = (row[kCGWindowOwnerName as String] as? String) ?? ""
    let name = (row[kCGWindowName as String] as? String) ?? ""

    if owner == "WindowManager" {
        if name == "ExposeShieldWindow" { return "expose" }
        if name == "ShowDesktopOverlay" { return "show_desktop" }
        if name == "Spaces Bar" { return "mission_control" }
    }
    if (18...21).contains(layer),
       (owner == "Dock" || owner == "程序坞" || name == "Dock"),
       let rect = stageCGFrame(row),
       rect.width >= 400,
       rect.height >= 300 {
        return "dock_expose"
    }
    return nil
}

func stageActiveSystemWindowOverlayKind() -> String? {
    guard let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    let ownPid = getpid()
    for row in rows {
        if let kind = stageClassifySystemWindowOverlayRow(row, ownPid: ownPid) {
            return kind
        }
    }
    return nil
}

func stageIsSystemWindowOverlayActive() -> Bool {
    stageActiveSystemWindowOverlayKind() != nil
}

private func stagePostSyntheticEscapeKey() {
    guard let src = CGEventSource(stateID: .hidSystemState),
          let down = CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: false) else {
        return
    }
    // Tag with `kOrbisEventUserData` so `StagePrivacyCover` ignores synthetic Esc presses.
    down.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
    up.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
    down.flags = []
    up.flags = []
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
}

/// Exits active macOS Mission Control / App Exposé / Show Desktop overlays so `WindowManager`
/// restores `kCGWindowIsOnscreen == true` and normal AppKit window bounds before Stage placement.
@discardableResult
func stageDismissSystemWindowOverlaysIfNeeded(timeoutMs: UInt64 = 850) -> Bool {
    guard stageIsSystemWindowOverlayActive() else { return false }
    let start = monotonicMillis()
    stagePostSyntheticEscapeKey()

    let firstWaitMs = min(timeoutMs, 720)
    var cleared = stageWait(until: start + firstWaitMs, pollMs: 16) {
        !stageIsSystemWindowOverlayActive()
    }
    if !cleared {
        // Retry once in case a nested Quick Look preview or search field inside Exposé consumed the first Esc.
        stagePostSyntheticEscapeKey()
        let retryEnd = max(start + timeoutMs, monotonicMillis() + 520)
        cleared = stageWait(until: retryEnd, pollMs: 16) {
            !stageIsSystemWindowOverlayActive()
        }
    }
    if cleared {
        usleep(25_000)
    }
    return true
}

private enum StageSkyLightSpaces {
    typealias MainConnFn = @convention(c) () -> Int32
    typealias CopyDisplaySpacesFn = @convention(c) (Int32) -> CFArray?
    typealias CopySpacesForWindowsFn = @convention(c) (Int32, Int32, CFArray) -> CFArray?
    typealias MoveWindowsToSpaceFn = @convention(c) (Int32, CFArray, UInt64) -> Void

    static let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
    static let mainConnection = dlsym(rtldDefault, "SLSMainConnectionID").map {
        unsafeBitCast($0, to: MainConnFn.self)
    }
    static let copyDisplaySpaces = dlsym(rtldDefault, "SLSCopyManagedDisplaySpaces").map {
        unsafeBitCast($0, to: CopyDisplaySpacesFn.self)
    }
    static let copySpacesForWindows = dlsym(rtldDefault, "SLSCopySpacesForWindows").map {
        unsafeBitCast($0, to: CopySpacesForWindowsFn.self)
    }
    static let moveWindowsToSpace = dlsym(rtldDefault, "SLSMoveWindowsToManagedSpace").map {
        unsafeBitCast($0, to: MoveWindowsToSpaceFn.self)
    }
}

func stageActiveManagedSpaceIds() -> Set<UInt64> {
    guard let mainConn = StageSkyLightSpaces.mainConnection,
          let copyDisp = StageSkyLightSpaces.copyDisplaySpaces else {
        return []
    }
    let cid = mainConn()
    guard cid != 0,
          let displays = copyDisp(cid) as? [[String: Any]] else {
        return []
    }
    var out = Set<UInt64>()
    for entry in displays {
        if let cur = entry["Current Space"] as? [String: Any] {
            if let id64 = (cur["id64"] as? NSNumber)?.uint64Value, id64 > 0 {
                out.insert(id64)
            } else if let msid = (cur["ManagedSpaceID"] as? NSNumber)?.uint64Value, msid > 0 {
                out.insert(msid)
            }
        }
    }
    return out
}

func stageManagedSpaceId(forDisplay displayId: CGDirectDisplayID) -> UInt64? {
    guard displayId != kCGNullDirectDisplay,
          let mainConn = StageSkyLightSpaces.mainConnection,
          let copyDisp = StageSkyLightSpaces.copyDisplaySpaces,
          let uuidRef = CGDisplayCreateUUIDFromDisplayID(displayId)?.takeRetainedValue() else {
        return nil
    }
    let targetUuid = (CFUUIDCreateString(nil, uuidRef) as String).uppercased()
    let cid = mainConn()
    guard cid != 0,
          let displays = copyDisp(cid) as? [[String: Any]] else {
        return nil
    }
    let isMain = (displayId == CGMainDisplayID())
    for entry in displays {
        let rawId = ((entry["Display Identifier"] as? String) ?? "").uppercased()
        guard rawId == targetUuid || (isMain && rawId == "MAIN") else { continue }
        if let cur = entry["Current Space"] as? [String: Any] {
            if let id64 = (cur["id64"] as? NSNumber)?.uint64Value, id64 > 0 {
                return id64
            }
            if let msid = (cur["ManagedSpaceID"] as? NSNumber)?.uint64Value, msid > 0 {
                return msid
            }
        }
    }
    return nil
}

func stageWindowSpaceIds(_ windowId: CGWindowID) -> Set<UInt64> {
    guard windowId != kCGNullWindowID,
          let mainConn = StageSkyLightSpaces.mainConnection,
          let copySpaces = StageSkyLightSpaces.copySpacesForWindows else {
        return []
    }
    let cid = mainConn()
    guard cid != 0,
          let arr = copySpaces(cid, 0x7, [NSNumber(value: windowId)] as CFArray) as? [NSNumber] else {
        return []
    }
    return Set(arr.map(\.uint64Value).filter { $0 > 0 })
}

func stageIsWindowOnInactiveManagedSpace(_ windowId: CGWindowID, activeSpaces: Set<UInt64>) -> Bool {
    guard !activeSpaces.isEmpty else { return false }
    let winSpaces = stageWindowSpaceIds(windowId)
    return !winSpaces.isEmpty && winSpaces.isDisjoint(with: activeSpaces)
}

func stageTryMoveWindowToDisplaySpace(windowId: CGWindowID, displayId: CGDirectDisplayID?) {
    guard windowId != kCGNullWindowID,
          let displayId,
          let spaceId = stageManagedSpaceId(forDisplay: displayId),
          let mainConn = StageSkyLightSpaces.mainConnection,
          let moveFn = StageSkyLightSpaces.moveWindowsToSpace else {
        return
    }
    let cid = mainConn()
    guard cid != 0 else { return }
    moveFn(cid, [NSNumber(value: windowId)] as CFArray, spaceId)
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

    private var savedPhysicalFrames: [CGWindowID: (pid: pid_t, meta: OriginalWindowMeta)] = [:]

    private func physicalDisplayRects() -> [CGRect] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(32, &ids, &count) == .success else { return [] }
        var out: [CGRect] = []
        for id in ids.prefix(Int(count)) where CGDisplayVendorNumber(id) != StageDisplay.vendor {
            let b = CGDisplayBounds(id)
            if stageValidFrame(b) {
                out.append(b)
            }
        }
        return out
    }

    private func isFrameOnPhysicalDisplay(_ frame: CGRect) -> Bool {
        guard stageValidFrame(frame) else { return false }
        let rects = physicalDisplayRects()
        guard !rects.isEmpty else { return true }
        let center = CGPoint(x: frame.midX, y: frame.midY)
        if rects.contains(where: { $0.contains(center) }) {
            return true
        }
        let winArea = max(1.0, frame.width * frame.height)
        for r in rects {
            let inter = frame.intersection(r)
            if !inter.isNull, stageValidFrame(inter), (inter.width * inter.height) >= (winArea * 0.45) {
                return true
            }
        }
        return false
    }

    private func clampFrameToPhysicalDisplay(_ frame: CGRect) -> CGRect {
        let rects = physicalDisplayRects()
        guard !rects.isEmpty else { return frame }
        if isFrameOnPhysicalDisplay(frame) {
            return frame
        }
        let primary = CGDisplayBounds(CGMainDisplayID())
        let host = (stageValidFrame(primary) && CGDisplayVendorNumber(CGMainDisplayID()) != StageDisplay.vendor)
            ? primary
            : rects[0]
        let topInset: CGFloat = 32.0
        let bottomInset: CGFloat = 40.0
        let availW = max(240.0, host.width - 32.0)
        let availH = max(200.0, host.height - topInset - bottomInset)
        let w = min(availW, max(320.0, frame.width))
        let h = min(availH, max(240.0, frame.height))
        let x = (host.minX + (host.width - w) * 0.5).rounded()
        let y = (host.minY + topInset + (availH - h) * 0.4).rounded()
        return CGRect(x: x, y: y, width: w, height: h)
    }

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

    private func setWindowFrame(
        _ element: AXUIElement,
        to rect: CGRect,
        within usable: CGRect? = nil,
        moveFirst: Bool
    ) {
        var size = rect.size
        guard let sVal = AXValueCreate(.cgSize, &size) else {
            return
        }
        // Raise per-element AX timeout during synchronous window resize so Chromium/Electron windows with
        // `AXEnhancedUserInterface` active never abort mid-reflow under the 50ms discovery timeout.
        AXUIElementSetMessagingTimeout(element, 0.25)
        defer {
            AXUIElementSetMessagingTimeout(element, 0.06)
        }
        func resolvedFinalOrigin(for finalWidth: CGFloat) -> CGPoint {
            guard let usable, usable.width > 0 else {
                return rect.origin
            }
            if abs(finalWidth - rect.width) > 1.0 {
                let rightAlignedX = max(usable.minX, usable.maxX - max(1.0, finalWidth))
                return CGPoint(x: rightAlignedX, y: rect.minY)
            }
            return rect.origin
        }
        if moveFirst {
            var entryOrigin = usable.map { CGPoint(x: $0.minX, y: rect.minY) } ?? rect.origin
            if let entryVal = AXValueCreate(.cgPoint, &entryOrigin) {
                _ = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, entryVal)
            }
            // Yield one brief AppKit RunLoop turn (~18ms) after crossing onto the 2560pt virtual display
            // so `NSWindow` updates its owning `NSScreen` max-height constraint (otherwise apps like Finder
            // clamp `AXSize.height` to the previous 1080p physical monitor's ~1050pt work area).
            usleep(18_000)
            _ = AXUIElementSetAttributeValue(element, kAXSizeAttribute as CFString, sVal)
            let actualW = axCopyBounds(element)?.width ?? rect.width
            var finalOrigin = resolvedFinalOrigin(for: actualW)
            if let finalVal = AXValueCreate(.cgPoint, &finalOrigin) {
                _ = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, finalVal)
            }
        } else {
            let curBounds = axCopyBounds(element)
            let movingLeftBeforeGrow = curBounds.map { rect.minX < $0.minX - 1.0 } ?? false
            if movingLeftBeforeGrow {
                // Right-wall-anchored windows (`cur.maxX == usable.maxX`) cannot widen until AppKit/Chromium
                // commits a smaller `frame.origin.x`; otherwise `kAXSizeAttribute` clamps against `usable.maxX`.
                var preOrigin = usable.map {
                    CGPoint(x: max($0.minX, rect.minX - 64.0), y: rect.minY)
                } ?? rect.origin
                if let preVal = AXValueCreate(.cgPoint, &preOrigin) {
                    _ = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, preVal)
                }
                _ = stageWait(until: monotonicMillis() + 45, pollMs: 4) {
                    guard let moved = axCopyBounds(element) else { return false }
                    return moved.minX <= rect.minX + 2.0
                }
                usleep(8_000)
            }
            _ = AXUIElementSetAttributeValue(element, kAXSizeAttribute as CFString, sVal)
            if movingLeftBeforeGrow,
               let firstTry = axCopyBounds(element),
               firstTry.width < rect.width - 1.5 {
                usleep(12_000)
                _ = AXUIElementSetAttributeValue(element, kAXSizeAttribute as CFString, sVal)
            }
            let actualW = axCopyBounds(element)?.width ?? rect.width
            var finalOrigin = resolvedFinalOrigin(for: actualW)
            if let finalVal = AXValueCreate(.cgPoint, &finalOrigin) {
                _ = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, finalVal)
            }
        }
        // Guard against AppKit bottom-left coordinate Y-drift (`topLeft.y = rect.minY + desiredH - actualH`)
        // when an app clamps or snaps height immediately after `kAXPositionAttribute` / `kAXSizeAttribute`.
        if let post = axCopyBounds(element) {
            let expectedOrigin = resolvedFinalOrigin(for: post.width)
            if abs(post.minX - expectedOrigin.x) > 1.5 || abs(post.minY - expectedOrigin.y) > 1.5 {
                var snapOrigin = expectedOrigin
                if let snapVal = AXValueCreate(.cgPoint, &snapOrigin) {
                    _ = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, snapVal)
                }
            }
        }
    }

    private func attachedPanelRect(for identity: StageWindowIdentity, window: AXUIElement, frame: CGRect, displayBounds: CGRect) -> CGRect? {
        var panelUnion: CGRect? = nil
        let nearbyWindowEnvelope = frame.insetBy(dx: -800, dy: -600)
        for child in axCopyChildren(window).prefix(24) {
            AXUIElementSetMessagingTimeout(child, 0.03)
            guard stageIsPanel(child),
                  let rect = axCopyBounds(child),
                  stageValidFrame(rect),
                  rect.width >= 100,
                  rect.height >= 64,
                  (rect.intersects(displayBounds) || rect.intersects(nearbyWindowEnvelope)) else {
                continue
            }
            panelUnion = panelUnion?.union(rect) ?? rect
        }
        if let topSheet = stageFindAttachedSheet(window: window, pid: identity.pid, windowFrame: frame),
           let rect = axCopyBounds(topSheet),
           stageValidFrame(rect),
           rect.width >= 100,
           rect.height >= 64,
           (rect.intersects(displayBounds) || rect.intersects(nearbyWindowEnvelope)) {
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
        _ = stageDismissSystemWindowOverlaysIfNeeded()
        StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle()
        // Prefer AX logical bounds over `CGWindowBounds` so animating Mission Control / App Exposé
        // thumbnail matrices or Show Desktop off-edge offsets never pollute `savedPhysicalFrames`.
        var preFrame = axWindow.flatMap(axCopyBounds) ?? identity.frame() ?? .zero
        var wasMinimized = false
        var wasFullScreen = false

        // Cross-space windows can be absent from AXWindows until app activates once.
        if axWindow == nil, identity.info() != nil {
            _ = runOnMainSync { app.activate(options: [.activateIgnoringOtherApps]) }
            _ = AXUIElementSetAttributeValue(stageAXApplication(identity.pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            _ = stageWait(until: monotonicMillis() + 450) {
                axWindow = identity.resolve()
                return axWindow != nil
            }
            if let axBounds = axWindow.flatMap(axCopyBounds), stageValidFrame(axBounds) {
                preFrame = axBounds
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
            let isFsAttr = (axCopyBool(win, "AXFullScreen") == true) ||
                (axCopyString(win, kAXSubroleAttribute as String) == "AXFullScreenWindow")
            if isFsAttr {
                wasFullScreen = true
                let fsBefore = identity.frame() ?? axCopyBounds(win) ?? preFrame
                _ = AXUIElementSetAttributeValue(win, "AXFullScreen" as CFString, kCFBooleanFalse)
                _ = stageWait(until: monotonicMillis() + 900) {
                    axCopyBool(win, "AXFullScreen") != true &&
                        axCopyString(win, kAXSubroleAttribute as String) != "AXFullScreenWindow"
                }
                axWindow = identity.resolve() ?? win
                // Wait briefly for WindowServer's fullscreen-exit Space animation to settle so our
                // subsequent `setWindowFrame` is not overwritten mid-transition.
                var lastFsPoll: CGRect? = nil
                _ = stageWait(until: monotonicMillis() + 360, pollMs: 30) {
                    guard let curWin = axWindow,
                          let f = axCopyBounds(curWin) ?? identity.frame() else { return false }
                    if stageValidFrame(fsBefore), stageSameFrame(f, fsBefore, tolerance: 2.0) {
                        lastFsPoll = f
                        return false
                    }
                    if let prev = lastFsPoll, stageSameFrame(f, prev, tolerance: 1.0) {
                        return true
                    }
                    lastFsPoll = f
                    return false
                }
            }
        }

        let capturedFrame = stageValidFrame(preFrame) ? preFrame : (axWindow.flatMap(axCopyBounds) ?? identity.frame() ?? .zero)
        let meta: OriginalWindowMeta? = {
            if let existing = savedPhysicalFrames[identity.id] {
                return existing.meta
            }
            guard stageValidFrame(capturedFrame) else { return nil }
            let safePhysicalFrame = isFrameOnPhysicalDisplay(capturedFrame)
                ? capturedFrame
                : clampFrameToPhysicalDisplay(capturedFrame)
            let record = OriginalWindowMeta(
                frame: safePhysicalFrame,
                wasMinimized: wasMinimized,
                wasFullScreen: wasFullScreen
            )
            savedPhysicalFrames[identity.id] = (identity.pid, record)
            return record
        }()
        return (!app.isTerminated && (identity.info() != nil || axWindow != nil), meta)
    }

    private func placeWindowOptimistically(
        identity: StageWindowIdentity,
        viewport: CGSize,
        area: StageDisplayArea,
        previousTarget: StageCaptureTarget?
    ) -> (
        geometry: StageWindowGeometry,
        localShownArea: CGRect,
        meta: OriginalWindowMeta?,
        isModalDialog: Bool,
        isResizable: Bool,
        hadExpandedSplitColumns: Bool,
        clampedPortraitMinWidth: CGFloat?,
        restoredWindowIds: [String]
    )? {
        _ = stageDismissSystemWindowOverlaysIfNeeded()
        let wasInitiallyOnscreen = (identity.info()?[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
        var axWin = identity.resolve()
        let prep = prepareWindowOnce(identity: identity, axWindow: &axWin)
        guard prep.ready else { return nil }

        guard let win = axWin else {
            // AX unavailable (e.g., permission or non-AX surface): read CG bounds if already on display.
            guard let cgFrame = identity.frame(),
                  let local = area.clampedLocalCrop(cgFrame) else {
                return nil
            }
            return (StageWindowGeometry(frame: cgFrame), local, prep.meta, false, false, false, nil, [])
        }

        let isModal = stageIsDialogPanel(win) || !stageIsStandardWindow(win)
        let isResizable = !isModal && stageIsWindowSizeSettable(win)
        let initialFrame = axCopyBounds(win) ?? identity.frame() ?? .zero

        // Park the outgoing staged window into the off-crop bottom-right corner of the virtual display
        // so translucent vibrancy sidebars on the newly staged window never bleed the old window behind them,
        // without flashing the outgoing window back onto the physical display. Roll back automatically if placement fails.
        var parkedPrevWindow: (ax: AXUIElement, origin: CGPoint)? = nil
        var placementSucceeded = false
        defer {
            if !placementSucceeded, let parked = parkedPrevWindow {
                var restoreOrigin = parked.origin
                if let pVal = AXValueCreate(.cgPoint, &restoreOrigin) {
                    _ = AXUIElementSetAttributeValue(parked.ax, kAXPositionAttribute as CFString, pVal)
                }
            }
        }
        if let prev = previousTarget,
           prev.mode == "stage",
           let prevWid = prev.windowID,
           let prevPid = prev.pid,
           prevWid != identity.id {
            if let prevAx = StageWindowIdentity(id: prevWid, pid: prevPid).resolve() {
                let prevOrigin = axCopyBounds(prevAx)?.origin
                    ?? (stageValidFrame(prev.lastMeasuredFrame) ? prev.lastMeasuredFrame.origin : nil)
                var parkOrigin = CGPoint(
                    x: area.bounds.minX + 16,
                    y: max(area.bounds.minY + 40, area.bounds.maxY - 48)
                )
                if let pVal = AXValueCreate(.cgPoint, &parkOrigin) {
                    if let prevOrigin {
                        parkedPrevWindow = (prevAx, prevOrigin)
                    }
                    _ = AXUIElementSetAttributeValue(prevAx, kAXPositionAttribute as CFString, pVal)
                }
            }
        }

        // STEP 1: Activate & make main/key FIRST, BEFORE committing `setWindowFrame`!
        // Many macOS apps (e.g. `Gemini.app`) hook `applicationDidBecomeActive:` / `windowDidBecomeMain:`
        // and center their window onto the active mouse screen; running activation first (with cursor
        // anchored on the virtual display only when actually activating/promoting) and waiting for `isActive`
        // ensures activation callbacks cannot overwrite our subsequent Stage placement.
        let runningApp: NSRunningApplication? = runOnMainSync {
            NSRunningApplication(processIdentifier: identity.pid)
        }
        let prefersWide = isResizable && stagePrefersWidePortraitCanvas(
            bundleId: runningApp?.bundleIdentifier,
            viewport: viewport,
            isModal: isModal
        )
        let trialViewportRect = stageFitPortraitWideAwareFrame(
            viewport: viewport,
            in: area.usable,
            prefersWideCanvas: prefersWide
        )
        let wasActive = runningApp?.isActive ?? false
        let wasMain = axCopyBool(win, kAXMainAttribute as String) == true
        if !wasActive || !wasMain {
            StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle(in: trialViewportRect)
        }
        if !wasActive {
            _ = runOnMainSync {
                runningApp?.activate(options: [.activateIgnoringOtherApps])
            }
            _ = AXUIElementSetAttributeValue(stageAXApplication(identity.pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }
        if !wasMain {
            _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
        }
        if let childSheet = stageFindAttachedSheet(window: win, pid: identity.pid, windowFrame: initialFrame) {
            _ = AXUIElementSetAttributeValue(childSheet, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            _ = AXUIElementPerformAction(childSheet, kAXRaiseAction as CFString)
        } else {
            let appAx = stageAXApplication(identity.pid)
            let existingFocus = stageAXElement(appAx, kAXFocusedUIElementAttribute as String)
            let existingRole = existingFocus.map(stageAXRole) ?? ""
            if existingFocus == nil || existingRole == "AXWindow" || existingRole == "AXApplication" {
                _ = AXUIElementSetAttributeValue(win, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            }
            _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
        }
        if !wasActive, let runningApp {
            _ = stageWait(until: monotonicMillis() + 120, pollMs: 10) {
                runningApp.isTerminated || runningApp.isActive
            }
            // Allow one brief AppKit RunLoop turn for `applicationDidBecomeActive:` window-centering hooks to finish.
            usleep(25_000)
        }

        let postActivateFrame = axCopyBounds(win) ?? identity.frame() ?? initialFrame
        let alreadyOnVirtual = stageIsWindowOnVirtualDisplay(postActivateFrame, area: area)
        let isPortrait = viewport.height > viewport.width * 1.15
        let isNarrowPortrait = isPortrait && viewport.width < 640.0
        let initialSplitState: StageSplitColumnsState = (isNarrowPortrait && isResizable && !prefersWide)
            ? stageWindowSplitColumnsState(win, windowFrame: postActivateFrame)
            : .collapsed
        let hasInitialExpandedSplit = (initialSplitState == .expanded)

        // STEP 2: Compute target geometry. Non-resizable fixed-size windows (e.g. Calculator, fixed login panels)
        // move directly to top-right of `area.usable` in a single pass with zero futile resize trials.
        var desiredRect: CGRect
        if !isResizable, stageValidFrame(postActivateFrame) {
            let clampedW = min(area.usable.width, postActivateFrame.width)
            let clampedH = min(area.usable.height, postActivateFrame.height)
            desiredRect = CGRect(
                x: area.usable.maxX - clampedW,
                y: area.usable.minY,
                width: clampedW,
                height: clampedH
            )
        } else if hasInitialExpandedSplit,
                  stageValidFrame(postActivateFrame),
                  let splitTargetW = stageInitialExpandedSplitSeedWidth(
                      viewport: viewport,
                      postActivateWidth: postActivateFrame.width,
                      trialWidth: trialViewportRect.width
                  ) {
            let splitSeed = CGSize(width: splitTargetW, height: viewport.height)
            desiredRect = stageFitPortraitWideAwareFrame(
                viewport: viewport,
                in: area.usable,
                after: StageWindowGeometry(frame: CGRect(origin: area.usable.origin, size: splitSeed)),
                prefersWideCanvas: false
            )
        } else if let prev = previousTarget,
                  prev.windowID == identity.id,
                  prev.pid == identity.pid,
                  prev.viewport == viewport,
                  alreadyOnVirtual,
                  stageValidFrame(postActivateFrame),
                  (prefersWide || !isPortrait || postActivateFrame.width <= trialViewportRect.width + 16.0 || prev.clampedPortraitMinWidth != nil) {
            desiredRect = stageFitPortraitWideAwareFrame(
                viewport: viewport,
                in: area.usable,
                after: StageWindowGeometry(frame: postActivateFrame),
                prefersWideCanvas: prefersWide
            )
        } else {
            desiredRect = trialViewportRect
        }

        if !wasInitiallyOnscreen {
            stageTryMoveWindowToDisplaySpace(windowId: identity.id, displayId: area.displayID)
        }
        setWindowFrame(win, to: desiredRect, within: area.usable, moveFirst: !alreadyOnVirtual)

        // Fast settle check (<= 75ms, 10ms poll): query live `axCopyBounds(win)` first because
        // `CGWindowListCopyWindowInfo` lags `AXSize` writes by 1-2 compositor VSync frames (~16-32ms).
        var previousPolledFrame: CGRect? = nil
        let landedOnFirstPass = stageWait(until: monotonicMillis() + 75, pollMs: 10) {
            guard let f = axCopyBounds(win) ?? identity.frame() else { return false }
            guard stageIsWindowOnVirtualDisplay(f, area: area) else {
                previousPolledFrame = f
                return false
            }
            if !isResizable || stageSameFrame(f, desiredRect, tolerance: 2.0) {
                return true
            }
            if let last = previousPolledFrame, stageSameFrame(f, last, tolerance: 0.5) {
                return true
            }
            previousPolledFrame = f
            return false
        }

        var actualFrame = axCopyBounds(win) ?? identity.frame() ?? desiredRect

        // STEP 3: Escape retry if an asynchronous app activation / state-restoration hook snapped the window
        // back onto a physical display right after our first `setWindowFrame`.
        if !landedOnFirstPass || !stageIsWindowOnVirtualDisplay(actualFrame, area: area) {
            StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle(in: desiredRect)
            setWindowFrame(win, to: desiredRect, within: area.usable, moveFirst: true)
            var retryPrev: CGRect? = nil
            _ = stageWait(until: monotonicMillis() + 85, pollMs: 10) {
                guard let f = axCopyBounds(win) ?? identity.frame(),
                      stageIsWindowOnVirtualDisplay(f, area: area) else {
                    return false
                }
                if !isResizable || stageSameFrame(f, desiredRect, tolerance: 2.0) {
                    return true
                }
                if let last = retryPrev, stageSameFrame(f, last, tolerance: 0.5) {
                    return true
                }
                retryPrev = f
                return false
            }
            actualFrame = axCopyBounds(win) ?? identity.frame() ?? actualFrame
        }

        // STEP 3b: If a resizable window remained smaller than `desiredRect` or drifted vertically off `desiredRect.minY`
        // (e.g. a transient `ShowDesktopOverlay` / Space animation rejected the initial `AXSize` write while `f == last`
        // matched two 10ms polls), dismiss any active system window overlay and re-apply `desiredRect` once.
        if isResizable,
           (actualFrame.width < desiredRect.width - 4.0 ||
            actualFrame.height < desiredRect.height - 4.0 ||
            abs(actualFrame.minY - desiredRect.minY) > 2.0) {
            _ = stageDismissSystemWindowOverlaysIfNeeded(timeoutMs: 450)
            usleep(22_000)
            let onVirt = stageIsWindowOnVirtualDisplay(actualFrame, area: area)
            setWindowFrame(win, to: desiredRect, within: area.usable, moveFirst: !onVirt)
            var undersizePrev: CGRect? = nil
            _ = stageWait(until: monotonicMillis() + 90, pollMs: 12) {
                guard let f = axCopyBounds(win) ?? identity.frame(),
                      stageIsWindowOnVirtualDisplay(f, area: area) else {
                    return false
                }
                if stageSameFrame(f, desiredRect, tolerance: 2.0) {
                    return true
                }
                if let last = undersizePrev,
                   !stageSameFrame(f, actualFrame, tolerance: 1.0),
                   stageSameFrame(f, last, tolerance: 0.5) {
                    return true
                }
                undersizePrev = f
                return false
            }
            actualFrame = axCopyBounds(win) ?? identity.frame() ?? actualFrame
        }

        var panel = attachedPanelRect(for: identity, window: win, frame: actualFrame, displayBounds: area.bounds)
        var geom = StageWindowGeometry(frame: actualFrame, panel: panel)

        // STEP 4: If a resizable app enforced an outer or inner content-envelope minimum width/height larger than
        // the trial viewport (or has an overhanging sheet), do ONE fast refit (proportional full-screen aspect fit
        // up to 1.96x viewport width, or Fit-Height wide canvas beyond 1.96x / `prefersWideCanvas`).
        if isResizable {
            if stageValidFrame(postActivateFrame) && actualFrame.width < postActivateFrame.width - 16.0 {
                usleep(25_000)
            }
            let effectiveGeom = stageEffectiveWindowGeometry(
                window: win,
                frame: actualFrame,
                panel: panel,
                isResizable: isResizable,
                isModal: isModal
            )
            let refit = stageFitPortraitWideAwareFrame(
                viewport: viewport,
                in: area.usable,
                after: effectiveGeom,
                prefersWideCanvas: prefersWide
            )
            let onVirtualNow = stageIsWindowOnVirtualDisplay(actualFrame, area: area)
            if !stageSameFrame(actualFrame, refit, tolerance: 2.0) &&
                (!onVirtualNow ||
                    effectiveGeom.visible.width > actualFrame.width + 2.0 ||
                    actualFrame.width > desiredRect.width + 2.0 ||
                    actualFrame.height > desiredRect.height + 2.0 ||
                    panel != nil) {
                setWindowFrame(win, to: refit, within: area.usable, moveFirst: !onVirtualNow)
                var prevRefitPoll: CGRect? = nil
                _ = stageWait(until: monotonicMillis() + 55, pollMs: 10) {
                    guard let f = axCopyBounds(win) ?? identity.frame(),
                          stageIsWindowOnVirtualDisplay(f, area: area) else {
                        return false
                    }
                    if stageSameFrame(f, refit, tolerance: 2.0) { return true }
                    if let last = prevRefitPoll, stageSameFrame(f, last, tolerance: 0.5) { return true }
                    prevRefitPoll = f
                    return false
                }
                actualFrame = axCopyBounds(win) ?? identity.frame() ?? actualFrame
                if stageIsWindowOnVirtualDisplay(actualFrame, area: area),
                   actualFrame.height < refit.height - 16.0 {
                    usleep(22_000)
                    setWindowFrame(win, to: refit, within: area.usable, moveFirst: false)
                    _ = stageWait(until: monotonicMillis() + 45, pollMs: 10) {
                        guard let f = axCopyBounds(win) ?? identity.frame() else { return false }
                        return abs(f.height - refit.height) <= 4.0
                    }
                    actualFrame = axCopyBounds(win) ?? identity.frame() ?? actualFrame
                }
                panel = attachedPanelRect(for: identity, window: win, frame: actualFrame, displayBounds: area.bounds)
                geom = StageWindowGeometry(frame: actualFrame, panel: panel)
                if let childSheet = stageFindAttachedSheet(window: win, pid: identity.pid, windowFrame: actualFrame) {
                    _ = AXUIElementSetAttributeValue(childSheet, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                }
            }
        }

        // Final position-only safety net if an app rejected combined size+position but supports moving onto Stage.
        if !stageIsWindowOnVirtualDisplay(geom.frame, area: area) {
            let fallbackX = max(area.usable.minX, area.usable.maxX - max(1.0, geom.frame.width))
            var fallbackOrigin = CGPoint(x: fallbackX, y: area.usable.minY)
            if let pVal = AXValueCreate(.cgPoint, &fallbackOrigin) {
                _ = AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, pVal)
            }
            _ = stageWait(until: monotonicMillis() + 60, pollMs: 10) {
                guard let f = axCopyBounds(win) ?? identity.frame() else { return false }
                return stageIsWindowOnVirtualDisplay(f, area: area)
            }
            if let f = axCopyBounds(win) ?? identity.frame() {
                actualFrame = f
                panel = attachedPanelRect(for: identity, window: win, frame: actualFrame, displayBounds: area.bounds)
                geom = StageWindowGeometry(frame: actualFrame, panel: panel)
            }
        }

        let finallyOnVirtual = stageIsWindowOnVirtualDisplay(geom.frame, area: area)
        guard finallyOnVirtual else {
            return nil
        }
        var isFinallyOnscreen = stageWait(until: monotonicMillis() + 120, pollMs: 15) {
            (identity.info()?[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true
        }
        if !isFinallyOnscreen {
            // Recover from a concurrent Exposé / Show Desktop animation or cross-Space transition where
            // WindowServer lags `kCGWindowIsOnscreen` behind `AXPosition` on the virtual display.
            _ = stageDismissSystemWindowOverlaysIfNeeded(timeoutMs: 750)
            stageTryMoveWindowToDisplaySpace(windowId: identity.id, displayId: area.displayID)
            _ = runOnMainSync {
                runningApp?.activate(options: [.activateIgnoringOtherApps])
            }
            _ = AXUIElementSetAttributeValue(stageAXApplication(identity.pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
            _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
            setWindowFrame(win, to: geom.frame, moveFirst: true)
            let extraWaitMs: UInt64 = wasInitiallyOnscreen ? 480 : 650
            isFinallyOnscreen = stageWait(until: monotonicMillis() + extraWaitMs, pollMs: 20) {
                (identity.info()?[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true
            }
        }
        guard isFinallyOnscreen else {
            return nil
        }
        placementSucceeded = true

        let finalSplitState: StageSplitColumnsState = (isPortrait && isResizable && !prefersWide)
            ? stageWindowSplitColumnsState(win, windowFrame: geom.frame)
            : .collapsed
        let finalExpandedSplit = (finalSplitState == .expanded)
        let clampedPortraitMinW: CGFloat? = {
            guard isPortrait && isResizable && !prefersWide && finalSplitState == .collapsed && panel == nil else {
                return nil
            }
            return geom.visible.width > trialViewportRect.width + 16.0 ? geom.visible.width : nil
        }()

        // Eagerly restore any non-modal outgoing staged window back to its physical display frame
        // (without activating it), matching Windows Stage concurrent-PC behavior so non-staged apps
        // remain usable on the physical monitor and never sit trapped on the virtual display.
        var restoredWindowIds: [String] = []
        if let prev = previousTarget,
           prev.mode == "stage",
           let prevWid = prev.windowID,
           let prevPid = prev.pid,
           prevWid != identity.id,
           !StageRuntime.shared.containsModalParent(windowId: prevWid),
           let prevAx = StageWindowIdentity(id: prevWid, pid: prevPid).resolve() {
            if let saved = savedPhysicalFrames.removeValue(forKey: prevWid) {
                setWindowFrame(prevAx, to: clampFrameToPhysicalDisplay(saved.meta.frame), moveFirst: true)
                if saved.meta.wasFullScreen {
                    _ = AXUIElementSetAttributeValue(prevAx, "AXFullScreen" as CFString, kCFBooleanTrue)
                } else if saved.meta.wasMinimized {
                    _ = AXUIElementSetAttributeValue(prevAx, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
                }
                restoredWindowIds.append(String(prevWid))
            } else if let curPrevFrame = axCopyBounds(prevAx) ?? StageWindowIdentity(id: prevWid, pid: prevPid).frame(),
                      !isFrameOnPhysicalDisplay(curPrevFrame) {
                setWindowFrame(prevAx, to: clampFrameToPhysicalDisplay(curPrevFrame), moveFirst: true)
                restoredWindowIds.append(String(prevWid))
            }
            if prevPid == identity.pid,
               let postRestoreFrame = axCopyBounds(win) ?? identity.frame(),
               !stageSameFrame(postRestoreFrame, geom.frame, tolerance: 2.0) {
                // AppKit `addChildWindow:` translates attached child windows whenever their parent NSWindow moves.
                // Re-anchor the newly staged child window onto StageDisplay immediately after restoring its parent.
                setWindowFrame(
                    win,
                    to: geom.frame,
                    within: area.usable,
                    moveFirst: !stageIsWindowOnVirtualDisplay(postRestoreFrame, area: area)
                )
                if let fixedFrame = axCopyBounds(win) ?? identity.frame() {
                    actualFrame = fixedFrame
                    panel = attachedPanelRect(for: identity, window: win, frame: actualFrame, displayBounds: area.bounds)
                    geom = StageWindowGeometry(frame: actualFrame, panel: panel)
                }
            }
        }

        let localCrop = area.localCrop(geom.visible)
            ?? area.clampedLocalCrop(geom.visible)
            ?? CGRect(origin: area.usable.origin.applying(CGAffineTransform(translationX: -area.bounds.minX, y: -area.bounds.minY)),
                      size: desiredRect.size)
        return (
            geom,
            localCrop,
            prep.meta,
            isModal,
            isResizable,
            finalExpandedSplit,
            clampedPortraitMinW,
            restoredWindowIds
        )
    }

    private func discoverFrontmostStandardWindow() -> StageWindowIdentity? {
        let regularApps: [pid_t: String] = runOnMainSync {
            var map: [pid_t: String] = [:]
            for app in NSWorkspace.shared.runningApplications
                where app.activationPolicy == .regular && !app.isTerminated && !StageLauncher.isOrbisDesktopHelperProcess(app) {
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
            let isLocalSimulator = bundleId == "com.apple.iphonesimulator" ||
                bundleId == "com.apple.dt.Devices"
            if isLocalSimulator {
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
        bumpGeneration: Bool = true,
        strictTargetWindow: Bool = false
    ) -> Result<[String: Any], HelperError> {
        let runtime = StageRuntime.shared
        if bumpGeneration {
            _ = runtime.nextOpenAppGeneration()
        }

        let requestedMode = ((params["stageMode"] as? String) ?? "desktop").lowercased()
        if requestedMode != "stage" {
            let wantDesktopCover = (params["privacyCover"] as? Bool) ?? false
            runtime.lock.lock()
            let wasStageActive = (runtime.mode == "stage" || runtime.display != nil || runtime.activeTarget != nil)
            runtime.lock.unlock()
            if wasStageActive || !savedPhysicalFrames.isEmpty {
                exitStage(
                    stream: stream,
                    observer: observer,
                    teardownPrivacyCover: !wantDesktopCover
                )
            } else if !wantDesktopCover {
                StagePrivacyCover.shared.teardown()
            }
            let coverActive = wantDesktopCover
                ? StagePrivacyCover.shared.setEnabled(true, virtualDisplayId: nil, writer: writer)
                : false
            return .success([
                "ok": true,
                "stageMode": "desktop",
                "backend": "desktop",
                "activeWindowId": NSNull(),
                "displayId": NSNull(),
                "privacyCoverActive": coverActive,
            ])
        }

        runtime.lock.lock()
        var viewport = runtime.viewport
        var scale = runtime.scale
        var targetFps = runtime.targetFps
        runtime.lock.unlock()
        if let vp = params["viewportPoints"] as? [String: Any] {
            let w = (vp["width"] as? NSNumber)?.doubleValue ?? Double(viewport.width)
            let h = (vp["height"] as? NSNumber)?.doubleValue ?? Double(viewport.height)
            let s = (vp["scale"] as? NSNumber)?.doubleValue ?? scale
            if w > 0, h > 0 {
                viewport = CGSize(width: max(120, min(8192, w)), height: max(120, min(8192, h)))
            }
            scale = max(1.0, min(4.0, s))
        }
        if let reqFps = (params["targetFps"] as? NSNumber)?.intValue, reqFps > 0 {
            targetFps = max(24, min(120, reqFps))
        }
        runtime.lock.lock()
        runtime.viewport = viewport
        runtime.scale = scale
        runtime.targetFps = targetFps
        let existingDisplay = runtime.display
        let previousTarget = runtime.activeTarget
        runtime.lock.unlock()

        let allowVirtual = (params["allowVirtualDisplay"] as? Bool) ?? true
        let preferredHz: Double = targetFps >= 90 ? 120.0 : 60.0
        let activeDisplay: StageDisplay?
        if let existing = existingDisplay, existing.isReady {
            activeDisplay = existing
        } else if allowVirtual {
            activeDisplay = StageDisplay.create(scale: scale, preferredRefreshRate: preferredHz)
        } else {
            activeDisplay = nil
        }

        guard let vdisplay = activeDisplay,
              let area = StageDisplayArea(vdisplay) else {
            let fallbackCover = (params["privacyCover"] as? Bool) ?? false
            exitStage(
                stream: stream,
                observer: observer,
                teardownPrivacyCover: !fallbackCover
            )
            let coverActive = fallbackCover
                ? StagePrivacyCover.shared.setEnabled(true, virtualDisplayId: nil, writer: writer)
                : false
            return .success([
                "ok": true,
                "stageMode": "desktop",
                "backend": "desktop",
                "activeWindowId": NSNull(),
                "displayId": NSNull(),
                "privacyCoverActive": coverActive,
            ])
        }

        runtime.recordPhysicalCursorIfOnPhysicalDisplay()
        runtime.lock.lock()
        runtime.display = vdisplay
        runtime.mode = "stage"
        runtime.backend = "cg_virtual_display"
        runtime.lock.unlock()
        runtime.reconcilePhysicalCursorMonitorAsync()

        let hadActiveStageBefore = (previousTarget?.mode == "stage" && existingDisplay?.isReady == true)
        var stageCommitted = false
        defer {
            if !stageCommitted && !hadActiveStageBefore {
                exitStage(stream: stream, observer: observer)
            }
        }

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

        // Coexist cleanly with an in-flight `open_app` when a passive viewport/FPS/privacy update arrives:
        // update runtime viewport/privacy without re-placing the outgoing window or aborting the launch.
        if params["targetWindowId"] == nil && runtime.hasInFlightOpenApp() {
            let coverActive = StagePrivacyCover.shared.setEnabled(
                wantPrivacyCover,
                virtualDisplayId: vdisplay.id,
                writer: writer
            )
            let shown = previousTarget?.localShownArea ?? {
                let d = stageFitFrame(viewport: viewport, in: area.usable)
                return area.localCrop(d) ?? CGRect(origin: vdisplay.usableArea.origin, size: d.size)
            }()
            var pendingRes: [String: Any] = [
                "ok": true,
                "stageMode": "stage",
                "backend": "cg_virtual_display",
                "activeWindowId": previousTarget?.windowID.map(String.init) as Any? ?? NSNull(),
                "displayId": String(vdisplay.id),
                "privacyCoverActive": coverActive,
                "dpiScalePercent": vdisplay.hiDPI ? 200 : 100,
                "refreshRate": vdisplay.actualRefreshHz,
                "shownArea": [
                    "x": Int(shown.minX.rounded()),
                    "y": Int(shown.minY.rounded()),
                    "width": max(1, Int(shown.width.rounded())),
                    "height": max(1, Int(shown.height.rounded())),
                ],
            ]
            if let pid = previousTarget?.pid { pendingRes["activePid"] = Int(pid) }
            if let name = previousTarget?.appName, !name.isEmpty { pendingRes["activeAppName"] = name }
            if let bid = previousTarget?.bundleId, !bid.isEmpty { pendingRes["activeBundleId"] = bid }
            if let doc = previousTarget?.documentPath, !doc.isEmpty { pendingRes["activeDocumentPath"] = doc }
            stageCommitted = true
            return .success(pendingRes)
        }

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
                "dpiScalePercent": vdisplay.hiDPI ? 200 : 100,
                "refreshRate": vdisplay.actualRefreshHz,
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
            if let doc = prev.documentPath, !doc.isEmpty { fastRes["activeDocumentPath"] = doc }
            stageCommitted = true
            return .success(fastRes)
        }

        var activeWindowId: String? = nil
        var activePid: pid_t? = nil
        var activeAppName: String? = nil
        var activeBundleId: String? = nil
        var originalMeta: OriginalWindowMeta? = nil
        var localShownArea: CGRect
        var measuredFrame: CGRect = .zero
        var visibleFrame: CGRect = .zero
        var hadAttachedPanel = false
        var isModalDialog = false
        var isResizable = true
        var hadExpandedSplitColumns = false
        var clampedPortraitMinWidth: CGFloat? = nil
        var restoredWindowIds: [String] = []

        if !explicitTargetCleared {
            _ = stageDismissSystemWindowOverlaysIfNeeded()
        }

        // Quiesce StageObserver before mutating window geometry so pending old-viewport drift checks
        // never race against an in-flight posture/orientation resize.
        observer.stop(preservingAxSessionForPid: previousTarget?.pid)
        var didObserveNewTarget = false
        defer {
            if !didObserveNewTarget, let prev = previousTarget, prev.mode == "stage" {
                observer.observe(target: prev)
            }
        }

        let defaultRect = stageFitFrame(viewport: viewport, in: area.usable)
        localShownArea = area.localCrop(defaultRect)
            ?? CGRect(origin: vdisplay.usableArea.origin, size: defaultRect.size)

        func applyPlacedCandidate(_ candidate: StageWindowIdentity) -> Bool {
            guard candidate.resolve() != nil || candidate.info() != nil else {
                return false
            }
            let preRestored = (!strictTargetWindow && candidate.id != previousTarget?.windowID)
                ? restoreAbandonedModalParents(excluding: candidate.id, excludingPid: candidate.pid)
                : []
            guard let placed = placeWindowOptimistically(
                identity: candidate,
                viewport: viewport,
                area: area,
                previousTarget: previousTarget
            ) else {
                for wid in preRestored where !restoredWindowIds.contains(wid) {
                    restoredWindowIds.append(wid)
                }
                return false
            }
            for wid in preRestored where !restoredWindowIds.contains(wid) {
                restoredWindowIds.append(wid)
            }
            activeWindowId = String(candidate.id)
            activePid = candidate.pid
            localShownArea = placed.localShownArea
            measuredFrame = placed.geometry.frame
            visibleFrame = placed.geometry.visible
            hadAttachedPanel = (placed.geometry.panel != nil)
            isModalDialog = placed.isModalDialog
            isResizable = placed.isResizable
            hadExpandedSplitColumns = placed.hadExpandedSplitColumns
            clampedPortraitMinWidth = placed.clampedPortraitMinWidth
            originalMeta = placed.meta
            for wid in placed.restoredWindowIds where !restoredWindowIds.contains(wid) {
                restoredWindowIds.append(wid)
            }

            let appMeta: (name: String?, bundleId: String?) = runOnMainSync {
                let app = NSRunningApplication(processIdentifier: candidate.pid)
                return (app?.localizedName, app?.bundleIdentifier)
            }
            if Self.isSystemPromptAgent(bundleId: appMeta.bundleId) {
                activeAppName = (params["expectedAppName"] as? String) ?? appMeta.name
                activeBundleId = (params["expectedBundleId"] as? String) ?? appMeta.bundleId
                isModalDialog = true
            } else {
                activeAppName = appMeta.name
                activeBundleId = appMeta.bundleId
            }
            return true
        }

        var placedTarget = false
        if let rawId = rawTargetWinId, let winNum = CGWindowID(rawId), winNum != kCGNullWindowID {
            let resolvedPid = resolvePid(windowId: winNum, explicitPid: explicitPid)
            if let pid = resolvedPid {
                let identity = StageWindowIdentity(id: winNum, pid: pid)
                let windowExists = (identity.info() != nil) || (identity.resolve() != nil)
                if windowExists && applyPlacedCandidate(identity) {
                    placedTarget = true
                } else if strictTargetWindow {
                    return .failure(HelperError(code: windowExists ? "stage_place_window_failed" : "window_not_found"))
                } else if !windowExists {
                    savedPhysicalFrames.removeValue(forKey: winNum)
                    restoredWindowIds.append(String(winNum))
                }
            } else if strictTargetWindow {
                return .failure(HelperError(code: "window_not_found"))
            } else {
                savedPhysicalFrames.removeValue(forKey: winNum)
                restoredWindowIds.append(String(winNum))
            }
        }

        if !placedTarget && !explicitTargetCleared {
            let preferredFallbackPid: pid_t? = {
                if let explicitPid, explicitPid > 0 { return explicitPid }
                if let rawId = rawTargetWinId,
                   let prevWid = previousTarget?.windowID,
                   rawId == String(prevWid) {
                    return previousTarget?.pid
                }
                return nil
            }()
            if let pid = preferredFallbackPid,
               let sameAppWin = findExistingStandardWindow(bundleId: nil, appName: nil, pid: pid) {
                placedTarget = applyPlacedCandidate(StageWindowIdentity(id: sameAppWin.windowId, pid: sameAppWin.pid))
            }
            if !placedTarget, let autoCandidate = discoverFrontmostStandardWindow() {
                _ = applyPlacedCandidate(autoCandidate)
            }
        }

        let resolvedWinId = activeWindowId.flatMap { CGWindowID($0) }
        let activeDocumentPath: String? = {
            guard let wid = resolvedWinId, let pid = activePid else { return nil }
            return stageResolveWindowDocumentPath(windowId: wid, pid: pid, bundleId: activeBundleId)
        }()

        let target = StageCaptureTarget(
            mode: "stage",
            displayID: vdisplay.id,
            displayBounds: area.bounds,
            windowID: resolvedWinId,
            pid: activePid,
            appName: activeAppName,
            bundleId: activeBundleId,
            documentPath: activeDocumentPath,
            localShownArea: localShownArea,
            viewport: viewport,
            reflowCount: 0,
            lastMeasuredFrame: measuredFrame,
            lastVisibleFrame: stageValidFrame(visibleFrame) ? visibleFrame : measuredFrame,
            hadAttachedPanel: hadAttachedPanel,
            isModalDialog: isModalDialog,
            isResizable: isResizable,
            hadExpandedSplitColumns: hadExpandedSplitColumns,
            clampedPortraitMinWidth: clampedPortraitMinWidth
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
        didObserveNewTarget = true
        stageCommitted = true
        observer.observe(target: target)

        var res: [String: Any] = [
            "ok": true,
            "stageMode": "stage",
            "backend": "cg_virtual_display",
            "activeWindowId": activeWindowId as Any? ?? NSNull(),
            "displayId": String(vdisplay.id),
            "privacyCoverActive": privacyCoverActive,
            "dpiScalePercent": vdisplay.hiDPI ? 200 : 100,
            "refreshRate": vdisplay.actualRefreshHz,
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
        if let activeDocumentPath, !activeDocumentPath.isEmpty { res["activeDocumentPath"] = activeDocumentPath }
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
        if !restoredWindowIds.isEmpty {
            res["restoredWindowIds"] = restoredWindowIds
        }
        return .success(res)
    }

    func exitStage(
        stream: StreamController,
        observer: StageObserver,
        teardownPrivacyCover: Bool = true
    ) {
        observer.stop()
        if teardownPrivacyCover {
            StagePrivacyCover.shared.teardown()
        }
        StageCursor.shared.reset()
        StageInput.shared.setStageAsciiKeyboard(false)
        let runtime = StageRuntime.shared
        runtime.lock.lock()
        runtime.activeTarget = nil
        runtime.mode = "desktop"
        runtime.backend = "desktop"
        runtime.lastRemoteInteractionAtMs = 0
        runtime.lastRemotePointerAtMs = 0
        runtime.modalParentStack.removeAll()
        runtime.onRemoteInteraction = nil
        runtime.onRemotePointerHover = nil
        let oldDisplay = runtime.display
        runtime.display = nil
        runtime.lock.unlock()
        runtime.reconcilePhysicalCursorMonitorAsync()

        // Restore any windows still parked on the virtual display before tearing it down so WindowServer
        // never stamps virtual-display corner coordinates (`(4432, 2512)`) onto user windows.
        let toRestore = savedPhysicalFrames
        savedPhysicalFrames.removeAll()
        if let oldDisplay, let oldArea = StageDisplayArea(oldDisplay) {
            for (wid, entry) in toRestore {
                let identity = StageWindowIdentity(id: wid, pid: entry.pid)
                guard let axWin = identity.resolve(),
                      let curFrame = identity.frame() ?? axCopyBounds(axWin) else {
                    continue
                }
                if oldArea.bounds.intersects(curFrame) || !isFrameOnPhysicalDisplay(curFrame) {
                    let targetRect = clampFrameToPhysicalDisplay(entry.meta.frame)
                    setWindowFrame(axWin, to: targetRect, moveFirst: true)
                    if entry.meta.wasFullScreen {
                        _ = AXUIElementSetAttributeValue(axWin, "AXFullScreen" as CFString, kCFBooleanTrue)
                    } else if entry.meta.wasMinimized {
                        _ = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
                    }
                }
            }
        }
        runtime.restoreCursorToPhysicalDisplayIfNeeded()
        _ = stream.applyStageCapture(nil)
        _ = oldDisplay // Released after stream stops referencing virtual display.
        orbisInvalidateShareableContentCache()
    }

    private func restoreModalParentEntries(
        _ entries: [StageModalParentEntry],
        excluding targetWid: CGWindowID?,
        activeWid: CGWindowID?
    ) -> [String] {
        var restored: [String] = []
        for entry in entries {
            if entry.windowId == targetWid || entry.windowId == activeWid {
                continue
            }
            let identity = StageWindowIdentity(id: entry.windowId, pid: entry.pid)
            if let saved = savedPhysicalFrames.removeValue(forKey: entry.windowId) {
                if let axWin = identity.resolve() {
                    setWindowFrame(axWin, to: clampFrameToPhysicalDisplay(saved.meta.frame), moveFirst: true)
                    if saved.meta.wasFullScreen {
                        _ = AXUIElementSetAttributeValue(axWin, "AXFullScreen" as CFString, kCFBooleanTrue)
                    } else if saved.meta.wasMinimized {
                        _ = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
                    }
                }
                restored.append(String(entry.windowId))
            } else if let axWin = identity.resolve(),
                      let curFrame = axCopyBounds(axWin) ?? identity.frame(),
                      !isFrameOnPhysicalDisplay(curFrame) {
                setWindowFrame(axWin, to: clampFrameToPhysicalDisplay(curFrame), moveFirst: true)
                restored.append(String(entry.windowId))
            }
        }
        return restored
    }

    private func restoreAbandonedModalParents(
        excluding targetWid: CGWindowID?,
        excludingPid: pid_t?
    ) -> [String] {
        let runtime = StageRuntime.shared
        let activeWid = runtime.currentTarget()?.windowID
        if let targetWid, runtime.containsModalParent(windowId: targetWid) {
            let skipped = runtime.consumeModalParentsUpTo(windowId: targetWid)
            return restoreModalParentEntries(skipped, excluding: targetWid, activeWid: activeWid)
        }
        let drained = runtime.drainModalParents()
        var toRestore: [StageModalParentEntry] = []
        for entry in drained {
            if entry.windowId == targetWid || entry.windowId == activeWid {
                continue
            }
            if let excludingPid, excludingPid > 0, entry.pid == excludingPid {
                // Keep same-app ancestor parked on stack so AppKit childWindows are not dragged back
                // to the physical display and closing the focused child/secondary window returns to it.
                if let evicted = runtime.pushModalParent(entry) {
                    toRestore.append(evicted)
                }
                continue
            }
            toRestore.append(entry)
        }
        return restoreModalParentEntries(toRestore, excluding: targetWid, activeWid: activeWid)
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
        let runtime = StageRuntime.shared
        guard windowId != kCGNullWindowID,
              let cur = runtime.currentTarget(),
              cur.mode == "stage",
              runtime.currentDisplay()?.isReady == true else {
            return
        }
        if cur.windowID == windowId && cur.pid == pid {
            return
        }
        let incomingIdentity = StageWindowIdentity(id: windowId, pid: pid)
        let incomingAx = incomingIdentity.resolve()
        guard incomingAx != nil || incomingIdentity.info() != nil else {
            return
        }
        var preRestored: [String] = []
        if runtime.containsModalParent(windowId: windowId) {
            let skipped = runtime.consumeModalParentsUpTo(windowId: windowId)
            preRestored = restoreModalParentEntries(skipped, excluding: windowId, activeWid: cur.windowID)
        } else if let curWid = cur.windowID,
                  let curPid = cur.pid,
                  curWid != kCGNullWindowID,
                  curPid > 0 {
            let incomingIsModal = Self.isSystemPromptAgent(bundleId: bundleId) ||
                (incomingAx.map { stageIsDialogPanel($0) || !stageIsStandardWindow($0) } ?? false)
            // Keep same-process parent windows (such as Blender's main window when spawning `Blender File View`
            // or `Blender Preferences` via AppKit `addChildWindow:`) on `modalParentStack` so outgoing-window
            // restoration never drags the newly spawned child window off StageDisplay onto the physical monitor,
            // and closing the secondary window pops the parent window straight back onto Stage.
            if curPid == pid || incomingIsModal {
                if let evicted = runtime.pushModalParent(
                    StageModalParentEntry(
                        windowId: curWid,
                        pid: curPid,
                        appName: cur.appName ?? "",
                        bundleId: cur.bundleId ?? ""
                    )
                ) {
                    preRestored = restoreModalParentEntries([evicted], excluding: windowId, activeWid: curWid)
                }
            } else {
                preRestored = restoreAbandonedModalParents(excluding: windowId, excludingPid: pid)
            }
        }
        var cfgParams: [String: Any] = [
            "stageMode": "stage",
            "targetWindowId": String(windowId),
            "pid": Int(pid),
        ]
        if Self.isSystemPromptAgent(bundleId: bundleId) {
            if let curName = cur.appName, !curName.isEmpty { cfgParams["expectedAppName"] = curName }
            if let curBid = cur.bundleId, !curBid.isEmpty { cfgParams["expectedBundleId"] = curBid }
        }
        guard case .success(let res) = handleConfigure(
            params: cfgParams,
            stream: stream,
            observer: observer,
            writer: writer,
            bumpGeneration: false,
            strictTargetWindow: true
        ) else {
            if !preRestored.isEmpty {
                writer.sendJsonObject([
                    "event": "stage.event",
                    "eventKind": "layout_updated",
                    "restoredWindowIds": preRestored,
                ])
            }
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
        if let doc = res["activeDocumentPath"] as? String, !doc.isEmpty {
            event["activeDocumentPath"] = String(doc.prefix(4096))
        } else {
            event["activeDocumentPath"] = NSNull()
        }
        if let shown = res["shownArea"] as? [String: Any] {
            event["shownArea"] = shown
        }
        if let orig = res["originalFrame"] as? [String: Any] {
            event["originalFrame"] = orig
            if let wasMin = res["wasMinimized"] as? Bool { event["wasMinimized"] = wasMin }
            if let wasFs = res["wasFullScreen"] as? Bool { event["wasFullScreen"] = wasFs }
        }
        var combinedRestored = (res["restoredWindowIds"] as? [String]) ?? []
        for wid in preRestored where !combinedRestored.contains(wid) {
            combinedRestored.append(wid)
        }
        if !combinedRestored.isEmpty {
            event["restoredWindowIds"] = combinedRestored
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
        case "quit_app":
            return handleActionQuitApp(params: params, stream: stream, observer: observer)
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
        let targetIdentity = StageWindowIdentity(id: wid, pid: pid)
        guard targetIdentity.resolve() != nil || targetIdentity.info() != nil else {
            return .failure(HelperError(code: "window_not_found"))
        }

        let runtime = StageRuntime.shared
        if runtime.currentDisplay()?.isReady == true {
            let preRestored = restoreAbandonedModalParents(excluding: wid, excludingPid: pid)
            var cfgParams: [String: Any] = [
                "stageMode": "stage",
                "targetWindowId": String(wid),
                "pid": Int(pid),
            ]
            if let vp = params["viewportPoints"] {
                cfgParams["viewportPoints"] = vp
            }
            switch handleConfigure(
                params: cfgParams,
                stream: stream,
                observer: observer,
                writer: writer,
                strictTargetWindow: true
            ) {
            case .success(var res):
                res["action"] = "focus"
                res["windowId"] = String(wid)
                res["pid"] = Int(pid)
                if !preRestored.isEmpty {
                    var combined = (res["restoredWindowIds"] as? [String]) ?? []
                    for r in preRestored where !combined.contains(r) {
                        combined.append(r)
                    }
                    res["restoredWindowIds"] = combined
                }
                return .success(res)
            case .failure(let err):
                if !preRestored.isEmpty {
                    writer?.sendJsonObject([
                        "event": "stage.event",
                        "eventKind": "layout_updated",
                        "restoredWindowIds": preRestored,
                    ])
                }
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
                .filter { StageLauncher.isLaunchableRunningUserApp($0) }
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
                if (lowerBundle.isEmpty || lowerBundle.hasPrefix("/") || app.bundleId.isEmpty),
                   !lowerName.isEmpty,
                   app.name.lowercased() == lowerName {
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
        let overlayActiveNow = stageIsSystemWindowOverlayActive()
        let activeSpaces = stageActiveManagedSpaceIds()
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
            let winNum = CGWindowID((row[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0)
            guard winNum != kCGNullWindowID else { continue }
            let isOnscreen = (row[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false

            let identity = StageWindowIdentity(id: winNum, pid: ownerPid)
            let resolvedAx = identity.resolve()
            let effectiveRect = resolvedAx.flatMap(axCopyBounds) ?? stageCGFrame(row)
            guard let rect = effectiveRect, rect.width >= 120, rect.height >= 120 else { continue }

            if let axWin = resolvedAx {
                let isRecoverableOffscreen: Bool = {
                    guard !isOnscreen else { return false }
                    if overlayActiveNow { return true }
                    if axCopyBool(axWin, kAXMinimizedAttribute as String) == true { return true }
                    if axCopyBool(axWin, "AXFullScreen") == true { return true }
                    if axCopyString(axWin, kAXSubroleAttribute as String) == "AXFullScreenWindow" { return true }
                    if axCopyBool(stageAXApplication(ownerPid), kAXHiddenAttribute as String) == true { return true }
                    if stageIsWindowOnInactiveManagedSpace(winNum, activeSpaces: activeSpaces) { return true }
                    return false
                }()
                if stageIsStandardWindow(axWin) {
                    if isOnscreen {
                        return (winNum, ownerPid, appMeta.name, appMeta.bundleId)
                    }
                    if isRecoverableOffscreen && minimizedOrHiddenStandard == nil {
                        minimizedOrHiddenStandard = (winNum, ownerPid, appMeta.name, appMeta.bundleId)
                    }
                } else if allowPrimaryDialogFallback && stageIsStageablePrimaryWindow(axWin) {
                    if isOnscreen {
                        if axCopyBool(axWin, kAXModalAttribute as String) == true {
                            return (winNum, ownerPid, appMeta.name, appMeta.bundleId)
                        }
                        if primaryDialogOnscreen == nil {
                            primaryDialogOnscreen = (winNum, ownerPid, appMeta.name, appMeta.bundleId)
                        }
                    } else if isRecoverableOffscreen && primaryDialogOffscreen == nil {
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

    struct RunningAppResolutionCandidate {
        let pid: pid_t
        let bundleId: String
        let localizedName: String
        let bundlePath: String?
        let isLaunchableUserApp: Bool
        let isSystemDaemonOrHelper: Bool
    }

    static func selectResolvedAppPath(
        bundleId: String?,
        appName: String?,
        pid: pid_t?,
        runningApps: [RunningAppResolutionCandidate],
        pathExists: (String) -> Bool,
        lookupBundleIdPath: (String) -> String?,
        scanBundleIdPath: (String) -> String?,
        directAppNamePath: (String, _ allowBundleId: (String) -> Bool) -> String?
    ) -> String? {
        let trimmedBid = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedName = appName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        func validLaunchablePath(_ raw: String?) -> String? {
            guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
                return nil
            }
            let normalized = raw.count > 1 && raw.hasSuffix("/") ? String(raw.dropLast()) : raw
            guard StageLauncher.isLaunchableAppBundlePath(normalized), pathExists(normalized) else {
                return nil
            }
            return normalized
        }

        func bundleIdCompatible(_ candidateBid: String) -> Bool {
            if trimmedBid.isEmpty || trimmedBid.hasPrefix("/") || candidateBid.isEmpty {
                return true
            }
            return candidateBid.caseInsensitiveCompare(trimmedBid) == .orderedSame
        }

        // 1. Explicit PID (must be a launchable user app bundle and not contradict an explicit bundleId).
        if let pid, pid > 1,
           let byPid = runningApps.first(where: { $0.pid == pid }),
           byPid.isLaunchableUserApp,
           !byPid.isSystemDaemonOrHelper,
           bundleIdCompatible(byPid.bundleId),
           let valid = validLaunchablePath(byPid.bundlePath) {
            return valid
        }

        // 2. Explicit bundleId across all sources (path -> running user app -> LaunchServices -> app roots)
        //    before ever falling back to display name, so background .appex / helper processes sharing
        //    CFBundleDisplayName (e.g. Gemini's FinderSyncExtension.appex) never hijack cold launches.
        if !trimmedBid.isEmpty {
            if trimmedBid.hasPrefix("/"), let valid = validLaunchablePath(trimmedBid) {
                return valid
            }
            if let runningMatch = runningApps.first(where: {
                $0.isLaunchableUserApp &&
                    !$0.isSystemDaemonOrHelper &&
                    $0.bundleId.caseInsensitiveCompare(trimmedBid) == .orderedSame &&
                    validLaunchablePath($0.bundlePath) != nil
            }), let valid = validLaunchablePath(runningMatch.bundlePath) {
                return valid
            }
            if let lsPath = lookupBundleIdPath(trimmedBid),
               let valid = validLaunchablePath(lsPath) {
                return valid
            }
            if let scanned = scanBundleIdPath(trimmedBid),
               let valid = validLaunchablePath(scanned) {
                return valid
            }
        }

        // 3. Display-name fallback across launchable user apps and installed app directories,
        //    never matching a bundle whose bundleIdentifier contradicts an explicit bundleId.
        if !trimmedName.isEmpty {
            if let runningByName = runningApps.first(where: {
                $0.isLaunchableUserApp &&
                    !$0.isSystemDaemonOrHelper &&
                    $0.localizedName.caseInsensitiveCompare(trimmedName) == .orderedSame &&
                    bundleIdCompatible($0.bundleId) &&
                    validLaunchablePath($0.bundlePath) != nil
            }), let valid = validLaunchablePath(runningByName.bundlePath) {
                return valid
            }
            if let direct = directAppNamePath(trimmedName, bundleIdCompatible),
               let valid = validLaunchablePath(direct) {
                return valid
            }
        }
        return nil
    }

    static func runningAppMatchesResolvedTarget(
        resolvedBundleId: String,
        targetBundlePath: String,
        runningBundleId: String?,
        runningBundlePath: String?
    ) -> Bool {
        if resolvedBundleId.isEmpty || resolvedBundleId.hasPrefix("/") {
            guard let runPath = runningBundlePath, !runPath.isEmpty else {
                return false
            }
            let stdRun = URL(fileURLWithPath: runPath).standardizedFileURL.path
            let stdTarget = URL(fileURLWithPath: targetBundlePath).standardizedFileURL.path
            return stdRun.caseInsensitiveCompare(stdTarget) == .orderedSame
        }
        return runningBundleId?.caseInsensitiveCompare(resolvedBundleId) == .orderedSame
    }

    private func resolveAppUrl(bundleId: String?, appName: String?, pid: pid_t? = nil) -> URL? {
        let runningSnapshot: [RunningAppResolutionCandidate] = runOnMainSync {
            var apps = NSWorkspace.shared.runningApplications
            if let pid, pid > 1,
               !apps.contains(where: { $0.processIdentifier == pid }),
               let explicit = NSRunningApplication(processIdentifier: pid) {
                apps.append(explicit)
            }
            return apps.compactMap { app in
                guard !app.isTerminated else { return nil }
                let bid = app.bundleIdentifier ?? ""
                let bPath = app.bundleURL?.path
                return RunningAppResolutionCandidate(
                    pid: app.processIdentifier,
                    bundleId: bid,
                    localizedName: app.localizedName ?? "",
                    bundlePath: bPath,
                    isLaunchableUserApp: StageLauncher.isLaunchableRunningUserApp(app),
                    isSystemDaemonOrHelper: StageLauncher.isSystemDaemonOrHelperBundle(bundleId: bid, path: bPath)
                )
            }
        }
        let fm = FileManager.default
        let roots = StageLauncher.applicationSearchDirectories()
        let resolvedPath = Self.selectResolvedAppPath(
            bundleId: bundleId,
            appName: appName,
            pid: pid,
            runningApps: runningSnapshot,
            pathExists: { fm.fileExists(atPath: $0) },
            lookupBundleIdPath: { bid in
                runOnMainSync { NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid)?.path }
            },
            scanBundleIdPath: { bid in
                let lowerBid = bid.lowercased()
                for root in roots {
                    guard let urls = try? fm.contentsOfDirectory(
                        at: URL(fileURLWithPath: root),
                        includingPropertiesForKeys: nil
                    ) else { continue }
                    for url in urls where url.pathExtension.lowercased() == "app" {
                        if let b = Bundle(url: url)?.bundleIdentifier, b.lowercased() == lowerBid {
                            return url.path
                        }
                    }
                }
                return nil
            },
            directAppNamePath: { name, allowBundleId in
                for root in roots {
                    let direct = "\(root)/\(name).app"
                    guard fm.fileExists(atPath: direct) else { continue }
                    let diskBid = Bundle(path: direct)?.bundleIdentifier ?? ""
                    if allowBundleId(diskBid) {
                        return direct
                    }
                }
                return nil
            }
        )
        return resolvedPath.map { URL(fileURLWithPath: $0) }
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
        "com.apple.appkit.xpc.openAndSavePanelService",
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
            let targetIdentity = StageWindowIdentity(id: windowId, pid: pid)
            guard targetIdentity.resolve() != nil || targetIdentity.info() != nil else {
                return .failure(HelperError(code: "window_not_found"))
            }
            let shouldPlaceOnStage = StageRuntime.shared.currentDisplay()?.isReady == true &&
                (params["placeOnStage"] as? Bool ?? true)
            let preRestored = shouldPlaceOnStage
                ? self.restoreAbandonedModalParents(excluding: windowId, excludingPid: pid)
                : []
            var res: [String: Any] = [
                "ok": true,
                "action": "open_app",
                "windowId": String(windowId),
                "pid": Int(pid),
                "appName": appName,
                "bundleId": bundleId,
                "launched": launched,
            ]
            if shouldPlaceOnStage {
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
                    bumpGeneration: false,
                    strictTargetWindow: true
                ) {
                case .success(let cfgRes):
                    for (k, v) in cfgRes where res[k] == nil {
                        res[k] = v
                    }
                case .failure(let err):
                    if !preRestored.isEmpty {
                        writer?.sendJsonObject([
                            "event": "stage.event",
                            "eventKind": "layout_updated",
                            "restoredWindowIds": preRestored,
                        ])
                    }
                    return .failure(err)
                }
            }
            if !preRestored.isEmpty {
                var combined = (res["restoredWindowIds"] as? [String]) ?? []
                for r in preRestored where !combined.contains(r) {
                    combined.append(r)
                }
                res["restoredWindowIds"] = combined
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

        _ = stageDismissSystemWindowOverlaysIfNeeded()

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

        guard let appUrl = resolveAppUrl(bundleId: bundleId, appName: appName, pid: explicitPid) else {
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

        let targetBundlePath = appUrl.standardizedFileURL.path
        let existingGuiPid: pid_t? = runOnMainSync {
            if let explicitPid, explicitPid > 0,
               let app = NSRunningApplication(processIdentifier: explicitPid),
               StageLauncher.isLaunchableRunningUserApp(app),
               Self.runningAppMatchesResolvedTarget(
                   resolvedBundleId: resolvedBundleId,
                   targetBundlePath: targetBundlePath,
                   runningBundleId: app.bundleIdentifier,
                   runningBundlePath: app.bundleURL?.path
               ) {
                return app.processIdentifier
            }
            return NSWorkspace.shared.runningApplications
                .first(where: {
                    StageLauncher.isLaunchableRunningUserApp($0) &&
                        Self.runningAppMatchesResolvedTarget(
                            resolvedBundleId: resolvedBundleId,
                            targetBundlePath: targetBundlePath,
                            runningBundleId: $0.bundleIdentifier,
                            runningBundlePath: $0.bundleURL?.path
                        )
                })?
                .processIdentifier
        }
        let wasAlreadyRunning = (existingGuiPid != nil)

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
        StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle()
        if let guiPid = existingGuiPid, guiPid > 1 {
            // Deliver PID-targeted `kAEReopenApplication` directly to the GUI process so dual-executable
            // bundles (such as `OrbisHost.app` hosting both `Orbis Host` and `orbis-desktop-helper`)
            // wake the exact GUI process immediately without LaunchServices ambiguity.
            let targetDesc = NSAppleEventDescriptor(processIdentifier: guiPid)
            let reopenEv = NSAppleEventDescriptor(
                eventClass: AEEventClass(kCoreEventClass),
                eventID: AEEventID(kAEReopenApplication),
                targetDescriptor: targetDesc,
                returnID: AEReturnID(kAutoGenerateReturnID),
                transactionID: AETransactionID(kAnyTransactionID)
            )
            _ = try? reopenEv.sendEvent(options: [.noReply, .neverInteract], timeout: 0.2)
        }
        runOnMainSync {
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = true
            NSWorkspace.shared.openApplication(at: appUrl, configuration: cfg) { app, err in
                if err == nil, let app {
                    let resolvedPid = StageLauncher.isOrbisDesktopHelperProcess(app)
                        ? (existingGuiPid ?? 0)
                        : app.processIdentifier
                    box.finish(pid: resolvedPid, ok: true)
                } else if let guiPid = existingGuiPid, guiPid > 1 {
                    box.finish(pid: guiPid, ok: true)
                } else {
                    box.finish(pid: 0, ok: false)
                }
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
               elapsed >= 950,
               let running = NSRunningApplication(processIdentifier: snap.pid),
               StageLauncher.isLaunchableRunningUserApp(running) {
                // Only synthesize a reopen/new-window action if no off-Space / Fullscreen window is currently
                // animating onto screen (Space transitions take ~700-900ms on macOS).
                if !hasCrossSpaceIncomingWindow(pid: snap.pid) || elapsed >= 1_500 {
                    sentNewWindowFallback = true
                    StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle()
                    _ = runOnMainSync { running.activate(options: [.activateIgnoringOtherApps]) }
                    _ = AXUIElementSetAttributeValue(stageAXApplication(snap.pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
                    usleep(35_000)
                    reopenOrSpawnWindowForRunningApp(
                        pid: snap.pid,
                        bundleId: resolvedBundleId,
                        candidateNames: candidateNames
                    )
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
              !app.isTerminated,
              !StageLauncher.isOrbisDesktopHelperProcess(app) else {
            return .failure(HelperError(code: "app_not_found"))
        }

        // Single-window Orbis Host has no multi-window Cmd+N action; wake or focus its main window immediately.
        if let bid = app.bundleIdentifier?.lowercased(), bid.hasPrefix("com.orbis.host") {
            var openParams = params
            openParams["bundleId"] = app.bundleIdentifier
            openParams["pid"] = Int(pid)
            switch handleActionOpenApp(params: openParams, stream: stream, observer: observer, writer: writer) {
            case .success(var openRes):
                openRes["action"] = "new_window"
                return .success(openRes)
            case .failure(let err):
                return .failure(err)
            }
        }

        _ = stageDismissSystemWindowOverlaysIfNeeded()
        let beforeIds = Set(
            axCopyChildren(stageAXApplication(pid), kAXWindowsAttribute as String)
                .compactMap(stageAXWindowID)
        )
        StageRuntime.shared.markRemoteInteraction()
        StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle()
        _ = runOnMainSync { app.activate(options: [.activateIgnoringOtherApps]) }
        _ = AXUIElementSetAttributeValue(stageAXApplication(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        usleep(40_000)
        // Prefer invoking "新建窗口" / "New Window" via AX menu press; fall back to PID-targeted Cmd+N.
        if !tryInvokeAxNewWindowMenuItem(pid: pid) {
            postCmdNToPid(pid)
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
        savedPhysicalFrames.removeValue(forKey: wid)
        StageLauncher.shared.invalidateRunningCache()
        return .success([
            "ok": true,
            "action": "close",
            "windowId": String(wid),
            "pid": Int(pid),
        ])
    }

    private func handleActionQuitApp(
        params: [String: Any],
        stream: StreamController,
        observer: StageObserver
    ) -> Result<[String: Any], HelperError> {
        let active = StageRuntime.shared.currentTarget()
        let rawWid = (params["windowId"] as? String) ?? (params["windowId"] as? NSNumber)?.stringValue
        let hasExplicitTarget =
            rawWid != nil ||
            params["pid"] != nil ||
            params["bundleId"] != nil ||
            params["appId"] != nil ||
            params["appName"] != nil

        let targetWid: CGWindowID? = {
            if let s = rawWid, let wid = CGWindowID(s), wid != kCGNullWindowID {
                return wid
            }
            if !hasExplicitTarget {
                return active?.windowID
            }
            return nil
        }()

        let explicitPid = (params["pid"] as? NSNumber).map { pid_t($0.int32Value) }
        var resolvedPid: pid_t? = {
            if let p = explicitPid, p > 1 { return p }
            if let wid = targetWid, let p = resolvePid(windowId: wid, explicitPid: nil) { return p }
            if !hasExplicitTarget { return active?.pid }
            return nil
        }()
        let rawBundleId = ((params["bundleId"] as? String) ?? (params["appId"] as? String) ?? (!hasExplicitTarget ? active?.bundleId : nil))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let rawAppName = ((params["appName"] as? String) ?? (!hasExplicitTarget ? active?.appName : nil))?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        if resolvedPid == nil && (rawBundleId?.isEmpty ?? true) && (rawAppName?.isEmpty ?? true) {
            return .failure(HelperError(code: "quit_app_requires_target"))
        }

        let matchedApps: [(pid: pid_t, bundleId: String, name: String, path: String?)] = runOnMainSync {
            let allRunning = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated }
            var matched: [pid_t: NSRunningApplication] = [:]
            var effectiveBundleLower = (rawBundleId ?? "").lowercased()

            if let p = resolvedPid, p > 1,
               let byPid = allRunning.first(where: { $0.processIdentifier == p }) ?? NSRunningApplication(processIdentifier: p),
               !byPid.isTerminated {
                matched[byPid.processIdentifier] = byPid
                if effectiveBundleLower.isEmpty, let b = byPid.bundleIdentifier, !b.isEmpty {
                    effectiveBundleLower = b.lowercased()
                }
            }
            if !effectiveBundleLower.isEmpty {
                for app in allRunning {
                    let bid = (app.bundleIdentifier ?? "").lowercased()
                    let bPath = (app.bundleURL?.path ?? "").lowercased()
                    if bid == effectiveBundleLower || (!bPath.isEmpty && bPath == effectiveBundleLower) {
                        matched[app.processIdentifier] = app
                    }
                }
            }
            if matched.isEmpty, let name = rawAppName, !name.isEmpty {
                for app in allRunning where StageLauncher.isLaunchableRunningUserApp(app) {
                    if let loc = app.localizedName, loc.caseInsensitiveCompare(name) == .orderedSame {
                        matched[app.processIdentifier] = app
                    }
                }
            }
            return matched.values.map {
                ($0.processIdentifier, $0.bundleIdentifier ?? "", $0.localizedName ?? "", $0.bundleURL?.path)
            }
        }

        for item in matchedApps {
            if StageLauncher.isProtectedFromStageQuit(bundleId: item.bundleId, path: item.path, pid: item.pid) {
                return .failure(HelperError(code: "protected_system_app"))
            }
        }
        if StageLauncher.isProtectedFromStageQuit(bundleId: rawBundleId, path: rawBundleId, pid: resolvedPid ?? 0) {
            return .failure(HelperError(code: "protected_system_app"))
        }

        var targetPids = matchedApps.map(\.pid)
        if targetPids.isEmpty, let p = resolvedPid, p > 1, stageIsPosixPidAlive(p) {
            targetPids = [p]
        }
        guard !targetPids.isEmpty else {
            StageLauncher.shared.invalidateRunningCache()
            return .failure(HelperError(code: "app_not_running"))
        }

        resolvedPid = resolvedPid ?? targetPids.first
        let targetPidSet = Set(targetPids)

        // Purge saved physical window frames and size caches for all windows owned by the dying app
        // so we never block on AX IPC to a hung process or restore ghost coordinates.
        if let wid = targetWid {
            savedPhysicalFrames.removeValue(forKey: wid)
        }
        savedPhysicalFrames = savedPhysicalFrames.filter { !targetPidSet.contains($0.value.pid) }
        let runtime = StageRuntime.shared
        runtime.lock.lock()
        runtime.modalParentStack.removeAll { targetPidSet.contains($0.pid) }
        let curTarget = runtime.activeTarget
        let killedActiveStageApp: Bool = {
            guard let curTarget, curTarget.mode == "stage" else { return false }
            if let wid = targetWid, curTarget.windowID == wid { return true }
            if let cp = curTarget.pid, targetPidSet.contains(cp) { return true }
            return false
        }()
        if killedActiveStageApp, let curTarget {
            let emptyTarget = StageCaptureTarget(
                mode: "stage",
                displayID: curTarget.displayID,
                displayBounds: curTarget.displayBounds,
                windowID: nil,
                pid: nil,
                appName: nil,
                bundleId: nil,
                localShownArea: curTarget.localShownArea,
                viewport: curTarget.viewport,
                reflowCount: 0,
                lastMeasuredFrame: .zero
            )
            runtime.activeTarget = emptyTarget
        }
        runtime.lock.unlock()
        if killedActiveStageApp {
            observer.stop()
            if let updated = runtime.currentTarget() {
                _ = stream.applyStageCapture(updated)
            }
        }

        _ = stageTerminatePosixPids(
            targetPids,
            gracefulTimeoutMs: 420,
            forceTimeoutMs: 240,
            requestGracefulQuit: { pid in
                let accepted = runOnMainSync {
                    guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
                        return true
                    }
                    return app.terminate()
                }
                if !accepted {
                    _ = Darwin.kill(pid, SIGTERM)
                }
            },
            requestForceQuit: { pid in
                _ = runOnMainSync {
                    NSRunningApplication(processIdentifier: pid)?.forceTerminate()
                }
            }
        )

        StageLauncher.shared.invalidateRunningCache()

        var out: [String: Any] = [
            "ok": true,
            "action": "quit_app",
        ]
        if let wid = targetWid { out["windowId"] = String(wid) }
        if let p = resolvedPid { out["pid"] = Int(p) }
        if let first = matchedApps.first {
            if !first.name.isEmpty { out["appName"] = first.name }
            if !first.bundleId.isEmpty { out["bundleId"] = first.bundleId }
        } else {
            if let name = rawAppName, !name.isEmpty { out["appName"] = name }
            if let bid = rawBundleId, !bid.isEmpty { out["bundleId"] = bid }
        }
        return .success(out)
    }

    private func hasCrossSpaceIncomingWindow(pid: pid_t) -> Bool {
        guard let rows = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return false
        }
        for row in rows {
            let ownerPid = pid_t((row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
            guard ownerPid == pid else { continue }
            let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
            let alpha = (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0.0
            guard layer == 0, alpha > 0.05,
                  let rect = stageCGFrame(row),
                  rect.width >= 240, rect.height >= 180 else {
                continue
            }
            let title = ((row[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !title.isEmpty || (rect.width >= 1024 && rect.height >= 640) {
                return true
            }
        }
        return false
    }

    private func postCmdNToPid(_ pid: pid_t) {
        guard pid > 0,
              let src = CGEventSource(stateID: .hidSystemState),
              let down = CGEvent(keyboardEventSource: src, virtualKey: 45, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: 45, keyDown: false) else {
            return
        }
        down.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        up.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        down.flags = .maskCommand
        up.flags = .maskCommand
        orbisPostModifierFlagsTransition(source: src, from: [], to: .maskCommand, targetPid: pid)
        down.postToPid(pid)
        up.postToPid(pid)
        orbisPostModifierFlagsTransition(source: src, from: .maskCommand, to: [], targetPid: pid)
    }

    private func tryInvokeAxWindowReopenMenuItem(pid: pid_t, candidateNames: [String]) -> Bool {
        guard AXIsProcessTrusted(),
              let menuBar = stageAXElement(stageAXApplication(pid), kAXMenuBarAttribute as String) else {
            return false
        }
        let loweredNames = Set(candidateNames.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty })
        for top in axCopyChildren(menuBar).prefix(14) {
            AXUIElementSetMessagingTimeout(top, 0.04)
            let topTitle = (axCopyString(top, kAXTitleAttribute as String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard topTitle == "window" || topTitle == "窗口" || topTitle == "視窗" else { continue }
            guard let sub = axCopyChildren(top).first(where: { stageAXRole($0) == "AXMenu" }) else { continue }
            for item in axCopyChildren(sub).prefix(32) {
                AXUIElementSetMessagingTimeout(item, 0.04)
                guard axCopyBool(item, kAXEnabledAttribute as String) != false,
                      axCopyChildren(item).isEmpty else { continue }
                let title = (axCopyString(item, kAXTitleAttribute as String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let lower = title.lowercased()
                let cmdChar = (axCopyString(item, kAXMenuItemCmdCharAttribute as String) ?? "").lowercased()
                let mods = (stageAXValue(item, kAXMenuItemCmdModifiersAttribute as String) as? NSNumber)?.intValue ?? 0
                let isMainShortcut = (mods == 0 && (cmdChar == "0" || cmdChar == "1"))
                let isNamedMain = loweredNames.contains(lower) ||
                    lower == "main window" ||
                    lower == "主窗口" ||
                    lower == "主視窗" ||
                    lower == "显示主窗口" ||
                    lower == "显示主面板" ||
                    lower == "打开主窗口" ||
                    lower == "打开主界面"
                if isMainShortcut || isNamedMain {
                    if AXUIElementPerformAction(item, kAXPressAction as CFString) == .success {
                        return true
                    }
                }
            }
        }
        return false
    }

    private func tryInvokeAxNewWindowMenuItem(pid: pid_t) -> Bool {
        guard AXIsProcessTrusted(),
              let menuBar = stageAXElement(stageAXApplication(pid), kAXMenuBarAttribute as String) else {
            return false
        }
        let newWinKeywords = ["new window", "新建窗口", "新增視窗", "新建访达窗口", "new finder window", "新建标签页或窗口"]
        let chatResetBlacklist = ["new chat", "new conversation", "新建对话", "新对话", "开启新对话"]
        for top in axCopyChildren(menuBar).prefix(8) {
            AXUIElementSetMessagingTimeout(top, 0.04)
            let topTitle = (axCopyString(top, kAXTitleAttribute as String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard ["file", "文件", "檔案", "shell"].contains(topTitle) else { continue }
            guard let sub = axCopyChildren(top).first(where: { stageAXRole($0) == "AXMenu" }) else { continue }
            for item in axCopyChildren(sub).prefix(20) {
                AXUIElementSetMessagingTimeout(item, 0.04)
                guard axCopyBool(item, kAXEnabledAttribute as String) != false else { continue }
                let title = (axCopyString(item, kAXTitleAttribute as String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let lower = title.lowercased()
                if chatResetBlacklist.contains(where: { lower.contains($0) }) {
                    continue
                }
                let children = axCopyChildren(item)
                let cmdChar = (axCopyString(item, kAXMenuItemCmdCharAttribute as String) ?? "").lowercased()
                let mods = (stageAXValue(item, kAXMenuItemCmdModifiersAttribute as String) as? NSNumber)?.intValue ?? 0
                let matchesKeyword = newWinKeywords.contains(where: { lower.contains($0) })
                if children.isEmpty {
                    if matchesKeyword || (cmdChar == "n" && mods == 0) {
                        if AXUIElementPerformAction(item, kAXPressAction as CFString) == .success {
                            return true
                        }
                    }
                } else if matchesKeyword,
                          let nestedMenu = children.first(where: { stageAXRole($0) == "AXMenu" }) {
                    // Profile-based terminal/editor menus (e.g. Terminal.app `Shell -> 新建窗口 -> 使用描述文件…新建窗口`)
                    // expose `Cmd+N` on the default child item inside a 1-level submenu.
                    var firstEnabledLeaf: AXUIElement? = nil
                    for subItem in axCopyChildren(nestedMenu).prefix(12) {
                        AXUIElementSetMessagingTimeout(subItem, 0.04)
                        guard axCopyBool(subItem, kAXEnabledAttribute as String) != false,
                              axCopyChildren(subItem).isEmpty else { continue }
                        let subTitle = (axCopyString(subItem, kAXTitleAttribute as String) ?? "")
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                            .lowercased()
                        if subTitle.isEmpty || chatResetBlacklist.contains(where: { subTitle.contains($0) }) {
                            continue
                        }
                        if firstEnabledLeaf == nil {
                            firstEnabledLeaf = subItem
                        }
                        let subCmd = (axCopyString(subItem, kAXMenuItemCmdCharAttribute as String) ?? "").lowercased()
                        let subMods = (stageAXValue(subItem, kAXMenuItemCmdModifiersAttribute as String) as? NSNumber)?.intValue ?? 0
                        if subCmd == "n" && subMods == 0 {
                            if AXUIElementPerformAction(subItem, kAXPressAction as CFString) == .success {
                                return true
                            }
                        }
                    }
                    if let fallbackLeaf = firstEnabledLeaf,
                       AXUIElementPerformAction(fallbackLeaf, kAXPressAction as CFString) == .success {
                        return true
                    }
                }
            }
        }
        return false
    }

    private func tryInvokeAxStatusItemReopen(pid: pid_t, candidateNames: [String]) -> Bool {
        guard AXIsProcessTrusted(),
              let extrasBar = stageAXElement(stageAXApplication(pid), "AXExtrasMenuBar") else {
            return false
        }
        let loweredNames = Set(
            candidateNames
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
        )
        let openKeywords = [
            "main window", "show ", "open ", "dashboard",
            "主窗口", "主面板", "主界面", "显示", "打开", "顯示", "打開",
        ]
        let quitOrSettingsBlacklist = [
            "quit", "exit", "log out", "logout", "sign out", "uninstall", "update", "check for", "preference", "setting",
            "退出", "注销", "登出", "卸载", "检查更新", "偏好设置", "设置", "設定",
        ]
        for statusItem in axCopyChildren(extrasBar).prefix(4) {
            AXUIElementSetMessagingTimeout(statusItem, 0.05)
            guard AXUIElementPerformAction(statusItem, kAXPressAction as CFString) == .success else {
                continue
            }
            usleep(45_000)
            let popMenus = axCopyChildren(statusItem).filter { stageAXRole($0) == "AXMenu" }
            if popMenus.isEmpty {
                // Status item handled click directly (e.g. toggled/showed main window without a dropdown menu).
                return true
            }
            for menu in popMenus {
                AXUIElementSetMessagingTimeout(menu, 0.05)
                for item in axCopyChildren(menu).prefix(20) {
                    AXUIElementSetMessagingTimeout(item, 0.04)
                    guard axCopyBool(item, kAXEnabledAttribute as String) != false,
                          axCopyChildren(item).isEmpty else {
                        continue
                    }
                    let title = (axCopyString(item, kAXTitleAttribute as String) ?? "")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    let lower = title.lowercased()
                    guard !lower.isEmpty else { continue }
                    if quitOrSettingsBlacklist.contains(where: { lower.contains($0) }) {
                        continue
                    }
                    let matchesName = loweredNames.contains(lower) ||
                        loweredNames.contains(where: { $0.count >= 2 && lower.contains($0) })
                    let matchesOpen = openKeywords.contains(where: { lower.contains($0) })
                    if matchesName || matchesOpen {
                        if AXUIElementPerformAction(item, kAXPressAction as CFString) == .success {
                            return true
                        }
                    }
                }
                _ = AXUIElementPerformAction(menu, "AXCancel" as CFString)
            }
        }
        return false
    }

    private func reopenOrSpawnWindowForRunningApp(pid: pid_t, bundleId: String, candidateNames: [String]) {
        runOnMainSync {
            if let app = NSRunningApplication(processIdentifier: pid), app.isHidden {
                app.unhide()
            }
        }
        if tryInvokeAxWindowReopenMenuItem(pid: pid, candidateNames: candidateNames) {
            return
        }
        if tryInvokeAxNewWindowMenuItem(pid: pid) {
            return
        }
        if tryInvokeAxStatusItemReopen(pid: pid, candidateNames: candidateNames) {
            return
        }
        let lowerBid = bundleId.lowercased()
        // Never blindly send Cmd+N to single-window AI chat apps where Cmd+N wipes the current conversation.
        let skipBlindCmdN: Set<String> = [
            "com.orbis.host",
            "com.orbis.host.qa",
            "com.google.geminimacos",
            "com.openai.chat",
            "com.openai.codex",
            "com.anthropic.claudefordesktop",
            "com.tencent.qq",
            "com.tencent.xinwechat",
        ]
        if !skipBlindCmdN.contains(lowerBid) {
            postCmdNToPid(pid)
        }
    }

    private func handleActionRestore(params: [String: Any]) -> Result<[String: Any], HelperError> {
        let rawWid = (params["windowId"] as? String) ?? (params["windowId"] as? NSNumber)?.stringValue
        guard let widStr = rawWid, let wid = CGWindowID(widStr), wid != kCGNullWindowID else {
            return .failure(HelperError(code: "invalid_window_id"))
        }
        let saved = savedPhysicalFrames.removeValue(forKey: wid)
        let explicitPid = (params["pid"] as? NSNumber).map { pid_t($0.int32Value) } ?? saved?.pid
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
            let requestedRect = CGRect(x: x, y: y, width: w, height: h)
            let baseRect = (!isFrameOnPhysicalDisplay(requestedRect) && saved != nil)
                ? saved!.meta.frame
                : requestedRect
            let targetRect = clampFrameToPhysicalDisplay(baseRect)
            setWindowFrame(axWin, to: targetRect, moveFirst: true)
        } else if let saved {
            setWindowFrame(axWin, to: clampFrameToPhysicalDisplay(saved.meta.frame), moveFirst: true)
        }

        let wasFullScreen = (params["wasFullScreen"] as? Bool) ?? saved?.meta.wasFullScreen ?? false
        let wasMinimized = (params["wasMinimized"] as? Bool) ?? saved?.meta.wasMinimized ?? false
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
        writer: PacketWriter,
        probePortraitShrink: Bool = false
    ) {
        guard !stageIsSystemWindowOverlayActive() else {
            return
        }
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
        guard let currentFrame = axWin.flatMap(axCopyBounds) ?? identity.frame() else {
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
        var transientPopup = stageLiveTransientPopupUnionRect(
            for: identity,
            primaryFrame: geom.frame,
            area: area
        )
        let hasActiveTransientPopup = (transientPopup != nil)
        var effectiveGeom = geom
        if let win = axWin, target.isResizable, !target.isModalDialog, !hasActiveTransientPopup {
            effectiveGeom = stageEffectiveWindowGeometry(
                window: win,
                frame: currentFrame,
                panel: panel,
                isResizable: target.isResizable,
                isModal: target.isModalDialog
            )
        }
        let contentOverflowsCurrentFrame = !hasActiveTransientPopup &&
            (effectiveGeom.visible.width > geom.visible.width + 4.0)
        let hasPanelNow = (panel != nil)
        let panelStateChanged = (hasPanelNow != target.hadAttachedPanel)
        let nowMs = monotonicMillis()
        let prevVisible = stageValidFrame(target.lastVisibleFrame) ? target.lastVisibleFrame : target.lastMeasuredFrame
        if stageValidFrame(prevVisible) && effectiveGeom.visible.width > prevVisible.width + 8.0 {
            target.lastWidthExpandAtMs = nowMs
        }

        let isPortrait = target.viewport.height > target.viewport.width * 1.15
        let prefersWide = target.isResizable && stagePrefersWidePortraitCanvas(
            bundleId: target.bundleId,
            viewport: target.viewport,
            isModal: target.isModalDialog
        )
        let portraitTrialFit = stageFitPortraitWideAwareFrame(
            viewport: target.viewport,
            in: area.usable,
            prefersWideCanvas: prefersWide
        )
        var splitStateNow: StageSplitColumnsState = .collapsed
        if let win = axWin,
           isPortrait,
           target.isResizable,
           !prefersWide,
           !hasActiveTransientPopup {
            splitStateNow = stageWindowSplitColumnsState(win, windowFrame: geom.frame)
        }
        let splitConfirmedCollapsed = (splitStateNow == .collapsed)
        let splitJustCollapsed = target.hadExpandedSplitColumns && splitConfirmedCollapsed
        let expandSettled = target.lastWidthExpandAtMs == 0 ||
            nowMs < target.lastWidthExpandAtMs ||
            (nowMs - target.lastWidthExpandAtMs) >= 420
        let shouldProbePortraitShrink = !hasActiveTransientPopup &&
            isPortrait &&
            target.isResizable &&
            !prefersWide &&
            !hasPanelNow &&
            !contentOverflowsCurrentFrame &&
            splitConfirmedCollapsed &&
            expandSettled &&
            geom.frame.width > portraitTrialFit.width + 16.0 &&
            (splitJustCollapsed || (probePortraitShrink && target.clampedPortraitMinWidth == nil))

        if panelStateChanged ||
            contentOverflowsCurrentFrame ||
            shouldProbePortraitShrink ||
            (target.lastReflowAtMs > 0 && nowMs >= target.lastReflowAtMs && (nowMs - target.lastReflowAtMs) > 1_200) {
            target.reflowCount = 0
            target.escapeRecoveryCount = 0
        }

        let escapedVirtualDisplay = !stageIsWindowOnVirtualDisplay(geom.frame, area: area)
        let shouldRecoverEscape = escapedVirtualDisplay && target.escapeRecoveryCount < 4
        // Never resize or move the underlying primary AXWindow while a transient menu/popover (`hasActiveTransientPopup`)
        // is open on Stage, or AppKit/Chromium will dismiss the open menu!
        let shouldReflowInDisplay = !escapedVirtualDisplay &&
            !hasActiveTransientPopup &&
            (panelStateChanged ||
                contentOverflowsCurrentFrame ||
                shouldProbePortraitShrink ||
                (target.isResizable && target.reflowCount < 2 && !stageSameFrame(geom.visible, prevVisible, tolerance: 2.0)))

        if let win = axWin, (shouldRecoverEscape || shouldReflowInDisplay) {
            let nextFit: CGRect
            if !target.isResizable {
                let clampedW = min(area.usable.width, geom.frame.width)
                let clampedH = min(area.usable.height, geom.frame.height)
                nextFit = CGRect(
                    x: area.usable.maxX - clampedW,
                    y: area.usable.minY,
                    width: clampedW,
                    height: clampedH
                )
            } else if shouldProbePortraitShrink {
                nextFit = portraitTrialFit
            } else if shouldRecoverEscape {
                nextFit = stageFitPortraitWideAwareFrame(
                    viewport: target.viewport,
                    in: area.usable,
                    after: StageWindowGeometry(frame: CGRect(origin: area.usable.origin, size: geom.frame.size), panel: panel),
                    prefersWideCanvas: prefersWide
                )
            } else if panelStateChanged && !hasPanelNow {
                nextFit = portraitTrialFit
            } else {
                nextFit = stageFitPortraitWideAwareFrame(
                    viewport: target.viewport,
                    in: area.usable,
                    after: effectiveGeom,
                    prefersWideCanvas: prefersWide
                )
            }
            if shouldRecoverEscape || !stageSameFrame(currentFrame, nextFit, tolerance: 2.0) {
                if shouldRecoverEscape {
                    target.escapeRecoveryCount += 1
                    StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle(in: nextFit)
                } else {
                    target.reflowCount += 1
                }
                target.lastReflowAtMs = nowMs
                setWindowFrame(
                    win,
                    to: nextFit,
                    within: area.usable,
                    moveFirst: shouldRecoverEscape || !area.bounds.contains(currentFrame.origin)
                )
                _ = stageWait(until: monotonicMillis() + 75, pollMs: 12) {
                    guard let f = axCopyBounds(win) ?? identity.frame(),
                          stageIsWindowOnVirtualDisplay(f, area: area) else {
                        return false
                    }
                    return !target.isResizable || stageSameFrame(f, nextFit, tolerance: 2.0)
                }
                if var updatedFrame = axCopyBounds(win) ?? identity.frame() {
                    panel = attachedPanelRect(for: identity, window: win, frame: updatedFrame, displayBounds: area.bounds)
                    geom = StageWindowGeometry(frame: updatedFrame, panel: panel)
                    if let childSheet = stageFindAttachedSheet(window: win, pid: pid, windowFrame: updatedFrame) {
                        _ = AXUIElementSetAttributeValue(childSheet, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    } else if panelStateChanged && !hasPanelNow {
                        _ = AXUIElementSetAttributeValue(win, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    }
                    if target.isResizable && ((panelStateChanged && !hasPanelNow) || shouldProbePortraitShrink) {
                        if shouldProbePortraitShrink {
                            usleep(35_000)
                        }
                        let updatedEffectiveGeom = stageEffectiveWindowGeometry(
                            window: win,
                            frame: updatedFrame,
                            panel: panel,
                            isResizable: target.isResizable,
                            isModal: target.isModalDialog
                        )
                        let refit = stageFitPortraitWideAwareFrame(
                            viewport: target.viewport,
                            in: area.usable,
                            after: updatedEffectiveGeom,
                            prefersWideCanvas: prefersWide
                        )
                        if !stageSameFrame(updatedFrame, refit, tolerance: 2.0) &&
                            (updatedEffectiveGeom.visible.width > updatedFrame.width + 2.0 ||
                                updatedFrame.width > nextFit.width + 2.0 ||
                                updatedFrame.height > nextFit.height + 2.0) {
                            setWindowFrame(
                                win,
                                to: refit,
                                within: area.usable,
                                moveFirst: !stageIsWindowOnVirtualDisplay(updatedFrame, area: area)
                            )
                            _ = stageWait(until: monotonicMillis() + 55, pollMs: 10) {
                                guard let f = axCopyBounds(win) ?? identity.frame() else { return false }
                                return stageSameFrame(f, refit, tolerance: 2.0)
                            }
                            updatedFrame = axCopyBounds(win) ?? identity.frame() ?? updatedFrame
                            panel = attachedPanelRect(for: identity, window: win, frame: updatedFrame, displayBounds: area.bounds)
                            geom = StageWindowGeometry(frame: updatedFrame, panel: panel)
                        }
                    }
                }
                transientPopup = stageLiveTransientPopupUnionRect(
                    for: identity,
                    primaryFrame: geom.frame,
                    area: area
                )
            }
        }

        let settledOnVirtual = stageIsWindowOnVirtualDisplay(geom.frame, area: area)
        if settledOnVirtual {
            target.lastMeasuredFrame = geom.frame
            target.lastVisibleFrame = geom.visible
            target.lastTransientPopupUnion = transientPopup
            target.hadAttachedPanel = (panel != nil)
            if !hasActiveTransientPopup {
                if let win = axWin,
                   isPortrait,
                   target.isResizable,
                   !prefersWide,
                   geom.frame.width > portraitTrialFit.width + 16.0 {
                    splitStateNow = stageWindowSplitColumnsState(win, windowFrame: geom.frame)
                } else {
                    splitStateNow = .collapsed
                }
                if splitStateNow == .expanded {
                    target.hadExpandedSplitColumns = true
                } else if splitStateNow == .collapsed {
                    target.hadExpandedSplitColumns = false
                }
                let hasExpandedSplitNow = target.hadExpandedSplitColumns
                let shrankPartially = shouldProbePortraitShrink && (geom.visible.width < currentFrame.width - 8.0)
                if hasExpandedSplitNow || splitStateNow == .indeterminate {
                    target.clampedPortraitMinWidth = nil
                } else if shouldProbePortraitShrink {
                    if geom.visible.width <= portraitTrialFit.width + 16.0 {
                        target.clampedPortraitMinWidth = nil
                    } else if !shrankPartially {
                        // Window refused to shrink any further — record true static minimum width floor.
                        target.clampedPortraitMinWidth = geom.visible.width
                    } else {
                        // SwiftUI spring animation is still decaying (e.g. 605 -> 451); leave unlocked so the
                        // follow-up settle pass finishes shrinking cleanly to portraitTrialFit.
                        target.clampedPortraitMinWidth = nil
                    }
                } else if geom.visible.width <= portraitTrialFit.width + 16.0 {
                    target.clampedPortraitMinWidth = nil
                }
            }
        }
        let captureGlobalRect = transientPopup.map { geom.visible.union($0) } ?? geom.visible
        let nextLocal = settledOnVirtual
            ? (area.localCrop(captureGlobalRect) ?? area.clampedLocalCrop(captureGlobalRect) ?? target.localShownArea)
            : target.localShownArea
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

// MARK: - Active Window Document / Directory Path Resolution (AXDocument + AXProxy + Title)

func stageNormalizeExistingFileUrlOrPath(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let resolvedPath: String
    if trimmed.lowercased().hasPrefix("file://"), let url = URL(string: trimmed), url.isFileURL {
        resolvedPath = url.path
    } else if trimmed.hasPrefix("~/") || trimmed == "~" {
        resolvedPath = NSString(string: trimmed).expandingTildeInPath
    } else if trimmed.hasPrefix("/") {
        resolvedPath = trimmed
    } else {
        return nil
    }
    guard resolvedPath.count <= 4096,
          FileManager.default.fileExists(atPath: resolvedPath) else {
        return nil
    }
    return resolvedPath
}

func stageExtractExistingPathFromTitle(_ title: String, bundleId: String? = nil) -> String? {
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if let direct = stageNormalizeExistingFileUrlOrPath(trimmed) {
        return direct
    }
    let separators = [" — ", " - ", " • ", " – ", " | ", ": "]
    var candidates: [String] = []
    for sep in separators where trimmed.contains(sep) {
        for part in trimmed.components(separatedBy: sep) {
            let clean = part.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty {
                candidates.append(clean)
            }
        }
    }
    for cand in candidates {
        if let hit = stageNormalizeExistingFileUrlOrPath(cand) {
            return hit
        }
    }
    // Extract embedded ~/... or /Users/... or /Volumes/... token (e.g. Terminal "user@mac: ~/Downloads — zsh")
    for prefix in ["~/", "/Users/", "/Volumes/", "/tmp/", "/opt/", "/private/"] {
        if let range = trimmed.range(of: prefix) {
            let tail = String(trimmed[range.lowerBound...])
            for sep in [" — ", " - ", " (", " [", "\t"] {
                if let end = tail.range(of: sep) {
                    let sub = String(tail[..<end.lowerBound])
                    if let hit = stageNormalizeExistingFileUrlOrPath(sub) {
                        return hit
                    }
                }
            }
            if let hit = stageNormalizeExistingFileUrlOrPath(tail) {
                return hit
            }
        }
    }
    if bundleId?.lowercased() == "com.apple.finder" {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let homeName = URL(fileURLWithPath: home).lastPathComponent
        let knownMap: [(names: [String], rel: String)] = [
            (["Downloads", "下载"], "Downloads"),
            (["Desktop", "桌面"], "Desktop"),
            (["Documents", "文稿", "文档"], "Documents"),
            (["Pictures", "图片"], "Pictures"),
            (["Movies", "影片", "视频"], "Movies"),
            (["Music", "音乐"], "Music"),
        ]
        for entry in knownMap where entry.names.contains(where: { $0.caseInsensitiveCompare(trimmed) == .orderedSame }) {
            let full = (home as NSString).appendingPathComponent(entry.rel)
            if FileManager.default.fileExists(atPath: full) {
                return full
            }
        }
        if !homeName.isEmpty && trimmed.caseInsensitiveCompare(homeName) == .orderedSame && FileManager.default.fileExists(atPath: home) {
            return home
        }
    }
    return nil
}

private func stageCopyUrlOrStringAttribute(_ elem: AXUIElement, _ attr: String) -> String? {
    guard let raw = stageAXValue(elem, attr) else { return nil }
    if let str = raw as? String {
        return stageNormalizeExistingFileUrlOrPath(str)
    }
    if CFGetTypeID(raw) == CFURLGetTypeID() {
        let url = raw as! URL
        if url.isFileURL {
            return stageNormalizeExistingFileUrlOrPath(url.path)
        }
    }
    return nil
}

func stageResolveWindowDocumentPath(windowId: CGWindowID, pid: pid_t, bundleId: String? = nil) -> String? {
    guard AXIsProcessTrusted(), windowId != kCGNullWindowID, pid > 0 else { return nil }
    let identity = StageWindowIdentity(id: windowId, pid: pid)
    guard let axWin = identity.resolve() else { return nil }
    AXUIElementSetMessagingTimeout(axWin, 0.04)

    if let doc = stageCopyUrlOrStringAttribute(axWin, kAXDocumentAttribute as String) {
        return doc
    }
    if let proxy = stageAXElement(axWin, "AXProxy") {
        AXUIElementSetMessagingTimeout(proxy, 0.04)
        if let proxyUrl = stageCopyUrlOrStringAttribute(proxy, kAXURLAttribute as String) {
            return proxyUrl
        }
        if let proxyDoc = stageCopyUrlOrStringAttribute(proxy, kAXDocumentAttribute as String) {
            return proxyDoc
        }
    }
    if let title = axCopyString(axWin, kAXTitleAttribute as String),
       let titleHit = stageExtractExistingPathFromTitle(title, bundleId: bundleId) {
        return titleHit
    }
    return nil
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

    // 2. StageDisplayArea bounds, top-right screen-wall anchor, localCrop, clampedLocalCrop
    let bounds = CGRect(x: -2560, y: -200, width: 2560, height: 2560)
    guard let area = StageDisplayArea(bounds: bounds, local: work) else {
        fputs("StageDisplayArea init failed\n", stderr)
        return 2
    }
    let viewport = CGSize(width: 360, height: 800)
    let trial = stageFitFrame(viewport: viewport, in: area.usable)
    guard trial == CGRect(x: -360, y: -176, width: 360, height: 800),
          area.localCrop(trial) == CGRect(x: 2200, y: 24, width: 360, height: 800),
          area.localCrop(trial.offsetBy(dx: 0, dy: -1)) == nil,
          area.localCrop(trial.offsetBy(dx: 1, dy: 0)) == nil,
          stageIsWindowOnVirtualDisplay(trial, area: area) == true,
          stageIsWindowOnVirtualDisplay(CGRect(x: 764, y: 132, width: 392, height: 847), area: area) == false,
          stageIsWindowOnVirtualDisplay(CGRect(x: -48, y: 2312, width: 500, height: 1082), area: area) == false,
          stageIsWindowOnVirtualDisplay(CGRect(x: -2544, y: 2312, width: 500, height: 1082), area: area) == false else {
        fputs("trial fit / localCrop / virtualDisplay containment failed: \(trial)\n", stderr)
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

    // 7. Sheet overhang origin shift (widening window absorbs centered sheet flush-right; height-capped window shifts left by effectiveRightOverhang)
    let sheet = CGRect(x: trial.minX - 180, y: trial.minY + 32, width: 720, height: 400)
    let withSheet = StageWindowGeometry(frame: trial, panel: sheet)
    let sheetFit = stageFitFrame(viewport: viewport, in: area.usable, after: withSheet)
    let cappedUsable = CGRect(x: -1200, y: -176, width: 1200, height: 800)
    let cappedTrial = stageFitFrame(viewport: viewport, in: cappedUsable)
    let cappedSheet = CGRect(x: cappedTrial.minX - 180, y: cappedTrial.minY + 32, width: 720, height: 400)
    let cappedSheetFit = stageFitFrame(
        viewport: viewport,
        in: cappedUsable,
        after: StageWindowGeometry(frame: cappedTrial, panel: cappedSheet)
    )
    guard sheetFit == CGRect(x: -720, y: -176, width: 720, height: 1600),
          cappedSheetFit == CGRect(x: -540, y: -176, width: 360, height: 800) else {
        fputs("sheet overhang fit failed: sheetFit=\(sheetFit) cappedSheetFit=\(cappedSheetFit)\n", stderr)
        return 8
    }

    // 8. Normalized coordinate mapping <-> global shownArea (top-right anchored)
    let target = StageCaptureTarget(
        mode: "stage",
        displayID: 99,
        displayBounds: bounds,
        windowID: 42,
        pid: 123,
        appName: "TestApp",
        bundleId: "com.test.app",
        localShownArea: CGRect(x: 1840, y: 24, width: 720, height: 1600),
        viewport: viewport,
        reflowCount: 0,
        lastMeasuredFrame: CGRect(x: -720, y: -176, width: 720, height: 1600)
    )
    let topLeft = target.mapNormalizedPoint(normX: 0, normY: 0)
    let botRight = target.mapNormalizedPoint(normX: 1000, normY: 1000)
    guard abs(topLeft.x - (-720.0)) < 0.01,
          abs(topLeft.y - (-176.0)) < 0.01,
          abs(botRight.x - (-1.0)) < 0.01,
          abs(botRight.y - (-176.0 + 1599.0)) < 0.01 else {
        fputs("coordinate mapping failed: tl=\(topLeft) br=\(botRight)\n", stderr)
        return 9
    }

    let caretGlobal = CGRect(x: -720 + 360, y: -176 + 800, width: 2, height: 20)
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

    // 11. System window-overlay classifier (Mission Control / App Exposé / Show Desktop vs Notification Center / Siri / normal Dock)
    let fullScreenBounds: [String: Any] = ["X": 0, "Y": 0, "Width": 1920, "Height": 1080]
    let dockBarBounds: [String: Any] = ["X": 460, "Y": 1004, "Width": 1000, "Height": 76]
    let exposeShieldRow: [String: Any] = [
        kCGWindowOwnerPID as String: 965,
        kCGWindowOwnerName as String: "WindowManager",
        kCGWindowName as String: "ExposeShieldWindow",
        kCGWindowLayer as String: 19,
        kCGWindowBounds as String: fullScreenBounds,
    ]
    let showDesktopRow: [String: Any] = [
        kCGWindowOwnerPID as String: 965,
        kCGWindowOwnerName as String: "WindowManager",
        kCGWindowName as String: "ShowDesktopOverlay",
        kCGWindowLayer as String: 18,
        kCGWindowBounds as String: fullScreenBounds,
    ]
    let dockExposeRow: [String: Any] = [
        kCGWindowOwnerPID as String: 1300,
        kCGWindowOwnerName as String: "程序坞",
        kCGWindowName as String: "Dock",
        kCGWindowLayer as String: 20,
        kCGWindowBounds as String: fullScreenBounds,
    ]
    let normalDockBarRow: [String: Any] = [
        kCGWindowOwnerPID as String: 1300,
        kCGWindowOwnerName as String: "程序坞",
        kCGWindowName as String: "Dock",
        kCGWindowLayer as String: 20,
        kCGWindowBounds as String: dockBarBounds,
    ]
    let notificationCenterRow: [String: Any] = [
        kCGWindowOwnerPID as String: 1094,
        kCGWindowOwnerName as String: "通知中心",
        kCGWindowName as String: "Notification Center",
        kCGWindowLayer as String: 23,
        kCGWindowBounds as String: fullScreenBounds,
    ]
    let siriOverlayRow: [String: Any] = [
        kCGWindowOwnerPID as String: 1102,
        kCGWindowOwnerName as String: "Siri",
        kCGWindowName as String: "",
        kCGWindowLayer as String: 23,
        kCGWindowBounds as String: fullScreenBounds,
    ]
    guard stageClassifySystemWindowOverlayRow(exposeShieldRow, ownPid: 99999) == "expose",
          stageClassifySystemWindowOverlayRow(showDesktopRow, ownPid: 99999) == "show_desktop",
          stageClassifySystemWindowOverlayRow(dockExposeRow, ownPid: 99999) == "dock_expose",
          stageClassifySystemWindowOverlayRow(normalDockBarRow, ownPid: 99999) == nil,
          stageClassifySystemWindowOverlayRow(notificationCenterRow, ownPid: 99999) == nil,
          stageClassifySystemWindowOverlayRow(siriOverlayRow, ownPid: 99999) == nil,
          stageClassifySystemWindowOverlayRow(exposeShieldRow, ownPid: 965) == nil else {
        fputs("system window overlay classifier failed\n", stderr)
        return 15
    }

    // 12. Protected system/infra app firewall + Orbis Host Stage inclusion + hung-process SIGKILL escalation (`quit_app`)
    guard StageLauncher.isSystemDaemonOrHelperBundle(bundleId: "com.orbis.host", path: "/Applications/OrbisHost.app") == false,
          StageLauncher.isSystemDaemonOrHelperBundle(bundleId: "com.orbis.host.desktop-helper", path: nil) == true,
          StageLauncher.isProtectedFromStageQuit(bundleId: "com.orbis.host", path: "/Applications/OrbisHost.app", pid: 9999) == true,
          StageLauncher.isProtectedFromStageQuit(bundleId: "com.apple.finder", path: "/System/Library/CoreServices/Finder.app", pid: 9999) == true,
          StageLauncher.isProtectedFromStageQuit(bundleId: "io.tailscale.ipn.macsys", path: "/Applications/Tailscale.app", pid: 9999) == true,
          StageLauncher.isProtectedFromStageQuit(bundleId: "com.tencent.qq", path: "/Applications/QQ.app", pid: 9999) == false,
          StageLauncher.isProtectedFromStageQuit(bundleId: "io.github.clash-verge-rev.clash-verge-rev", path: "/Applications/Clash Verge.app", pid: 9999) == false else {
        fputs("protected quit_app firewall check failed\n", stderr)
        return 16
    }

    let hungProc = Process()
    hungProc.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
    hungProc.arguments = ["-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)"]
    hungProc.standardOutput = FileHandle.nullDevice
    hungProc.standardError = FileHandle.nullDevice
    do {
        try hungProc.run()
    } catch {
        fputs("failed to spawn hung child test process: \(error)\n", stderr)
        return 17
    }
    usleep(45_000) // Allow /bin/sh to install SIGTERM ignore trap
    let hungPid = hungProc.processIdentifier
    let killedHung = stageTerminatePosixPids(
        [hungPid],
        gracefulTimeoutMs: 90,
        forceTimeoutMs: 240,
        requestGracefulQuit: { p in _ = Darwin.kill(p, SIGTERM) },
        reapChildren: true
    )
    hungProc.waitUntilExit()
    guard killedHung, !stageIsPosixPidAlive(hungPid) else {
        fputs("hung process SIGKILL escalation failed for pid=\(hungPid)\n", stderr)
        return 18
    }

    // 13. Pure proportional full-screen portrait placement across all app widths (Finder, 500pt, 680pt, 840pt, >1155pt ceiling)
    let phonePort = CGSize(width: 393, height: 852)
    guard stagePrefersWidePortraitCanvas(bundleId: "com.apple.finder", viewport: phonePort, isModal: false) == false,
          stagePrefersWidePortraitCanvas(bundleId: "com.apple.Safari", viewport: phonePort, isModal: false) == false else {
        fputs("pure proportional portrait classifier failed\n", stderr)
        return 19
    }
    let finderTrialFit = stageFitPortraitWideAwareFrame(viewport: phonePort, in: area.usable, prefersWideCanvas: false)
    let mediumDesktop680Fit = stageFitPortraitWideAwareFrame(
        viewport: phonePort,
        in: area.usable,
        after: StageWindowGeometry(frame: CGRect(origin: area.usable.origin, size: CGSize(width: 680, height: 560))),
        prefersWideCanvas: false
    )
    let dualColumn840Fit = stageFitPortraitWideAwareFrame(
        viewport: phonePort,
        in: area.usable,
        after: StageWindowGeometry(frame: CGRect(origin: area.usable.origin, size: CGSize(width: 840, height: 560))),
        prefersWideCanvas: false
    )
    let browser500Fit = stageFitPortraitWideAwareFrame(
        viewport: phonePort,
        in: area.usable,
        after: StageWindowGeometry(frame: CGRect(origin: area.usable.origin, size: CGSize(width: 500, height: 600))),
        prefersWideCanvas: false
    )
    let ceiling1300Fit = stageFitPortraitWideAwareFrame(
        viewport: phonePort,
        in: area.usable,
        after: StageWindowGeometry(frame: CGRect(origin: area.usable.origin, size: CGSize(width: 1300, height: 800))),
        prefersWideCanvas: false
    )
    guard finderTrialFit.size == CGSize(width: 393, height: 852),
          finderTrialFit.maxX == area.usable.maxX,
          mediumDesktop680Fit.size == CGSize(width: 680, height: 1474),
          mediumDesktop680Fit.maxX == area.usable.maxX,
          dualColumn840Fit.size == CGSize(width: 840, height: 1821),
          dualColumn840Fit.maxX == area.usable.maxX,
          browser500Fit.size == CGSize(width: 500, height: 1084),
          browser500Fit.maxX == area.usable.maxX,
          ceiling1300Fit.size == CGSize(width: 1300, height: 2504),
          ceiling1300Fit.maxX == area.usable.maxX else {
        fputs(
            "pure proportional portrait placement failed: "
                + "finder=\(finderTrialFit.size) med680=\(mediumDesktop680Fit.size) "
                + "dual840=\(dualColumn840Fit.size) browser=\(browser500Fit.size) "
                + "ceil1300=\(ceiling1300Fit.size)\n",
            stderr
        )
        return 20
    }
    let duoOuterFit = stageFitFrame(viewport: CGSize(width: 466, height: 678), in: area.usable)
    let duoInnerOpenFit = stageFitFrame(viewport: CGSize(width: 951, height: 669), in: area.usable)
    let duoTabletopUpperFit = stageFitFrame(viewport: CGSize(width: 945, height: 318), in: area.usable)
    let ipadPro11PortFit = stageFitFrame(viewport: CGSize(width: 834, height: 1194), in: area.usable)
    guard duoOuterFit.size == CGSize(width: 466, height: 678),
          duoInnerOpenFit.size == CGSize(width: 951, height: 669),
          duoTabletopUpperFit.size == CGSize(width: 945, height: 318),
          ipadPro11PortFit.size == CGSize(width: 834, height: 1194),
          stageInitialExpandedSplitSeedWidth(
              viewport: CGSize(width: 393, height: 852),
              postActivateWidth: 920,
              trialWidth: 393
          ) != nil,
          stageInitialExpandedSplitSeedWidth(
              viewport: CGSize(width: 466, height: 678),
              postActivateWidth: 920,
              trialWidth: 466
          ) != nil,
          stageInitialExpandedSplitSeedWidth(
              viewport: CGSize(width: 669, height: 951),
              postActivateWidth: 1100,
              trialWidth: 669
          ) == nil,
          stageInitialExpandedSplitSeedWidth(
              viewport: CGSize(width: 834, height: 1194),
              postActivateWidth: 1200,
              trialWidth: 834
          ) == nil else {
        fputs("multi-device foldable & tablet Stage viewport fit failed\n", stderr)
        return 20
    }

    // 14. Multi-column AXSplitGroup classifier (macOS Tahoe Liquid Glass NavigationSplitView + AppKit NSSplitView)
    let splitRect = CGRect(x: 3012, y: 944, width: 605, height: 703)
    let tahoeOpenChildren: [(role: String, bounds: CGRect)] = [
        (role: "AXGroup", bounds: CGRect(x: 3012, y: 944, width: 230, height: 703)),
        (role: "AXSplitter", bounds: CGRect(x: 3241, y: 996, width: 1, height: 651)),
        (role: "AXGroup", bounds: CGRect(x: 3012, y: 944, width: 605, height: 703)),
    ]
    let tahoeClosedChildren: [(role: String, bounds: CGRect)] = [
        (role: "AXSplitter", bounds: CGRect(x: 3011, y: 996, width: 1, height: 651)),
        (role: "AXGroup", bounds: CGRect(x: 3012, y: 944, width: 605, height: 703)),
    ]
    let appKitOpenChildren: [(role: String, bounds: CGRect)] = [
        (role: "AXGroup", bounds: CGRect(x: 3012, y: 944, width: 210, height: 703)),
        (role: "AXGroup", bounds: CGRect(x: 3223, y: 944, width: 382, height: 703)),
    ]
    let topBottomSplitChildren: [(role: String, bounds: CGRect)] = [
        (role: "AXGroup", bounds: CGRect(x: 3012, y: 944, width: 605, height: 350)),
        (role: "AXSplitter", bounds: CGRect(x: 3012, y: 1294, width: 605, height: 1)),
        (role: "AXGroup", bounds: CGRect(x: 3012, y: 1295, width: 605, height: 352)),
    ]
    guard stageSplitGroupHasExpandedColumns(splitBounds: splitRect, children: tahoeOpenChildren) == true,
          stageSplitGroupHasExpandedColumns(splitBounds: splitRect, children: tahoeClosedChildren) == false,
          stageSplitGroupHasExpandedColumns(splitBounds: splitRect, children: appKitOpenChildren) == true,
          stageSplitGroupHasExpandedColumns(splitBounds: splitRect, children: topBottomSplitChildren) == false else {
        fputs("split column classifier failed\n", stderr)
        return 21
    }

    // 15. ADR-0148 compositor transient popup overhang union (`SBC-01`..`SBC-06`):
    // Virtual display on right of 1920x1080 physical monitor: bounds = [1920..4480, 0..2560], usable = [1920..4480, 30..2528].
    guard let rightStageArea = StageDisplayArea(
        bounds: CGRect(x: 1920, y: 0, width: 2560, height: 2560),
        local: CGRect(x: 0, y: 30, width: 2560, height: 2498)
    ) else {
        fputs("rightStageArea init failed\n", stderr)
        return 22
    }
    let stagedBrowserFrame = stageFitPortraitWideAwareFrame(
        viewport: phonePort,
        in: rightStageArea.usable,
        after: StageWindowGeometry(frame: CGRect(x: 3980, y: 30, width: 500, height: 937))
    )
    guard stagedBrowserFrame == CGRect(x: 3980, y: 30, width: 500, height: 1084) else {
        fputs("stagedBrowserFrame top-right anchor failed: \(stagedBrowserFrame)\n", stderr)
        return 23
    }
    func makeCgRow(id: UInt32, pid: Int32, layer: Int, rect: CGRect, alpha: Double = 1.0) -> [String: Any] {
        [
            kCGWindowNumber as String: id,
            kCGWindowOwnerPID as String: pid,
            kCGWindowLayer as String: layer,
            kCGWindowAlpha as String: alpha,
            kCGWindowBounds as String: [
                "X": rect.minX,
                "Y": rect.minY,
                "Width": rect.width,
                "Height": rect.height,
            ],
        ]
    }
    let primaryRow = makeCgRow(id: 23418, pid: 47282, layer: 0, rect: stagedBrowserFrame)
    let menuBarBackdropRow = makeCgRow(id: 9001, pid: 47282, layer: 24, rect: CGRect(x: 1920, y: 0, width: 2560, height: 30))
    let inwardLevel1MenuRow = makeCgRow(id: 9002, pid: 47282, layer: 101, rect: CGRect(x: 4177, y: 74, width: 280, height: 460))
    let parkedBottomLeftRow = makeCgRow(id: 9003, pid: 47282, layer: 0, rect: CGRect(x: 1936, y: 2512, width: 500, height: 1084))
    let backgroundBelowPrimaryRow = makeCgRow(id: 9004, pid: 47282, layer: 0, rect: CGRect(x: 3600, y: 80, width: 800, height: 900))
    let physicalMonitorNeighborRow = makeCgRow(id: 9005, pid: 47282, layer: 101, rect: CGRect(x: 1620, y: 120, width: 320, height: 420))

    // SBC-02 & SBC-06: Inward-flipped Level-1 menu + menu-bar strip + parked window + background window + physical neighbor => nil (0px jitter!)
    let noOverhangUnion = stageComputeTransientPopupUnionFromRows(
        [
            menuBarBackdropRow,
            inwardLevel1MenuRow,
            parkedBottomLeftRow,
            physicalMonitorNeighborRow,
            primaryRow,
            backgroundBelowPrimaryRow,
        ],
        primaryWindowId: 23418,
        primaryPid: 47282,
        primaryFrame: stagedBrowserFrame,
        area: rightStageArea,
        ownPid: 99999
    )
    guard noOverhangUnion == nil else {
        fputs("SBC-02 zero-jitter inward menu invariant failed: \(String(describing: noOverhangUnion))\n", stderr)
        return 24
    }

    // SBC-01: Level-2 cascading History submenu overhanging left (`3857..4177`, 123pt left of `3980..4480`) => captured cleanly!
    let cascadingHistorySubmenuRow = makeCgRow(
        id: 9006,
        pid: 47282,
        layer: 101,
        rect: CGRect(x: 3857, y: 136, width: 320, height: 520)
    )
    let cascadingUnion = stageComputeTransientPopupUnionFromRows(
        [
            menuBarBackdropRow,
            cascadingHistorySubmenuRow,
            inwardLevel1MenuRow,
            primaryRow,
            backgroundBelowPrimaryRow,
        ],
        primaryWindowId: 23418,
        primaryPid: 47282,
        primaryFrame: stagedBrowserFrame,
        area: rightStageArea,
        ownPid: 99999
    )
    guard let cascadingUnion,
          let expandedLocalCrop = rightStageArea.clampedLocalCrop(stagedBrowserFrame.union(cascadingUnion)),
          expandedLocalCrop == CGRect(x: 1937, y: 30, width: 623, height: 1084) else {
        fputs("SBC-01 cascading submenu overhang union failed: \(String(describing: cascadingUnion))\n", stderr)
        return 25
    }

    // 16. Capability-probed dormant lazy AX viewport classifier, ledger codec & bogus caret filter:
    let ownProcId = StageProcessIdentity.of(getpid())
    let sampleEntry = StageAxSessionManager.ActiveEntry(
        identity: StageProcessIdentity(pid: 47282, startSec: 1_735_400_000, startUsec: 123_456),
        mode: .enhancedUI,
        activatedAtMs: 1_000,
        warmupReadyAtMs: 3_220
    )
    let encodedLedger = StageAxSessionManager.encodeLedgerRows([sampleEntry])
    let decodedLedger = encodedLedger.map(StageAxSessionManager.decodeLedgerRows) ?? []
    let envRect = CGRect(x: 4064, y: 901, width: 330, height: 26)
    let validMarkerCaret = CGRect(x: 4066, y: 901, width: 2, height: 26)
    let bogusBlinkZeroCaret = CGRect(x: 0, y: 1080, width: 0, height: 0)
    let bogusOffMonitorCaret = CGRect(x: 0, y: 1080, width: 2, height: 18)
    guard ownProcId != nil,
          ownProcId == StageProcessIdentity.of(getpid()),
          decodedLedger.count == 1,
          decodedLedger[0].identity == sampleEntry.identity,
          decodedLedger[0].mode == .enhancedUI,
          stageIsDormantLazyViewportCandidate(
              role: "AXScrollArea",
              bounds: CGRect(x: 3980, y: 117, width: 500, height: 850),
              childCount: 0,
              hasLargeInteriorChild: false
          ) == true,
          stageIsDormantLazyViewportCandidate(
              role: "AXWindow",
              bounds: CGRect(x: 3980, y: 30, width: 500, height: 937),
              childCount: 3,
              hasLargeInteriorChild: false
          ) == true,
          stageIsDormantLazyViewportCandidate(
              role: "AXGroup",
              bounds: CGRect(x: 0, y: 0, width: 4480, height: 2560),
              childCount: 118,
              hasLargeInteriorChild: true
          ) == false,
          stageIsDormantLazyViewportCandidate(
              role: "AXButton",
              bounds: CGRect(x: 3986, y: 76, width: 34, height: 34),
              childCount: 0,
              hasLargeInteriorChild: false
          ) == false,
          stageIsPlausibleCaretRect(validMarkerCaret, within: envRect) == true,
          stageIsPlausibleCaretRect(bogusBlinkZeroCaret, within: envRect) == false,
          stageIsPlausibleCaretRect(bogusOffMonitorCaret, within: envRect) == false else {
        fputs("capability-probed AX session & caret plausibility self-test failed\n", stderr)
        return 26
    }

    // 17. Modifier keycode mapping & Stage physical cursor bezel-clamp / deep-warp restoration:
    let mainScreen = CGRect(x: 0, y: 0, width: 1920, height: 1080)
    let savedOnMain = CGPoint(x: 895.0, y: 409.0)
    let alreadyPhysical = stageResolvePhysicalCursorRestorePoint(
        livePoint: CGPoint(x: 640, y: 360),
        savedPhysicalPoint: savedOnMain,
        physicalDisplays: [mainScreen]
    )
    let rightEdgeOvershoot = stageResolvePhysicalCursorRestorePoint(
        livePoint: CGPoint(x: 1926, y: 530),
        savedPhysicalPoint: savedOnMain,
        physicalDisplays: [mainScreen]
    )
    let deepStageParked = stageResolvePhysicalCursorRestorePoint(
        livePoint: CGPoint(x: 3324, y: 125),
        savedPhysicalPoint: savedOnMain,
        physicalDisplays: [mainScreen]
    )
    let fallbackNoSaved = stageResolvePhysicalCursorRestorePoint(
        livePoint: CGPoint(x: 3324, y: 1820),
        savedPhysicalPoint: nil,
        physicalDisplays: [mainScreen]
    )
    guard orbisModifierFlag(forKeyCode: 55) == .maskCommand,
          orbisModifierFlag(forKeyCode: 54) == .maskCommand,
          orbisModifierFlag(forKeyCode: 56) == .maskShift,
          orbisModifierFlag(forKeyCode: 58) == .maskAlternate,
          orbisModifierFlag(forKeyCode: 59) == .maskControl,
          orbisModifierFlag(forKeyCode: 9) == nil,
          alreadyPhysical == CGPoint(x: 640, y: 360),
          rightEdgeOvershoot == CGPoint(x: 1918, y: 530),
          deepStageParked == savedOnMain,
          fallbackNoSaved == CGPoint(x: 960, y: 540) else {
        fputs("modifier mapping & physical cursor restoration self-test failed\n", stderr)
        return 27
    }

    // 18. Minimized AppKit `AXDialog` standard window classifier (e.g. minimized Terminal.app) & modalParentStack drain:
    guard stageIsMinimizedStandardWindowAttributes(
              role: "AXWindow",
              subrole: "AXDialog",
              identifier: "_NS:136",
              isMinimized: true,
              isModal: false,
              hasMinimizeOrFullScreenButton: true
          ) == true,
          stageIsMinimizedStandardWindowAttributes(
              role: "AXWindow",
              subrole: "AXDialog",
              identifier: "open-panel",
              isMinimized: true,
              isModal: false,
              hasMinimizeOrFullScreenButton: true
          ) == false,
          stageIsMinimizedStandardWindowAttributes(
              role: "AXWindow",
              subrole: "AXDialog",
              identifier: "_NS:136",
              isMinimized: true,
              isModal: true,
              hasMinimizeOrFullScreenButton: true
          ) == false,
          stageIsMinimizedStandardWindowAttributes(
              role: "AXWindow",
              subrole: "AXDialog",
              identifier: "_NS:136",
              isMinimized: false,
              isModal: false,
              hasMinimizeOrFullScreenButton: true
          ) == false else {
        fputs("minimized standard window classifier self-test failed\n", stderr)
        return 28
    }
    StageRuntime.shared.clearModalParentStack()
    StageRuntime.shared.pushModalParent(
        StageModalParentEntry(windowId: 46540, pid: 42272, appName: "Blender", bundleId: "org.blenderfoundation.blender")
    )
    StageRuntime.shared.pushModalParent(
        StageModalParentEntry(windowId: 46544, pid: 42272, appName: "Blender", bundleId: "org.blenderfoundation.blender")
    )
    StageRuntime.shared.pushModalParent(
        StageModalParentEntry(windowId: 46547, pid: 42272, appName: "Blender", bundleId: "org.blenderfoundation.blender")
    )
    let skippedWhenJumpingToRoot = StageRuntime.shared.consumeModalParentsUpTo(windowId: 46540)
    guard skippedWhenJumpingToRoot.map(\.windowId) == [46544, 46547],
          !StageRuntime.shared.containsModalParent(windowId: 46540),
          !StageRuntime.shared.containsModalParent(windowId: 46544) else {
        fputs("modalParentStack skip-restore self-test failed\n", stderr)
        return 29
    }
    var evictedIds: [CGWindowID] = []
    for wid in CGWindowID(50001)...CGWindowID(50018) {
        if let evicted = StageRuntime.shared.pushModalParent(
            StageModalParentEntry(windowId: wid, pid: 42272, appName: "Terminal", bundleId: "com.apple.Terminal")
        ) {
            evictedIds.append(evicted.windowId)
        }
    }
    let drainedParents = StageRuntime.shared.drainModalParents()
    guard evictedIds == [50001, 50002],
          drainedParents.count == 16,
          drainedParents.first?.windowId == 50003,
          drainedParents.last?.windowId == 50018 else {
        fputs("modalParentStack drain/evict self-test failed\n", stderr)
        return 29
    }

    // App bundle eligibility & open_app resolution hierarchy self-tests (FinderSync .appex / .xpc hijack prevention)
    guard StageLauncher.isLaunchableAppBundlePath("/Applications/Gemini.app") == true,
          StageLauncher.isLaunchableAppBundlePath("/Applications/Gemini.app/") == true,
          StageLauncher.isLaunchableAppBundlePath("/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app") == true,
          StageLauncher.isLaunchableAppBundlePath("/Applications/Gemini.app/Contents/PlugIns/FinderSyncExtension.appex") == false,
          StageLauncher.isLaunchableAppBundlePath("/System/Library/PrivateFrameworks/WorkflowKit.framework/XPCServices/ShortcutsViewService.xpc") == false,
          StageLauncher.isLaunchableAppBundlePath("/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/159/Helpers/Google Chrome Helper.app") == false else {
        fputs("isLaunchableAppBundlePath self-test failed\n", stderr)
        return 30
    }

    let mockExistingPaths: Set<String> = [
        "/Applications/Gemini.app",
        "/Applications/Gemini.app/Contents/PlugIns/FinderSyncExtension.appex",
        "/System/Applications/Shortcuts.app",
        "/System/Library/PrivateFrameworks/WorkflowKit.framework/XPCServices/ShortcutsViewService.xpc",
        "/Volumes/CustomDisk/MyTray.app",
        "/Volumes/OtherVendor/Gemini.app",
    ]
    let mockRunning: [StageWindowManager.RunningAppResolutionCandidate] = [
        .init(
            pid: 1311,
            bundleId: "com.google.GeminiMacOS.FinderSync",
            localizedName: "Gemini",
            bundlePath: "/Applications/Gemini.app/Contents/PlugIns/FinderSyncExtension.appex",
            isLaunchableUserApp: false,
            isSystemDaemonOrHelper: false
        ),
        .init(
            pid: 8487,
            bundleId: "com.apple.WorkflowKit.ShortcutsViewService",
            localizedName: "快捷指令",
            bundlePath: "/System/Library/PrivateFrameworks/WorkflowKit.framework/XPCServices/ShortcutsViewService.xpc",
            isLaunchableUserApp: false,
            isSystemDaemonOrHelper: true
        ),
        .init(
            pid: 2468,
            bundleId: "com.example.mytray",
            localizedName: "MyTray",
            bundlePath: "/Volumes/CustomDisk/MyTray.app",
            isLaunchableUserApp: true,
            isSystemDaemonOrHelper: false
        ),
        .init(
            pid: 9753,
            bundleId: "com.othervendor.gemini",
            localizedName: "Gemini",
            bundlePath: "/Volumes/OtherVendor/Gemini.app",
            isLaunchableUserApp: true,
            isSystemDaemonOrHelper: false
        ),
    ]
    func runMockResolve(bundleId: String?, appName: String?, pid: pid_t? = nil) -> String? {
        StageWindowManager.selectResolvedAppPath(
            bundleId: bundleId,
            appName: appName,
            pid: pid,
            runningApps: mockRunning,
            pathExists: { mockExistingPaths.contains($0) },
            lookupBundleIdPath: { bid in
                if bid.caseInsensitiveCompare("com.google.GeminiMacOS") == .orderedSame {
                    return "/Applications/Gemini.app"
                }
                if bid.caseInsensitiveCompare("com.apple.shortcuts") == .orderedSame {
                    return "/System/Applications/Shortcuts.app"
                }
                return nil
            },
            scanBundleIdPath: { _ in nil },
            directAppNamePath: { name, allowBid in
                if name.caseInsensitiveCompare("Gemini") == .orderedSame && allowBid("com.google.GeminiMacOS") {
                    return "/Applications/Gemini.app"
                }
                if name.caseInsensitiveCompare("快捷指令") == .orderedSame && allowBid("com.apple.shortcuts") {
                    return "/System/Applications/Shortcuts.app"
                }
                return nil
            }
        )
    }
    guard runMockResolve(bundleId: "com.google.GeminiMacOS", appName: "Gemini") == "/Applications/Gemini.app",
          runMockResolve(bundleId: "com.google.GeminiMacOS", appName: "Gemini", pid: 1311) == "/Applications/Gemini.app",
          runMockResolve(bundleId: "com.apple.shortcuts", appName: "快捷指令") == "/System/Applications/Shortcuts.app",
          runMockResolve(bundleId: nil, appName: "快捷指令") == "/System/Applications/Shortcuts.app",
          runMockResolve(bundleId: "com.example.mytray", appName: "MyTray") == "/Volumes/CustomDisk/MyTray.app",
          runMockResolve(bundleId: "com.missing.gemini", appName: "Gemini") == nil,
          StageWindowManager.runningAppMatchesResolvedTarget(
              resolvedBundleId: "/Volumes/CustomDisk/NoBid.app",
              targetBundlePath: "/Volumes/CustomDisk/NoBid.app",
              runningBundleId: nil,
              runningBundlePath: "/Volumes/CustomDisk/NoBid.app/"
          ) == true,
          StageWindowManager.runningAppMatchesResolvedTarget(
              resolvedBundleId: "com.google.GeminiMacOS",
              targetBundlePath: "/Applications/Gemini.app",
              runningBundleId: "com.google.GeminiMacOS.FinderSync",
              runningBundlePath: "/Applications/Gemini.app/Contents/PlugIns/FinderSyncExtension.appex"
          ) == false else {
        fputs("selectResolvedAppPath hierarchy & .appex guard self-test failed\n", stderr)
        return 31
    }

    print(#"{"ok":true,"platform":"darwin","test":"stage-core","portrait":[720,1600],"wide1000":[1000,2222],"landscape":[1600,720]}"#)
    return 0
}
