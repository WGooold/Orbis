import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

// MARK: - Capability-Probed Scoped AX Tree Session Manager (Zero Bundle-ID Whitelists)

struct StageProcessIdentity: Equatable, Sendable {
    let pid: pid_t
    let startSec: Int
    let startUsec: Int

    static func of(_ pid: pid_t) -> StageProcessIdentity? {
        guard pid > 0 else { return nil }
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0,
              size >= MemoryLayout<kinfo_proc>.stride,
              info.kp_proc.p_pid == pid else {
            return nil
        }
        return StageProcessIdentity(
            pid: pid,
            startSec: Int(info.kp_proc.p_un.__p_starttime.tv_sec),
            startUsec: Int(info.kp_proc.p_un.__p_starttime.tv_usec)
        )
    }
}

enum StageAxActivationMode: Int, Sendable {
    case manual = 1
    case enhancedUI = 2

    var attributeName: CFString {
        switch self {
        case .manual:
            return "AXManualAccessibility" as CFString
        case .enhancedUI:
            return "AXEnhancedUserInterface" as CFString
        }
    }

    var warmupDurationMs: UInt64 {
        switch self {
        case .manual:
            return 160
        case .enhancedUI:
            // Chromium schedules `enableScreenReaderCompleteMode` after a 2.0s anti-window-manager guard.
            return 2_220
        }
    }
}

func stageAxIsAttributeSettable(_ element: AXUIElement, _ attribute: CFString) -> Bool {
    var settable: DarwinBoolean = false
    let err = AXUIElementIsAttributeSettable(element, attribute, &settable)
    return err == .success && settable.boolValue
}

func stageAxChildCount(_ element: AXUIElement) -> Int {
    var count: CFIndex = 0
    let err = AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count)
    if err == .success && count >= 0 {
        return Int(count)
    }
    return axCopyChildren(element).count
}

/// Pure structural classifier for a dormant multi-process/cross-platform viewport container
/// (e.g. Chromium `RenderWidgetHostViewCocoa` `AXScrollArea` with 0 children, or Gecko `AXWindow`
/// exposing only tiny titlebar traffic-light buttons before lazy AX activation).
func stageIsDormantLazyViewportCandidate(
    role: String,
    bounds: CGRect,
    childCount: Int,
    hasLargeInteriorChild: Bool
) -> Bool {
    guard bounds.width.isFinite,
          bounds.height.isFinite,
          bounds.width >= 120.0,
          bounds.height >= 120.0 else {
        return false
    }
    switch role {
    case "AXScrollArea", "AXWebArea", "AXUnknown", "AXGroup":
        return childCount == 0
    case "AXWindow":
        return bounds.width >= 200.0 && bounds.height >= 200.0 && childCount <= 6 && !hasLargeInteriorChild
    default:
        return false
    }
}

func stageIsPlausibleCaretRect(_ caret: CGRect, within container: CGRect?) -> Bool {
    guard caret.origin.x.isFinite,
          caret.origin.y.isFinite,
          caret.width.isFinite,
          caret.height.isFinite,
          (caret.width > 0 || caret.height > 0) else {
        return false
    }
    // Reject bogus unimplemented `CFRange` bounds (such as Blink's `(0, screenHeight, 0, 0)` on `contenteditable`).
    if let env = container,
       env.origin.x.isFinite,
       env.origin.y.isFinite,
       env.width.isFinite,
       env.height.isFinite,
       env.width > 16.0,
       env.height > 16.0 {
        return env.insetBy(dx: -180.0, dy: -180.0).intersects(caret)
    }
    return true
}

func isAxElementOrAncestorSecure(_ elem: AXUIElement, maxHops: Int = 3) -> (secure: Bool, element: AXUIElement) {
    var cur = elem
    for hop in 0...max(0, maxHops) {
        AXUIElementSetMessagingTimeout(cur, 0.03)
        if isAxElementSecure(cur) {
            return (true, cur)
        }
        if hop == maxHops { break }
        guard let parent = stageAXElement(cur, kAXParentAttribute as String),
              !CFEqual(parent, cur) else {
            break
        }
        let parentRole = stageAXRole(parent)
        if parentRole == "AXWebArea" || parentRole == "AXWindow" || parentRole == "AXApplication" {
            break
        }
        cur = parent
    }
    return (false, elem)
}

func stageIsWebDomAxElement(_ elem: AXUIElement) -> Bool {
    var domRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(elem, "AXDOMIdentifier" as CFString, &domRef) == .success {
        return true
    }
    if stageAXElement(elem, "AXEditableAncestor") != nil ||
       stageAXElement(elem, "AXHighestEditableAncestor") != nil {
        return true
    }
    var cur = elem
    for _ in 0..<6 {
        let role = stageAXRole(cur)
        if role == "AXWebArea" {
            return true
        }
        if role == "AXWindow" || role == "AXApplication" {
            return false
        }
        guard let parent = stageAXElement(cur, kAXParentAttribute as String),
              !CFEqual(parent, cur) else {
            break
        }
        AXUIElementSetMessagingTimeout(parent, 0.03)
        cur = parent
    }
    return false
}

/// Unwraps container-level focus (`AXWebArea` / nested `<iframe>` `AXWebArea`s) to the active leaf element
/// via inner `kAXFocusedUIElementAttribute` or the start of `AXSelectedTextMarkerRange`.
func stageUnwrapFocusedLeafElement(
    from appAx: AXUIElement,
    windowFallback: AXUIElement? = nil
) -> AXUIElement? {
    var rootFocused = stageAXElement(appAx, kAXFocusedUIElementAttribute as String)
    if rootFocused == nil, let win = windowFallback {
        rootFocused = stageAXElement(win, kAXFocusedUIElementAttribute as String)
    }
    guard let top = rootFocused else { return nil }
    AXUIElementSetMessagingTimeout(top, 0.04)
    guard stageAXRole(top) == "AXWebArea" else { return top }

    var area = top
    for _ in 0..<4 {
        if let inner = stageAXElement(area, kAXFocusedUIElementAttribute as String),
           !CFEqual(inner, area) {
            AXUIElementSetMessagingTimeout(inner, 0.04)
            if stageAXRole(inner) != "AXWebArea" {
                return inner
            }
            area = inner
            continue
        }
        var markerRangeRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(area, "AXSelectedTextMarkerRange" as CFString, &markerRangeRef) == .success,
           let mr = markerRangeRef,
           CFGetTypeID(mr) == AXTextMarkerRangeGetTypeID() {
            let startMarker = AXTextMarkerRangeCopyStartMarker(mr as! AXTextMarkerRange)
            var caretElemRef: CFTypeRef?
            if AXUIElementCopyParameterizedAttributeValue(
                area,
                "AXUIElementForTextMarker" as CFString,
                startMarker,
                &caretElemRef
            ) == .success,
               let ce = caretElemRef,
               CFGetTypeID(ce) == AXUIElementGetTypeID() {
                let caretElem = ce as! AXUIElement
                if !CFEqual(caretElem, area) {
                    AXUIElementSetMessagingTimeout(caretElem, 0.04)
                    if stageAXRole(caretElem) != "AXWebArea" {
                        return caretElem
                    }
                    area = caretElem
                    continue
                }
            }
        }
        break
    }
    return area
}

final class StageAxSessionManager: @unchecked Sendable {
    static let shared = StageAxSessionManager()

    struct ActiveEntry: Sendable {
        let identity: StageProcessIdentity
        let mode: StageAxActivationMode
        let activatedAtMs: UInt64
        let warmupReadyAtMs: UInt64
    }

    private let lock = NSLock()
    private var activeByPid: [pid_t: ActiveEntry] = [:]
    private let ledgerUrl: URL = {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home.appendingPathComponent(".orbis/tmp/stage-ax-sessions.json")
    }()

    static func encodeLedgerRows(_ entries: [ActiveEntry]) -> Data? {
        let rows: [[Int]] = entries.map { e in
            [Int(e.identity.pid), e.identity.startSec, e.identity.startUsec, e.mode.rawValue]
        }
        return try? JSONEncoder().encode(rows)
    }

    static func decodeLedgerRows(_ data: Data) -> [(identity: StageProcessIdentity, mode: StageAxActivationMode)] {
        guard let rows = try? JSONDecoder().decode([[Int]].self, from: data) else { return [] }
        return rows.compactMap { r in
            guard r.count == 4,
                  let mode = StageAxActivationMode(rawValue: r[3]) else {
                return nil
            }
            let id = StageProcessIdentity(
                pid: pid_t(truncatingIfNeeded: r[0]),
                startSec: r[1],
                startUsec: r[2]
            )
            return (id, mode)
        }
    }

    private func persistLedgerLocked() {
        let snapshot = Array(activeByPid.values)
        let url = ledgerUrl
        if snapshot.isEmpty {
            try? FileManager.default.removeItem(at: url)
            return
        }
        guard let data = Self.encodeLedgerRows(snapshot) else { return }
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
    }

    func restoreAfterCrash() {
        lock.lock()
        let url = ledgerUrl
        guard let data = try? Data(contentsOf: url) else {
            lock.unlock()
            return
        }
        let decoded = Self.decodeLedgerRows(data)
        try? FileManager.default.removeItem(at: url)
        lock.unlock()

        for item in decoded {
            guard StageProcessIdentity.of(item.identity.pid) == item.identity else { continue }
            let app = AXUIElementCreateApplication(item.identity.pid)
            AXUIElementSetMessagingTimeout(app, 0.06)
            _ = AXUIElementSetAttributeValue(app, item.mode.attributeName, kCFBooleanFalse)
        }
    }

    func retainOnly(pid: pid_t?) {
        lock.lock()
        var toRelease: [ActiveEntry] = []
        for (trackedPid, entry) in activeByPid {
            let keep = (pid != nil && trackedPid == pid && StageProcessIdentity.of(trackedPid) == entry.identity)
            if !keep {
                toRelease.append(entry)
                activeByPid.removeValue(forKey: trackedPid)
            }
        }
        if !toRelease.isEmpty {
            persistLedgerLocked()
        }
        lock.unlock()

        for entry in toRelease {
            guard StageProcessIdentity.of(entry.identity.pid) == entry.identity else { continue }
            let app = AXUIElementCreateApplication(entry.identity.pid)
            AXUIElementSetMessagingTimeout(app, 0.06)
            _ = AXUIElementSetAttributeValue(app, entry.mode.attributeName, kCFBooleanFalse)
        }
    }

    func releaseAll() {
        retainOnly(pid: nil)
    }

    func warmupReadyAtMs(for pid: pid_t) -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = activeByPid[pid],
              StageProcessIdentity.of(pid) == entry.identity else {
            return 0
        }
        return entry.warmupReadyAtMs
    }

    private func inspectHitForDormantViewport(appAx: AXUIElement, point: CGPoint) -> Bool {
        var hitRef: AXUIElement?
        guard AXUIElementCopyElementAtPosition(appAx, Float(point.x), Float(point.y), &hitRef) == .success,
              let hit = hitRef else {
            return false
        }
        AXUIElementSetMessagingTimeout(hit, 0.03)
        let role = stageAXRole(hit)
        guard let bounds = axCopyBounds(hit) else { return false }
        let count = stageAxChildCount(hit)
        var hasLargeChild = false
        if role == "AXWindow" && count > 0 && count <= 6 {
            for child in axCopyChildren(hit).prefix(6) {
                AXUIElementSetMessagingTimeout(child, 0.02)
                if let cb = axCopyBounds(child), cb.width >= 80.0 && cb.height >= 80.0 {
                    hasLargeChild = true
                    break
                }
            }
        }
        return stageIsDormantLazyViewportCandidate(
            role: role,
            bounds: bounds,
            childCount: count,
            hasLargeInteriorChild: hasLargeChild
        )
    }

    private func windowHasDormantLazyAxSubtree(
        appAx: AXUIElement,
        pid: pid_t,
        windowId: CGWindowID?,
        probePoint: CGPoint?
    ) -> Bool {
        if let pt = probePoint, inspectHitForDormantViewport(appAx: appAx, point: pt) {
            return true
        }
        var winFrame: CGRect? = nil
        if let wid = windowId, wid != kCGNullWindowID {
            let identity = StageWindowIdentity(id: wid, pid: pid)
            winFrame = identity.resolve().flatMap(axCopyBounds) ?? identity.frame()
        }
        if winFrame == nil, let fw = stageAXElement(appAx, kAXFocusedWindowAttribute as String) {
            winFrame = axCopyBounds(fw)
        }
        guard let frame = winFrame, frame.width >= 160.0, frame.height >= 160.0 else {
            return false
        }
        let sampleYs: [CGFloat] = [
            frame.minY + frame.height * 0.48,
            frame.minY + frame.height * 0.66,
            frame.minY + frame.height * 0.82,
        ]
        let midX = frame.midX
        for sy in sampleYs {
            if inspectHitForDormantViewport(appAx: appAx, point: CGPoint(x: midX, y: sy)) {
                return true
            }
        }
        return false
    }

    /// Negotiates on-demand accessibility tree activation for `pid` without app/bundle-ID whitelists.
    /// Returns `(newlyActivated, warmupReadyAtMs)`.
    @discardableResult
    func ensureSessionForTarget(
        pid: pid_t,
        windowId: CGWindowID?,
        probePoint: CGPoint? = nil
    ) -> (newlyActivated: Bool, warmupReadyAtMs: UInt64) {
        guard AXIsProcessTrusted(),
              pid > 0,
              pid != getpid(),
              let identity = StageProcessIdentity.of(pid) else {
            return (false, 0)
        }

        lock.lock()
        if let existing = activeByPid[pid] {
            if existing.identity == identity {
                let ready = existing.warmupReadyAtMs
                lock.unlock()
                return (false, ready)
            }
            activeByPid.removeValue(forKey: pid)
            persistLedgerLocked()
        }
        lock.unlock()

        let appAx = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appAx, 0.06)

        // Tier 1: `AXManualAccessibility` (Electron-family engines: lightweight, zero AppKit window side effects).
        let manualAttr = StageAxActivationMode.manual.attributeName
        if stageAxIsAttributeSettable(appAx, manualAttr) {
            if axCopyBool(appAx, "AXManualAccessibility") == true {
                return (false, 0)
            }
            if AXUIElementSetAttributeValue(appAx, manualAttr, kCFBooleanTrue) == .success {
                let now = monotonicMillis()
                let entry = ActiveEntry(
                    identity: identity,
                    mode: .manual,
                    activatedAtMs: now,
                    warmupReadyAtMs: now + StageAxActivationMode.manual.warmupDurationMs
                )
                lock.lock()
                activeByPid[pid] = entry
                persistLedgerLocked()
                lock.unlock()
                return (true, entry.warmupReadyAtMs)
            }
            return (false, 0)
        }

        // Tier 2: `AXEnhancedUserInterface` — enabled ONLY when structural probing confirms an unpopulated
        // lazy viewport container (so native AppKit apps with populated AX trees are never touched).
        let enhancedAttr = StageAxActivationMode.enhancedUI.attributeName
        guard stageAxIsAttributeSettable(appAx, enhancedAttr),
              axCopyBool(appAx, "AXEnhancedUserInterface") != true,
              windowHasDormantLazyAxSubtree(
                  appAx: appAx,
                  pid: pid,
                  windowId: windowId,
                  probePoint: probePoint
              ) else {
            return (false, 0)
        }

        let setErr = AXUIElementSetAttributeValue(appAx, enhancedAttr, kCFBooleanTrue)
        // `BrowserCrApplication` increments `_AXEnhancedUserInterfaceRequests` and schedules complete-mode
        // before `[super accessibilitySetValue:forAttribute:]` on `NSApplication` returns `.notImplemented` (-25208).
        guard setErr == .success || setErr == .notImplemented else {
            return (false, 0)
        }
        let now = monotonicMillis()
        let entry = ActiveEntry(
            identity: identity,
            mode: .enhancedUI,
            activatedAtMs: now,
            warmupReadyAtMs: now + StageAxActivationMode.enhancedUI.warmupDurationMs
        )
        lock.lock()
        activeByPid[pid] = entry
        persistLedgerLocked()
        lock.unlock()
        return (true, entry.warmupReadyAtMs)
    }
}

// MARK: - Event-Driven Stage Observer (NSWorkspace + AXObserver, Zero Polling)

private func stageAxObserverTrampoline(
    _ observer: AXObserver,
    _ element: AXUIElement,
    _ notification: CFString,
    _ refcon: UnsafeMutableRawPointer?
) {
    guard let refcon else { return }
    let owner = Unmanaged<StageObserver>.fromOpaque(refcon).takeUnretainedValue()
    owner.handleAxNotification(element: element, notification: notification as String)
}

final class StageObserver: @unchecked Sendable {
    private let writer: PacketWriter
    private let stream: StreamController
    private let stageQueue: DispatchQueue
    private let observerQueue = DispatchQueue(label: "com.orbis.desktop.stage.observer", qos: .userInitiated)

    private static let appNotificationNames: [String] = [
        kAXFocusedWindowChangedNotification as String,
        kAXMainWindowChangedNotification as String,
        kAXWindowCreatedNotification as String,
        kAXSheetCreatedNotification as String,
        kAXMenuOpenedNotification as String,
        kAXMenuClosedNotification as String,
        kAXFocusedUIElementChangedNotification as String,
        kAXSelectedTextChangedNotification as String,
        kAXValueChangedNotification as String,
        kAXLayoutChangedNotification as String,
    ]

    private static let windowNotificationNames: [String] = [
        kAXUIElementDestroyedNotification as String,
        kAXMovedNotification as String,
        kAXResizedNotification as String,
        kAXTitleChangedNotification as String,
        kAXLayoutChangedNotification as String,
    ]

    private let stateLock = NSLock()
    private var observedPid: pid_t = 0
    private var observedWindowId: CGWindowID = kCGNullWindowID
    private var axObserver: AXObserver? = nil
    private var axAppElement: AXUIElement? = nil
    private var axWindowElement: AXUIElement? = nil
    private var axSheetElement: AXUIElement? = nil
    private var axFocusedTextElement: AXUIElement? = nil
    private var workspaceObservers: [NSObjectProtocol] = []
    private var emittedClosedWindowId: CGWindowID = kCGNullWindowID
    private var lastTextFocusSignature: String = ""
    private var knownSameAppWindowIds: Set<CGWindowID> = []
    private var recentlyCreatedWindowTimestamps: [CGWindowID: UInt64] = [:]
    private var cachedPtyCheckPid: pid_t = 0
    private var cachedPtyCheckAtMs: UInt64 = 0
    private var cachedPtyCheckResult: Bool = false

    private struct PendingTapTransaction {
        let seq: UInt64
        let clickPoint: CGPoint
        let startedAtMs: UInt64
        var expiresAtMs: UInt64
        var resolvedPositive: Bool
    }

    private var layoutDebounceWork: DispatchWorkItem? = nil
    private var splitCollapseDebounceWork: DispatchWorkItem? = nil
    private var textDebounceWork: DispatchWorkItem? = nil
    private var postTapFocusWork: DispatchWorkItem? = nil
    private var postTapFollowUpWork: DispatchWorkItem? = nil
    private var postTapWarmupWork: DispatchWorkItem? = nil
    private var axSessionWarmupRefreshWork: DispatchWorkItem? = nil
    private var nextTapTransactionSeq: UInt64 = 0
    private var pendingTapTransaction: PendingTapTransaction? = nil
    private var documentDebounceWork: DispatchWorkItem? = nil
    private var postInteractionOverhang65Work: DispatchWorkItem? = nil
    private var postInteractionOverhang220Work: DispatchWorkItem? = nil
    private var pointerHoverOverhangWork: DispatchWorkItem? = nil
    private var postInteractionFastWork: DispatchWorkItem? = nil
    private var postInteractionSlowWork: DispatchWorkItem? = nil
    private var postInteractionSettleWork: DispatchWorkItem? = nil
    private var windowCreatedFastWork: DispatchWorkItem? = nil
    private var windowCreatedMidWork: DispatchWorkItem? = nil
    private var windowCreatedSlowWork: DispatchWorkItem? = nil
    private var postPlacementFastWork: DispatchWorkItem? = nil
    private var postPlacementSlowWork: DispatchWorkItem? = nil

    init(writer: PacketWriter, stream: StreamController, stageQueue: DispatchQueue) {
        self.writer = writer
        self.stream = stream
        self.stageQueue = stageQueue
    }

    deinit {
        stop()
    }

    func observe(target: StageCaptureTarget) {
        let nextStagedPid: pid_t? = (target.mode == "stage" && target.displayID != nil) ? target.pid : nil
        stop(preservingAxSessionForPid: nextStagedPid)
        guard target.mode == "stage", target.displayID != nil else { return }

        if let pid = target.pid, pid > 0 {
            seedKnownSameAppWindowIds(pid: pid, activeWindowId: target.windowID)
        }
        var warmupReadyAtMs: UInt64 = 0
        runOnMainSync {
            self.installWorkspaceObserversMain()
            if let pid = target.pid, pid > 0 {
                warmupReadyAtMs = self.installAxObserverMain(pid: pid, windowId: target.windowID)
            }
        }
        StageRuntime.shared.setRemoteInteractionHook { [weak self] in
            self?.schedulePostInteractionChecks()
        }
        StageRuntime.shared.setRemotePointerHoverHook { [weak self] in
            self?.schedulePointerHoverOverhangCheck()
        }
        // Emit initial text focus state once after attaching so soft keyboard avoidance is immediately accurate.
        scheduleTextFocusCheck()
        let now = monotonicMillis()
        if warmupReadyAtMs > now {
            let delayMs = Int(min(3_000, warmupReadyAtMs - now + 80))
            observerQueue.async { [weak self] in
                guard let self else { return }
                self.axSessionWarmupRefreshWork?.cancel()
                let work = DispatchWorkItem { [weak self] in
                    self?.inspectAndEmitTextFocus()
                }
                self.axSessionWarmupRefreshWork = work
                self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: work)
            }
        }
        if target.windowID != nil {
            schedulePostPlacementChecks()
        }
    }

    func stop(preservingAxSessionForPid: pid_t? = nil) {
        StageRuntime.shared.setRemoteInteractionHook(nil)
        StageRuntime.shared.setRemotePointerHoverHook(nil)
        observerQueue.sync {
            self.layoutDebounceWork?.cancel()
            self.layoutDebounceWork = nil
            self.splitCollapseDebounceWork?.cancel()
            self.splitCollapseDebounceWork = nil
            self.textDebounceWork?.cancel()
            self.textDebounceWork = nil
            self.postTapFocusWork?.cancel()
            self.postTapFocusWork = nil
            self.postTapFollowUpWork?.cancel()
            self.postTapFollowUpWork = nil
            self.postTapWarmupWork?.cancel()
            self.postTapWarmupWork = nil
            self.axSessionWarmupRefreshWork?.cancel()
            self.axSessionWarmupRefreshWork = nil
            self.pendingTapTransaction = nil
            self.documentDebounceWork?.cancel()
            self.documentDebounceWork = nil
            self.postInteractionOverhang65Work?.cancel()
            self.postInteractionOverhang65Work = nil
            self.postInteractionOverhang220Work?.cancel()
            self.postInteractionOverhang220Work = nil
            self.pointerHoverOverhangWork?.cancel()
            self.pointerHoverOverhangWork = nil
            self.postInteractionFastWork?.cancel()
            self.postInteractionFastWork = nil
            self.postInteractionSlowWork?.cancel()
            self.postInteractionSlowWork = nil
            self.postInteractionSettleWork?.cancel()
            self.postInteractionSettleWork = nil
            self.windowCreatedFastWork?.cancel()
            self.windowCreatedFastWork = nil
            self.windowCreatedMidWork?.cancel()
            self.windowCreatedMidWork = nil
            self.windowCreatedSlowWork?.cancel()
            self.windowCreatedSlowWork = nil
            self.postPlacementFastWork?.cancel()
            self.postPlacementFastWork = nil
            self.postPlacementSlowWork?.cancel()
            self.postPlacementSlowWork = nil
        }
        runOnMainSync {
            self.removeAxObserverMain()
            self.removeWorkspaceObserversMain()
        }
        StageAxSessionManager.shared.retainOnly(pid: preservingAxSessionForPid)
        stateLock.lock()
        observedPid = 0
        observedWindowId = kCGNullWindowID
        axFocusedTextElement = nil
        emittedClosedWindowId = kCGNullWindowID
        lastTextFocusSignature = ""
        knownSameAppWindowIds.removeAll()
        recentlyCreatedWindowTimestamps.removeAll()
        cachedPtyCheckPid = 0
        cachedPtyCheckAtMs = 0
        cachedPtyCheckResult = false
        stateLock.unlock()
    }

    private func seedKnownSameAppWindowIds(pid: pid_t, activeWindowId: CGWindowID?) {
        var initialIds = Set<CGWindowID>()
        if let activeWindowId, activeWindowId != kCGNullWindowID {
            initialIds.insert(activeWindowId)
        }
        if AXIsProcessTrusted() {
            let appAx = stageAXApplication(pid)
            for win in axCopyChildren(appAx, kAXWindowsAttribute as String).prefix(20) {
                AXUIElementSetMessagingTimeout(win, 0.03)
                if let wid = stageAXWindowID(win), wid != kCGNullWindowID {
                    initialIds.insert(wid)
                }
            }
        }
        stateLock.lock()
        knownSameAppWindowIds = initialIds
        recentlyCreatedWindowTimestamps.removeAll()
        stateLock.unlock()
    }

    private func recordRecentlyCreatedWindow(_ windowId: CGWindowID) {
        guard windowId != kCGNullWindowID else { return }
        let now = monotonicMillis()
        stateLock.lock()
        recentlyCreatedWindowTimestamps = recentlyCreatedWindowTimestamps.filter { entry in
            now >= entry.value && (now - entry.value) <= 10_000
        }
        recentlyCreatedWindowTimestamps[windowId] = now
        stateLock.unlock()
    }

    private func isRecentlyCreatedOrUnseenWindow(_ windowId: CGWindowID) -> Bool {
        guard windowId != kCGNullWindowID else { return false }
        let now = monotonicMillis()
        stateLock.lock()
        defer { stateLock.unlock() }
        if let createdAt = recentlyCreatedWindowTimestamps[windowId],
           now >= createdAt,
           (now - createdAt) <= 8_000 {
            return true
        }
        return !knownSameAppWindowIds.contains(windowId)
    }

    // MARK: - Main RunLoop Registrations

    private func installWorkspaceObserversMain() {
        let nc = NSWorkspace.shared.notificationCenter

        let activateObs = nc.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self,
                  let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                return
            }
            self.handleWorkspaceActivated(app: app)
        }

        let terminateObs = nc.addObserver(
            forName: NSWorkspace.didTerminateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self,
                  let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                return
            }
            self.handleWorkspaceTerminated(pid: app.processIdentifier)
        }

        let hideObs = nc.addObserver(
            forName: NSWorkspace.didHideApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self,
                  let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                return
            }
            self.handleWorkspaceHidden(pid: app.processIdentifier)
        }

        workspaceObservers = [activateObs, terminateObs, hideObs]
    }

    private func removeWorkspaceObserversMain() {
        let nc = NSWorkspace.shared.notificationCenter
        for obs in workspaceObservers {
            nc.removeObserver(obs)
        }
        workspaceObservers.removeAll()
    }

    @discardableResult
    private func installAxObserverMain(pid: pid_t, windowId: CGWindowID?) -> UInt64 {
        guard AXIsProcessTrusted() else { return 0 }

        let appElem = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElem, 0.08)
        let session = StageAxSessionManager.shared.ensureSessionForTarget(
            pid: pid,
            windowId: windowId
        )

        var obs: AXObserver?
        guard AXObserverCreate(pid, stageAxObserverTrampoline, &obs) == .success, let observer = obs else {
            return session.warmupReadyAtMs
        }

        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        for notif in Self.appNotificationNames {
            _ = AXObserverAddNotification(observer, appElem, notif as CFString, selfPtr)
        }

        var winElem: AXUIElement? = nil
        var sheetElem: AXUIElement? = nil
        if let wid = windowId, wid != kCGNullWindowID {
            let identity = StageWindowIdentity(id: wid, pid: pid)
            if let resolved = identity.resolve() {
                winElem = resolved
                for notif in Self.windowNotificationNames {
                    _ = AXObserverAddNotification(observer, resolved, notif as CFString, selfPtr)
                }
                if let existingSheet = stageFindAttachedSheet(window: resolved, pid: pid) {
                    sheetElem = existingSheet
                    for notif in Self.windowNotificationNames {
                        _ = AXObserverAddNotification(observer, existingSheet, notif as CFString, selfPtr)
                    }
                }
            }
        }

        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)

        stateLock.lock()
        self.observedPid = pid
        self.observedWindowId = windowId ?? kCGNullWindowID
        self.axObserver = observer
        self.axAppElement = appElem
        self.axWindowElement = winElem
        self.axSheetElement = sheetElem
        self.emittedClosedWindowId = kCGNullWindowID
        stateLock.unlock()
        return session.warmupReadyAtMs
    }

    private func attachSheetObserverMain(_ sheet: AXUIElement) {
        stateLock.lock()
        let obs = axObserver
        let oldSheet = axSheetElement
        axSheetElement = sheet
        stateLock.unlock()

        guard let observer = obs else { return }
        if let oldSheet, !CFEqual(oldSheet, sheet) {
            for notif in Self.windowNotificationNames {
                _ = AXObserverRemoveNotification(observer, oldSheet, notif as CFString)
            }
        }
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        for notif in Self.windowNotificationNames {
            _ = AXObserverAddNotification(observer, sheet, notif as CFString, selfPtr)
        }
    }

    private func removeAxObserverMain() {
        stateLock.lock()
        let obs = axObserver
        let appElem = axAppElement
        let winElem = axWindowElement
        let sheetElem = axSheetElement
        axObserver = nil
        axAppElement = nil
        axWindowElement = nil
        axSheetElement = nil
        axFocusedTextElement = nil
        stateLock.unlock()

        guard let observer = obs else { return }
        if let appElem {
            for notif in Self.appNotificationNames {
                _ = AXObserverRemoveNotification(observer, appElem, notif as CFString)
            }
        }
        if let winElem {
            for notif in Self.windowNotificationNames {
                _ = AXObserverRemoveNotification(observer, winElem, notif as CFString)
            }
        }
        if let sheetElem {
            for notif in Self.windowNotificationNames {
                _ = AXObserverRemoveNotification(observer, sheetElem, notif as CFString)
            }
        }
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
    }

    // MARK: - Event Handlers

    private func emitWindowClosedOnce(windowId: CGWindowID, pid: pid_t) {
        stateLock.lock()
        if emittedClosedWindowId == windowId {
            stateLock.unlock()
            return
        }
        emittedClosedWindowId = windowId
        stateLock.unlock()

        writer.sendJsonObject([
            "event": "stage.event",
            "eventKind": "window_closed",
            "windowId": String(windowId),
            "pid": Int(pid),
        ])
    }

    private func handleWorkspaceTerminated(pid: pid_t) {
        guard let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              target.pid == pid,
              let wid = target.windowID else {
            return
        }
        emitWindowClosedOnce(windowId: wid, pid: pid)
    }

    private func handleWorkspaceHidden(pid: pid_t) {
        guard let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              target.pid == pid,
              let wid = target.windowID else {
            return
        }
        // Check on observerQueue if window disappeared or was hidden off-stage.
        observerQueue.asyncAfter(deadline: .now() + .milliseconds(80)) { [weak self] in
            guard let self,
                  let cur = StageRuntime.shared.currentTarget(),
                  cur.windowID == wid,
                  cur.pid == pid else {
                return
            }
            let identity = StageWindowIdentity(id: wid, pid: pid)
            if identity.info() == nil && identity.resolve() == nil {
                self.emitWindowClosedOnce(windowId: wid, pid: pid)
            }
        }
    }

    private func handleWorkspaceActivated(app: NSRunningApplication) {
        let isSystemPrompt = StageWindowManager.isSystemPromptAgent(bundleId: app.bundleIdentifier)
        let isEligible = app.activationPolicy == .regular ||
            isSystemPrompt ||
            (app.activationPolicy == .accessory && StageLauncher.isTopLevelUserAppPath(app.bundleURL?.path))
        guard isEligible else { return }
        let activatedPid = app.processIdentifier
        let appName = app.localizedName ?? ""
        let bundleId = app.bundleIdentifier ?? ""

        observerQueue.async { [weak self] in
            self?.checkFocusChangeInsideVirtualDisplay(pid: activatedPid, appName: appName, bundleId: bundleId)
        }
    }

    private func isWindowStillLiveOnscreen(windowId: CGWindowID, pid: pid_t) -> Bool {
        let identity = StageWindowIdentity(id: windowId, pid: pid)
        if let info = identity.info() {
            let onscreen = (info[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
            let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            if onscreen && alpha > 0.01 {
                return true
            }
            // macOS Mission Control / App Exposé / Show Desktop and cross-Space switches temporarily mark
            // live non-target windows `kCGWindowIsOnscreen == false`; never misclassify them as closed.
            if alpha > 0.01,
               (stageIsSystemWindowOverlayActive() ||
                stageIsWindowOnInactiveManagedSpace(windowId, activeSpaces: stageActiveManagedSpaceIds())),
               identity.resolve() != nil {
                return true
            }
            return false
        }
        return identity.resolve() != nil
    }

    /// Recovers back to the modal parent window (e.g. QQ after closing/cancelling `open-panel`) or next live window
    /// of the app, emitting `window_closed` only when the app truly has no remaining stageable windows.
    private func recoverAfterStagedWindowClosedOrOrderedOut(closedWid: CGWindowID, pid: pid_t, cur: StageCaptureTarget) {
        if let parent = StageRuntime.shared.popLiveModalParent(excluding: closedWid) {
            let streamRef = self.stream
            let writerRef = self.writer
            self.stageQueue.async { [weak self] in
                guard let self else { return }
                StageWindowManager.shared.adoptFocusedWindowOnStage(
                    windowId: parent.windowId,
                    pid: parent.pid,
                    appName: parent.appName,
                    bundleId: parent.bundleId,
                    stream: streamRef,
                    observer: self,
                    writer: writerRef
                )
            }
            return
        }

        let ownerBundleId: String = runOnMainSync {
            NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
        }
        // When a staged Gatekeeper / TCC / OpenSavePanel system prompt is dismissed ("打开" / "允许"),
        // wait up to 1.5s for the newly unblocked target application window to appear and adopt it automatically.
        if StageWindowManager.isSystemPromptAgent(bundleId: ownerBundleId),
           let expectedBundle = cur.bundleId,
           !expectedBundle.isEmpty,
           !StageWindowManager.isSystemPromptAgent(bundleId: expectedBundle) {
            let waitEnd = monotonicMillis() + 1_500
            while monotonicMillis() < waitEnd {
                if StageRuntime.shared.hasInFlightOpenApp() { return }
                let targetApps: [NSRunningApplication] = runOnMainSync {
                    NSRunningApplication.runningApplications(withBundleIdentifier: expectedBundle)
                        .filter { !$0.isTerminated }
                }
                for tapp in targetApps {
                    let tpid = tapp.processIdentifier
                    let tAx = stageAXApplication(tpid)
                    if let win = axCopyChildren(tAx, kAXWindowsAttribute as String).first(where: { w in
                        AXUIElementSetMessagingTimeout(w, 0.04)
                        return stageIsStandardWindow(w) || stageIsStageablePrimaryWindow(w)
                    }), let nextWid = stageAXWindowID(win) {
                        let tName = runOnMainSync { tapp.localizedName ?? cur.appName ?? "" }
                        let streamRef = self.stream
                        let writerRef = self.writer
                        self.stageQueue.async { [weak self] in
                            guard let self else { return }
                            StageWindowManager.shared.adoptFocusedWindowOnStage(
                                windowId: nextWid,
                                pid: tpid,
                                appName: tName,
                                bundleId: expectedBundle,
                                stream: streamRef,
                                observer: self,
                                writer: writerRef
                            )
                        }
                        return
                    }
                }
                usleep(120_000)
            }
        }

        let appAx = stageAXApplication(pid)
        var candidates: [AXUIElement] = []
        if let fw = stageAXElement(appAx, kAXFocusedWindowAttribute as String) {
            candidates.append(fw)
        }
        if let mw = stageAXElement(appAx, kAXMainWindowAttribute as String) {
            candidates.append(mw)
        }
        candidates.append(contentsOf: axCopyChildren(appAx, kAXWindowsAttribute as String))
        if let replacement = candidates.first(where: { win in
            AXUIElementSetMessagingTimeout(win, 0.04)
            guard let rwid = stageAXWindowID(win), rwid != closedWid else { return false }
            return stageIsStandardWindow(win) || stageIsStageablePrimaryWindow(win)
        }), let nextWid = stageAXWindowID(replacement) {
            let meta: (name: String, bundle: String) = runOnMainSync {
                let app = NSRunningApplication(processIdentifier: pid)
                return (app?.localizedName ?? cur.appName ?? "", app?.bundleIdentifier ?? cur.bundleId ?? "")
            }
            let streamRef = self.stream
            let writerRef = self.writer
            self.stageQueue.async { [weak self] in
                guard let self else { return }
                StageWindowManager.shared.adoptFocusedWindowOnStage(
                    windowId: nextWid,
                    pid: pid,
                    appName: meta.name,
                    bundleId: meta.bundle,
                    stream: streamRef,
                    observer: self,
                    writer: writerRef
                )
            }
            return
        }
        self.emitWindowClosedOnce(windowId: closedWid, pid: pid)
    }

    func handleAxNotification(element: AXUIElement, notification: String) {
        switch notification {
        case kAXSheetCreatedNotification:
            runOnMainSync {
                self.attachSheetObserverMain(element)
            }
            scheduleLayoutReflow()
            scheduleTextFocusCheck()

        case kAXUIElementDestroyedNotification:
            stateLock.lock()
            let trackedWin = axWindowElement
            let trackedSheet = axSheetElement
            stateLock.unlock()

            if let trackedSheet, CFEqual(element, trackedSheet) {
                stateLock.lock()
                axSheetElement = nil
                stateLock.unlock()
                scheduleLayoutReflow()
                scheduleTextFocusCheck()
                return
            }
            if let trackedWin,
               !CFEqual(element, trackedWin),
               let cur = StageRuntime.shared.currentTarget(),
               let wid = cur.windowID,
               let pid = cur.pid,
               isWindowStillLiveOnscreen(windowId: wid, pid: pid) {
                scheduleLayoutReflow()
                scheduleSplitColumnCheck()
                return
            }

            guard let target = StageRuntime.shared.currentTarget(),
                  let wid = target.windowID,
                  let pid = target.pid else {
                return
            }
            // Delay 90ms so apps transitioning from an Open-File / Splash / Login dialog into their parent or main
            // document window adopt the replacement window seamlessly instead of kicking back to Launcher.
            observerQueue.asyncAfter(deadline: .now() + .milliseconds(90)) { [weak self] in
                guard let self,
                      !StageRuntime.shared.hasInFlightOpenApp(),
                      let cur = StageRuntime.shared.currentTarget(),
                      cur.mode == "stage",
                      cur.windowID == wid,
                      cur.pid == pid else {
                    return
                }
                if self.isWindowStillLiveOnscreen(windowId: wid, pid: pid) {
                    self.scheduleLayoutReflow()
                    return
                }
                self.recoverAfterStagedWindowClosedOrOrderedOut(closedWid: wid, pid: pid, cur: cur)
            }

        case kAXMovedNotification, kAXResizedNotification:
            scheduleLayoutReflow()
            if notification == (kAXResizedNotification as String) {
                scheduleTextFocusCheck()
            }
            scheduleSplitColumnCheck()

        case kAXLayoutChangedNotification:
            scheduleSplitColumnCheck()

        case kAXTitleChangedNotification:
            scheduleDocumentPathCheck()

        case kAXMenuOpenedNotification, kAXMenuClosedNotification:
            scheduleLayoutReflow(delayMs: 25)

        case kAXWindowCreatedNotification:
            if let createdWid = stageAXWindowID(element), createdWid != kCGNullWindowID {
                recordRecentlyCreatedWindow(createdWid)
            }
            scheduleWindowCreatedConvergenceChecks()

        case kAXFocusedWindowChangedNotification,
             kAXMainWindowChangedNotification:
            observerQueue.asyncAfter(deadline: .now() + .milliseconds(15)) { [weak self] in
                guard let self else { return }
                self.reconcileActiveAppWindowsAndModals()
                self.scheduleTextFocusCheck()
                self.checkTransientPopupOverhangFast()
            }

        case kAXFocusedUIElementChangedNotification, kAXSelectedTextChangedNotification:
            scheduleTextFocusCheck()
            if notification == (kAXFocusedUIElementChangedNotification as String) {
                scheduleSplitColumnCheck()
            }

        case kAXValueChangedNotification:
            stateLock.lock()
            let matchesFocusedText = axFocusedTextElement.map { CFEqual(element, $0) } ?? false
            stateLock.unlock()
            if matchesFocusedText {
                scheduleTextFocusCheck()
            }

        default:
            break
        }
    }

    private func schedulePostPlacementChecks() {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.postPlacementFastWork?.cancel()
            self.postPlacementSlowWork?.cancel()
            let verify = { [weak self] in
                guard let self,
                      !StageRuntime.shared.hasInFlightOpenApp(),
                      let cur = StageRuntime.shared.currentTarget(),
                      cur.mode == "stage",
                      let wid = cur.windowID,
                      let pid = cur.pid,
                      let vdisplay = StageRuntime.shared.currentDisplay(),
                      vdisplay.isReady,
                      let area = StageDisplayArea(vdisplay) else {
                    return
                }
                self.reconcileActiveAppWindowsAndModals()
                let identity = StageWindowIdentity(id: wid, pid: pid)
                if let frame = identity.resolve().flatMap(axCopyBounds) ?? identity.frame() {
                    let prev = stageValidFrame(cur.lastVisibleFrame) ? cur.lastVisibleFrame : cur.lastMeasuredFrame
                    if !stageIsWindowOnVirtualDisplay(frame, area: area) || !stageSameFrame(frame, prev, tolerance: 2.0) {
                        self.stageQueue.async {
                            StageWindowManager.shared.reconcileLayoutDrift(stream: self.stream, writer: self.writer)
                        }
                    }
                }
            }
            let fast = DispatchWorkItem(block: verify)
            let slow = DispatchWorkItem(block: verify)
            self.postPlacementFastWork = fast
            self.postPlacementSlowWork = slow
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(140), execute: fast)
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(420), execute: slow)
        }
    }

    private func scheduleWindowCreatedConvergenceChecks() {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.windowCreatedFastWork?.cancel()
            self.windowCreatedMidWork?.cancel()
            self.windowCreatedSlowWork?.cancel()

            let runBeat = { [weak self] in
                guard let self else { return }
                self.reconcileActiveAppWindowsAndModals()
                self.scheduleTextFocusCheck()
                self.checkTransientPopupOverhangFast()
            }
            let fast = DispatchWorkItem(block: runBeat)
            let mid = DispatchWorkItem(block: runBeat)
            let slow = DispatchWorkItem(block: runBeat)
            self.windowCreatedFastWork = fast
            self.windowCreatedMidWork = mid
            self.windowCreatedSlowWork = slow
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(45), execute: fast)
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(180), execute: mid)
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(480), execute: slow)
        }
    }

    private func schedulePointerHoverOverhangCheck() {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.pointerHoverOverhangWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                self?.checkTransientPopupOverhangFast()
            }
            self.pointerHoverOverhangWork = work
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(240), execute: work)
        }
    }

    private func checkTransientPopupOverhangFast() {
        guard !StageRuntime.shared.hasInFlightOpenApp(),
              !stageIsSystemWindowOverlayActive(),
              let cur = StageRuntime.shared.currentTarget(),
              cur.mode == "stage",
              let wid = cur.windowID,
              let pid = cur.pid,
              let vdisplay = StageRuntime.shared.currentDisplay(),
              vdisplay.isReady,
              let area = StageDisplayArea(vdisplay) else {
            return
        }
        let baseFrame = stageValidFrame(cur.lastMeasuredFrame) ? cur.lastMeasuredFrame : cur.globalShownArea
        let nextPopup = stageLiveTransientPopupUnionRect(
            for: StageWindowIdentity(id: wid, pid: pid),
            primaryFrame: baseFrame,
            area: area
        )
        let prevPopup = cur.lastTransientPopupUnion
        let overhangUnchanged: Bool = {
            if let a = nextPopup, let b = prevPopup {
                return stageSameFrame(a, b, tolerance: 2.0)
            }
            return nextPopup == nil && prevPopup == nil
        }()
        guard !overhangUnchanged else { return }
        let streamRef = self.stream
        let writerRef = self.writer
        stageQueue.async {
            StageWindowManager.shared.reconcileLayoutDrift(stream: streamRef, writer: writerRef)
        }
    }

    private func schedulePostInteractionChecks() {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.postInteractionOverhang65Work?.cancel()
            self.postInteractionOverhang220Work?.cancel()
            self.postInteractionFastWork?.cancel()
            self.postInteractionSlowWork?.cancel()
            self.postInteractionSettleWork?.cancel()
            let overhang65 = DispatchWorkItem { [weak self] in
                self?.checkTransientPopupOverhangFast()
            }
            let overhang220 = DispatchWorkItem { [weak self] in
                self?.checkTransientPopupOverhangFast()
            }
            let fast = DispatchWorkItem { [weak self] in
                self?.reconcileActiveAppWindowsAndModals()
                self?.scheduleDocumentPathCheck()
                self?.scheduleTextFocusCheck()
            }
            let slow = DispatchWorkItem { [weak self] in
                self?.reconcileActiveAppWindowsAndModals()
                self?.reconcilePortraitSplitColumns()
                self?.checkTransientPopupOverhangFast()
                self?.scheduleDocumentPathCheck()
                self?.scheduleTextFocusCheck()
            }
            let settle = DispatchWorkItem { [weak self] in
                self?.reconcilePortraitSplitColumns()
            }
            self.postInteractionOverhang65Work = overhang65
            self.postInteractionOverhang220Work = overhang220
            self.postInteractionFastWork = fast
            self.postInteractionSlowWork = slow
            self.postInteractionSettleWork = settle
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(65), execute: overhang65)
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(110), execute: fast)
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(220), execute: overhang220)
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(560), execute: slow)
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(880), execute: settle)
        }
    }

    private func scheduleSplitColumnCheck() {
        guard let cur = StageRuntime.shared.currentTarget(),
              cur.mode == "stage",
              cur.isResizable,
              !cur.isModalDialog,
              cur.viewport.height > cur.viewport.width * 1.15,
              cur.localShownArea.width > cur.viewport.width + 16.0 else {
            return
        }
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.splitCollapseDebounceWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                self?.reconcilePortraitSplitColumns()
            }
            self.splitCollapseDebounceWork = work
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(560), execute: work)
        }
    }

    /// Detects when a portrait non-whitelist window (`!prefersWideCanvas`) either expands an internal multi-column
    /// split / overflows its current frame (without firing `kAXResizedNotification`) or collapses a split sidebar
    /// back to a single column, keeping the window tightly fitted without internal clipping.
    private func reconcilePortraitSplitColumns() {
        guard AXIsProcessTrusted(),
              !StageRuntime.shared.hasInFlightOpenApp(),
              !stageIsSystemWindowOverlayActive(),
              let cur = StageRuntime.shared.currentTarget(),
              cur.mode == "stage",
              cur.isResizable,
              !cur.isModalDialog,
              cur.viewport.height > cur.viewport.width * 1.15,
              !stagePrefersWidePortraitCanvas(bundleId: cur.bundleId, viewport: cur.viewport, isModal: cur.isModalDialog),
              let wid = cur.windowID,
              let pid = cur.pid,
              let axWin = StageWindowIdentity(id: wid, pid: pid).resolve() else {
            return
        }
        let liveFrame = axCopyBounds(axWin) ?? StageWindowIdentity(id: wid, pid: pid).frame() ?? cur.globalShownArea
        let unclippedW = stageMeasureUnclippedContentMinWidth(axWin, windowFrame: liveFrame)
        let hasInternalOverflow = unclippedW > liveFrame.width + 4.0
        let splitState = stageWindowSplitColumnsState(axWin, windowFrame: liveFrame)
        if splitState == .indeterminate && !hasInternalOverflow {
            return
        }
        let hasExpandedSplitNow = (splitState == .expanded)
        let canTryShrink = !hasInternalOverflow &&
            !hasExpandedSplitNow &&
            cur.localShownArea.width > cur.viewport.width + 16.0 &&
            (cur.hadExpandedSplitColumns || cur.clampedPortraitMinWidth == nil)
        guard hasInternalOverflow || cur.hadExpandedSplitColumns != hasExpandedSplitNow || canTryShrink else {
            return
        }
        let shouldProbeShrink = canTryShrink && !hasInternalOverflow
        let streamRef = self.stream
        let writerRef = self.writer
        stageQueue.async {
            StageWindowManager.shared.reconcileLayoutDrift(
                stream: streamRef,
                writer: writerRef,
                probePortraitShrink: shouldProbeShrink
            )
        }
    }

    private func reconcileActiveAppWindowsAndModals() {
        guard AXIsProcessTrusted(),
              !StageRuntime.shared.hasInFlightOpenApp(),
              !stageIsSystemWindowOverlayActive(),
              let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              target.displayID != nil,
              let pid = target.pid else {
            return
        }

        let appMeta: (name: String, bundleId: String) = runOnMainSync {
            let app = NSRunningApplication(processIdentifier: pid)
            return (app?.localizedName ?? target.appName ?? "", app?.bundleIdentifier ?? target.bundleId ?? "")
        }

        // 1. If the currently staged window (especially a cached `NSOpenPanel`/`NSSavePanel` closed via `orderOut:`)
        // is no longer onscreen, restore its modal parent (e.g. QQ) or next live window immediately.
        if let wid = target.windowID, !isWindowStillLiveOnscreen(windowId: wid, pid: pid) {
            recoverAfterStagedWindowClosedOrOrderedOut(closedWid: wid, pid: pid, cur: target)
            return
        }

        // 2. Check if the staged app focused or spawned a modal dialog / file picker / new window.
        checkFocusChangeInsideVirtualDisplay(pid: pid, appName: appMeta.name, bundleId: appMeta.bundleId)

        // 2b. If the staged app spawned a background standard window without stealing foreground focus,
        // invalidate StageLauncher running-window cache so the mobile switcher reflects it immediately.
        let appAx = stageAXApplication(pid)
        var discoveredBackgroundStandard = false
        for win in axCopyChildren(appAx, kAXWindowsAttribute as String).prefix(16) {
            AXUIElementSetMessagingTimeout(win, 0.03)
            guard let wId = stageAXWindowID(win), wId != kCGNullWindowID, wId != target.windowID else {
                continue
            }
            stateLock.lock()
            let alreadyKnown = knownSameAppWindowIds.contains(wId)
            stateLock.unlock()
            if !alreadyKnown && stageIsStandardWindow(win) {
                let isFocusedOrMain = (axCopyBool(win, kAXMainAttribute as String) == true) ||
                    (axCopyBool(win, kAXFocusedAttribute as String) == true)
                if !isFocusedOrMain {
                    stateLock.lock()
                    knownSameAppWindowIds.insert(wId)
                    stateLock.unlock()
                    discoveredBackgroundStandard = true
                }
            }
        }
        if discoveredBackgroundStandard {
            StageLauncher.shared.invalidateRunningCache()
        }

        // 3. Check if an attached AXSheet appeared or disappeared on the active window without firing Resized.
        if let wid = target.windowID,
           let axWin = StageWindowIdentity(id: wid, pid: pid).resolve() {
            let foundSheet = stageFindAttachedSheet(window: axWin, pid: pid)
            if let sheet = foundSheet {
                stateLock.lock()
                let alreadyObserving = axSheetElement.map { CFEqual($0, sheet) } ?? false
                stateLock.unlock()
                if !alreadyObserving {
                    runOnMainSync { self.attachSheetObserverMain(sheet) }
                }
            }
            if (foundSheet != nil) != target.hadAttachedPanel {
                scheduleLayoutReflow()
            }
        }
    }

    // Never steal phone stage when user clicks an unrelated app on a physical display;
    // always surface same-app modal dialogs / file pickers (`open-panel`, `save-panel`, `AXDialog`, `modal=true`)
    // and modal-parent returns, or windows inside the virtual display / triggered by a phone interaction.
    private func checkFocusChangeInsideVirtualDisplay(pid: pid_t, appName: String, bundleId: String) {
        guard AXIsProcessTrusted(),
              !StageRuntime.shared.hasInFlightOpenApp(),
              let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              target.displayID != nil else {
            return
        }
        let appAx = stageAXApplication(pid)
        var candidateWin = stageAXElement(appAx, kAXFocusedWindowAttribute as String)
            ?? stageAXElement(appAx, kAXMainWindowAttribute as String)

        // Fallback for Electron/Qt modal dialogs (`open-panel` / `save-panel` / `layer=8`) or newly focused
        // auxiliary inspector panels that are onscreen before `kAXFocusedWindowAttribute` updates.
        if pid == target.pid,
           (candidateWin == nil || stageAXWindowID(candidateWin!) == target.windowID) {
            let recentRemote = StageRuntime.shared.hasRecentRemoteInteraction(withinMs: 6_000)
            if let modalChild = axCopyChildren(appAx, kAXWindowsAttribute as String).prefix(12).first(where: { w in
                AXUIElementSetMessagingTimeout(w, 0.035)
                guard let wid = stageAXWindowID(w), wid != target.windowID else { return false }
                guard isWindowStillLiveOnscreen(windowId: wid, pid: pid) else { return false }
                if stageIsDialogPanel(w) && stageIsStageablePrimaryWindow(w) {
                    return true
                }
                if recentRemote &&
                    isRecentlyCreatedOrUnseenWindow(wid) &&
                    stageIsAdoptableDerivedAuxiliaryWindow(w, pid: pid) &&
                    ((axCopyBool(w, kAXMainAttribute as String) == true) ||
                     (axCopyBool(w, kAXFocusedAttribute as String) == true)) {
                    return true
                }
                return false
            }) {
                candidateWin = modalChild
            }
        }

        guard let focusedWin = candidateWin else {
            return
        }
        AXUIElementSetMessagingTimeout(focusedWin, 0.05)
        let isSystemPrompt = StageWindowManager.isSystemPromptAgent(bundleId: bundleId)
        let isDerivedAuxiliary = (pid == target.pid) &&
            StageRuntime.shared.hasRecentRemoteInteraction(withinMs: 6_000) &&
            stageIsAdoptableDerivedAuxiliaryWindow(focusedWin, pid: pid)
        guard (isSystemPrompt ||
               stageIsStandardWindow(focusedWin) ||
               stageIsStageablePrimaryWindow(focusedWin) ||
               isDerivedAuxiliary),
              let wid = stageAXWindowID(focusedWin),
              let bounds = StageWindowIdentity(id: wid, pid: pid).frame() ?? axCopyBounds(focusedWin),
              stageValidFrame(bounds) else {
            return
        }

        if wid == target.windowID && pid == target.pid {
            return
        }

        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        let topLeft = CGPoint(x: bounds.minX + 4, y: bounds.minY + 4)
        let isModalParentReturn = StageRuntime.shared.containsModalParent(windowId: wid)
        let insideVirtual = target.displayBounds.contains(center) ||
            target.displayBounds.contains(topLeft) ||
            isModalParentReturn
        let isSameStagedApp = (pid == target.pid)
        let isBlockingModalOfStagedApp = isSameStagedApp && stageIsDialogPanel(focusedWin)
        let liveCursor = CGEvent(source: nil)?.location
        let cursorOnVirtual = liveCursor.map { target.displayBounds.insetBy(dx: -4.0, dy: -4.0).contains($0) } ?? false
        let physIdleMs = StageRuntime.shared.physicalInputIdleMs()
        let systemPromptTriggered = isSystemPrompt && StageRuntime.shared.hasRecentRemoteInteraction(withinMs: 6_000)
        let isNewlyCreatedSameAppWin = isSameStagedApp && isRecentlyCreatedOrUnseenWindow(wid)
        let sameAppRemoteTriggered = isSameStagedApp &&
            StageRuntime.shared.hasRecentRemoteInteraction(withinMs: 6_000) &&
            (cursorOnVirtual ||
             physIdleMs >= 600 ||
             (isNewlyCreatedSameAppWin && StageRuntime.shared.hasRecentRemoteInteraction(withinMs: 3_000)))
        // Cross-app adoption (e.g. clicking an external URL in the staged app that opens Safari/Chrome)
        // requires the system cursor to still reside on the Stage virtual display. Local physical-display
        // focus changes (e.g. user clicking Finder on their Mac monitor) keep `cursorOnVirtual == false`
        // and must NEVER hijack the phone's Stage target.
        let crossAppRemoteTriggered = !isSameStagedApp &&
            !isSystemPrompt &&
            StageRuntime.shared.hasRecentRemoteInteraction(withinMs: 2_800) &&
            cursorOnVirtual
        guard insideVirtual || isBlockingModalOfStagedApp || systemPromptTriggered || sameAppRemoteTriggered || crossAppRemoteTriggered else {
            return
        }

        let streamRef = self.stream
        let writerRef = self.writer
        stageQueue.async { [weak self] in
            guard let self else { return }
            StageWindowManager.shared.adoptFocusedWindowOnStage(
                windowId: wid,
                pid: pid,
                appName: appName,
                bundleId: bundleId,
                stream: streamRef,
                observer: self,
                writer: writerRef
            )
        }
    }

    // MARK: - Debounced Layout Drift & Text Focus

    private func scheduleLayoutReflow(delayMs: Int = 80) {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.layoutDebounceWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.stageQueue.async {
                    StageWindowManager.shared.reconcileLayoutDrift(stream: self.stream, writer: self.writer)
                }
            }
            self.layoutDebounceWork = work
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(max(10, delayMs)), execute: work)
        }
    }

    private func scheduleTextFocusCheck() {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.textDebounceWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                self?.inspectAndEmitTextFocus()
            }
            self.textDebounceWork = work
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(50), execute: work)
        }
    }

    private func scheduleDocumentPathCheck() {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.documentDebounceWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                self?.inspectAndEmitDocumentPath()
            }
            self.documentDebounceWork = work
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(120), execute: work)
        }
    }

    private func inspectAndEmitDocumentPath() {
        guard AXIsProcessTrusted(),
              !StageRuntime.shared.hasInFlightOpenApp(),
              let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              let wid = target.windowID,
              let pid = target.pid else {
            return
        }
        let resolved = stageResolveWindowDocumentPath(
            windowId: wid,
            pid: pid,
            bundleId: target.bundleId
        )
        guard StageRuntime.shared.updateActiveDocumentPath(
            windowId: wid,
            pid: pid,
            documentPath: resolved
        ) else {
            return
        }
        writer.sendJsonObject([
            "event": "stage.event",
            "eventKind": "layout_updated",
            "windowId": String(wid),
            "pid": Int(pid),
            "activeDocumentPath": resolved as Any? ?? NSNull(),
        ])
    }

    // Max normalized height (26% of viewport) allowed when falling back from exact caret geometry
    // to a control's outer frame; taller multi-line / full-window containers omit bogus midpoint rects
    // so mobile falls back to the user's last tap (`lastTapNormY`).
    private static let maxFallbackControlNormHeight: Double = 260.0

    private func axCopyRangeBounds(
        _ element: AXUIElement,
        parameterizedAttr: CFString = kAXBoundsForRangeParameterizedAttribute as CFString,
        rangeValue: CFTypeRef,
        containerBounds: CGRect?
    ) -> CGRect? {
        var boundsRef: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(
            element,
            parameterizedAttr,
            rangeValue,
            &boundsRef
        ) == .success,
              let value = boundsRef,
              CFGetTypeID(value) == AXValueGetTypeID() else {
            return nil
        }
        var rect = CGRect.zero
        guard AXValueGetValue(value as! AXValue, .cgRect, &rect),
              stageIsPlausibleCaretRect(rect, within: containerBounds) else {
            return nil
        }
        // Caret can have 0..1 width; give it a minimum 2pt visible box for normalization.
        return CGRect(
            x: rect.minX,
            y: rect.minY,
            width: max(2.0, rect.width),
            height: max(12.0, rect.height)
        )
    }

    private func axMarkerRangeBounds(_ element: AXUIElement, containerBounds: CGRect?) -> CGRect? {
        guard let markerRange = stageAXValue(element, "AXSelectedTextMarkerRange") else {
            return nil
        }
        if let direct = axCopyRangeBounds(
            element,
            parameterizedAttr: "AXBoundsForTextMarkerRange" as CFString,
            rangeValue: markerRange,
            containerBounds: containerBounds
        ) {
            return direct
        }
        return nil
    }

    private func axRangeBounds(
        _ element: AXUIElement,
        envelopeElem: AXUIElement,
        containerBounds: CGRect?
    ) -> CGRect? {
        let rangeRef = stageAXValue(element, kAXSelectedTextRangeAttribute as String)
        if let rangeRef, CFGetTypeID(rangeRef) == AXValueGetTypeID() {
            if let direct = axCopyRangeBounds(element, rangeValue: rangeRef, containerBounds: containerBounds) {
                return direct
            }
            // Custom character-grid / self-drawn text views return 0x0 for zero-length insertion points
            // (`length == 0`) while honoring 1-character cell or current-line ranges.
            var sel = CFRange(location: -1, length: 0)
            if AXValueGetValue(rangeRef as! AXValue, .cfRange, &sel), sel.location >= 0 {
                var nextChar = CFRange(location: sel.location, length: 1)
                if let axNext = AXValueCreate(.cfRange, &nextChar),
                   let nextBounds = axCopyRangeBounds(element, rangeValue: axNext, containerBounds: containerBounds) {
                    return nextBounds
                }
            }
        }
        if let markerBounds = axMarkerRangeBounds(element, containerBounds: containerBounds) {
            return markerBounds
        }
        if !CFEqual(envelopeElem, element),
           let envMarkerBounds = axMarkerRangeBounds(envelopeElem, containerBounds: containerBounds) {
            return envMarkerBounds
        }
        if let lineRef = stageAXValue(element, "AXInsertionPointLineNumber") {
            var lineRangeRef: CFTypeRef?
            if AXUIElementCopyParameterizedAttributeValue(
                element,
                kAXRangeForLineParameterizedAttribute as CFString,
                lineRef,
                &lineRangeRef
            ) == .success,
               let lineRangeRef,
               let lineBounds = axCopyRangeBounds(
                   element,
                   rangeValue: lineRangeRef,
                   containerBounds: containerBounds
               ) {
                return lineBounds
            }
        }
        if let rangeRef, CFGetTypeID(rangeRef) == AXValueGetTypeID() {
            var sel = CFRange(location: -1, length: 0)
            if AXValueGetValue(rangeRef as! AXValue, .cfRange, &sel), sel.location > 0 {
                var prevChar = CFRange(location: sel.location - 1, length: 1)
                if let axPrev = AXValueCreate(.cfRange, &prevChar),
                   let prevBounds = axCopyRangeBounds(
                       element,
                       rangeValue: axPrev,
                       containerBounds: containerBounds
                   ) {
                    return prevBounds
                }
            }
        }
        return nil
    }

    func cancelPendingTapTextFocusCheck() {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.postTapFocusWork?.cancel()
            self.postTapFocusWork = nil
            self.postTapFollowUpWork?.cancel()
            self.postTapFollowUpWork = nil
            self.postTapWarmupWork?.cancel()
            self.postTapWarmupWork = nil
            self.pendingTapTransaction = nil
        }
    }

    func schedulePostTapTextFocusCheck(clickGlobalPoint: CGPoint) {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.postTapFocusWork?.cancel()
            self.postTapFollowUpWork?.cancel()
            self.postTapWarmupWork?.cancel()

            let now = monotonicMillis()
            var warmupReadyAtMs: UInt64 = 0
            if let target = StageRuntime.shared.currentTarget(),
               target.mode == "stage",
               let pid = target.pid {
                let res = StageAxSessionManager.shared.ensureSessionForTarget(
                    pid: pid,
                    windowId: target.windowID,
                    probePoint: clickGlobalPoint
                )
                warmupReadyAtMs = max(res.warmupReadyAtMs, StageAxSessionManager.shared.warmupReadyAtMs(for: pid))
            }

            self.nextTapTransactionSeq &+= 1
            let seq = self.nextTapTransactionSeq
            let baseExpire = now + 260
            let coldExpire = warmupReadyAtMs > now ? (warmupReadyAtMs + 240) : 0
            self.pendingTapTransaction = PendingTapTransaction(
                seq: seq,
                clickPoint: clickGlobalPoint,
                startedAtMs: now,
                expiresAtMs: max(baseExpire, coldExpire),
                resolvedPositive: false
            )

            let primary = DispatchWorkItem { [weak self] in
                self?.inspectAndEmitTextFocus(tapPoint: clickGlobalPoint, tapSeq: seq, isPrimaryTapBeat: true)
            }
            self.postTapFocusWork = primary
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(55), execute: primary)

            // Multi-process renderer IPC / async JS `requestAnimationFrame` focus settlement beat (~210ms).
            let followUp = DispatchWorkItem { [weak self] in
                guard let self,
                      let tx = self.pendingTapTransaction,
                      tx.seq == seq,
                      !tx.resolvedPositive else {
                    return
                }
                self.inspectAndEmitTextFocus(tapPoint: tx.clickPoint, tapSeq: seq, isPrimaryTapBeat: false)
            }
            self.postTapFollowUpWork = followUp
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(215), execute: followUp)

            // Cold lazy-AX initial activation completion beat (only during the first ~2.2s after attaching).
            if warmupReadyAtMs > now + 200 {
                let warmupDelayMs = Int(min(3_000, warmupReadyAtMs - now + 110))
                let warmupBeat = DispatchWorkItem { [weak self] in
                    guard let self,
                          let tx = self.pendingTapTransaction,
                          tx.seq == seq,
                          !tx.resolvedPositive else {
                        return
                    }
                    self.inspectAndEmitTextFocus(tapPoint: tx.clickPoint, tapSeq: seq, isPrimaryTapBeat: false)
                }
                self.postTapWarmupWork = warmupBeat
                self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(warmupDelayMs), execute: warmupBeat)
            }
        }
    }

    private static let nonTextInteractiveAxRoles: Set<String> = [
        "AXButton",
        "AXPopUpButton",
        "AXMenuButton",
        "AXMenuItem",
        "AXMenuBarItem",
        "AXCheckBox",
        "AXRadioButton",
        "AXTabGroup",
        "AXScrollBar",
        "AXSlider",
        "AXDisclosureTriangle",
        "AXIncrementor",
        "AXColorWell",
        "AXLink",
    ]

    private static let textControlAxRoles: Set<String> = [
        "AXTextField",
        "AXTextArea",
        "AXComboBox",
        "AXSearchField",
    ]

    private static let hitClimbStopAxRoles: Set<String> = [
        "AXWindow",
        "AXSheet",
        "AXDialog",
        "AXApplication",
        "AXScrollArea",
        "AXWebArea",
        "AXSplitGroup",
    ]

    private static let hitWrapperVetoAxRoles: Set<String> = [
        "AXTable",
        "AXOutline",
        "AXList",
        "AXRow",
        "AXCell",
        "AXToolbar",
    ]

    private static let gpuTerminalSurfaceAxRoles: Set<String> = [
        "AXTextArea",
        "AXGroup",
        "AXUnknown",
        "AXScrollArea",
        "AXWindow",
    ]

    private func axIsAttributeSettable(_ element: AXUIElement, _ attribute: CFString) -> Bool {
        stageAxIsAttributeSettable(element, attribute)
    }

    private func isPidFrontmostCached(_ pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        return runOnMainSync {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        }
    }

    private func processHasControllingTtyDescendantCached(_ rootPid: pid_t) -> Bool {
        guard rootPid > 0 else { return false }
        let now = monotonicMillis()
        stateLock.lock()
        if cachedPtyCheckPid == rootPid && now >= cachedPtyCheckAtMs && (now - cachedPtyCheckAtMs) <= 1_500 {
            let hit = cachedPtyCheckResult
            stateLock.unlock()
            return hit
        }
        stateLock.unlock()

        let computed = Self.queryProcessHasControllingTtyDescendant(rootPid)
        stateLock.lock()
        cachedPtyCheckPid = rootPid
        cachedPtyCheckAtMs = now
        cachedPtyCheckResult = computed
        stateLock.unlock()
        return computed
    }

    private static func queryProcessHasControllingTtyDescendant(_ rootPid: pid_t) -> Bool {
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0]
        var size: Int = 0
        guard sysctl(&mib, 4, nil, &size, nil, 0) == 0, size > 0 else { return false }
        let count = size / MemoryLayout<kinfo_proc>.stride
        guard count > 0 else { return false }
        var procs = Array(repeating: kinfo_proc(), count: count)
        var actualSize = size
        guard sysctl(&mib, 4, &procs, &actualSize, nil, 0) == 0 else { return false }
        let actualCount = actualSize / MemoryLayout<kinfo_proc>.stride

        var childrenByParent: [pid_t: [Int]] = [:]
        childrenByParent.reserveCapacity(actualCount / 2)
        for i in 0..<actualCount {
            let ppid = procs[i].kp_eproc.e_ppid
            if ppid > 0 {
                childrenByParent[ppid, default: []].append(i)
            }
        }
        var queue: [pid_t] = [rootPid]
        var visited: Set<pid_t> = [rootPid]
        var idx = 0
        while idx < queue.count && visited.count < 64 {
            let cur = queue[idx]
            idx += 1
            for childIdx in (childrenByParent[cur] ?? []) {
                let proc = procs[childIdx]
                let childPid = proc.kp_proc.p_pid
                let tdev = proc.kp_eproc.e_tdev
                if tdev != -1 && tdev != 0 {
                    return true
                }
                if childPid > 0 && visited.insert(childPid).inserted {
                    queue.append(childPid)
                }
            }
        }
        return false
    }

    private func classifyEditableTextElement(
        _ elem: AXUIElement,
        pid: pid_t
    ) -> (editable: Bool, secure: Bool, envelopeElem: AXUIElement) {
        let secureCheck = isAxElementOrAncestorSecure(elem)
        if secureCheck.secure {
            return (true, true, secureCheck.element)
        }
        if axCopyBool(elem, kAXEnabledAttribute as String) == false {
            return (false, false, elem)
        }
        if let explicitEditable = axCopyBool(elem, "AXEditable") {
            if !explicitEditable {
                return (false, false, elem)
            }
            let env = stageAXElement(elem, "AXHighestEditableAncestor")
                ?? stageAXElement(elem, "AXEditableAncestor")
                ?? elem
            let sysSecure = IsSecureEventInputEnabled() && isPidFrontmostCached(pid)
            return (true, sysSecure, env)
        }

        // WebKit / Blink / Rich-Text (`contenteditable` & DOM form inputs) expose `AXHighestEditableAncestor`
        // / `AXEditableAncestor` rather than `"AXEditable"`.
        if let editableRoot = stageAXElement(elem, "AXHighestEditableAncestor")
            ?? stageAXElement(elem, "AXEditableAncestor") {
            AXUIElementSetMessagingTimeout(editableRoot, 0.03)
            if axCopyBool(editableRoot, "AXEditable") != false,
               axCopyBool(editableRoot, kAXEnabledAttribute as String) != false {
                let rootSec = isAxElementOrAncestorSecure(editableRoot)
                let sysSecure = rootSec.secure || (IsSecureEventInputEnabled() && isPidFrontmostCached(pid))
                return (true, sysSecure, rootSec.secure ? rootSec.element : editableRoot)
            }
        }

        let role = stageAXRole(elem)
        if Self.textControlAxRoles.contains(role) {
            let writable = axIsAttributeSettable(elem, kAXValueAttribute as CFString) ||
                axIsAttributeSettable(elem, kAXSelectedTextAttribute as CFString)
            if writable {
                let sysSecure = IsSecureEventInputEnabled() && isPidFrontmostCached(pid)
                return (true, sysSecure, elem)
            }
        }

        // Native AppKit (`AXTextArea`) and GPU-rendered (`CAMetalLayer` `NSView`) terminal emulators
        // with an active controlling-TTY child shell (`e_tdev != NODEV`).
        if Self.gpuTerminalSurfaceAxRoles.contains(role) && processHasControllingTtyDescendantCached(pid) {
            let isPlausibleTerminalSurface: Bool = {
                if role == "AXTextArea" { return true }
                guard let b = axCopyBounds(elem) else { return false }
                return b.width >= 160.0 && b.height >= 100.0
            }()
            if isPlausibleTerminalSurface {
                let sysSecure = IsSecureEventInputEnabled() && isPidFrontmostCached(pid)
                return (true, sysSecure, elem)
            }
        }
        return (false, false, elem)
    }

    private func isPointOnNonTextInteractiveControl(
        appAx: AXUIElement,
        point: CGPoint,
        focusedTextElem: AXUIElement,
        envelopeElem: AXUIElement
    ) -> Bool {
        var hitRef: AXUIElement?
        let err = AXUIElementCopyElementAtPosition(appAx, Float(point.x), Float(point.y), &hitRef)
        guard err == .success, var cur = hitRef else { return false }

        for _ in 0..<5 {
            AXUIElementSetMessagingTimeout(cur, 0.03)
            if CFEqual(cur, focusedTextElem) || CFEqual(cur, envelopeElem) {
                return false
            }
            let role = stageAXRole(cur)
            if Self.textControlAxRoles.contains(role) || axCopyBool(cur, "AXEditable") == true {
                return false
            }
            if let hitEditRoot = stageAXElement(cur, "AXHighestEditableAncestor")
                ?? stageAXElement(cur, "AXEditableAncestor"),
               CFEqual(hitEditRoot, envelopeElem) || CFEqual(hitEditRoot, focusedTextElem) {
                // Allow clicking formatted text/links inside an active `contenteditable` body while still
                // vetoing non-editable `<button contenteditable="false">` controls nested inside a composer.
                if role != "AXButton" && role != "AXPopUpButton" && role != "AXMenuButton" {
                    return false
                }
            }
            if Self.nonTextInteractiveAxRoles.contains(role) {
                return true
            }
            if Self.hitClimbStopAxRoles.contains(role) {
                break
            }
            guard let parent = stageAXElement(cur, kAXParentAttribute as String),
                  !CFEqual(parent, cur) else {
                break
            }
            cur = parent
        }
        return false
    }

    private func isPointInsideCompactInputWrapper(
        appAx: AXUIElement,
        point: CGPoint,
        envelopeBounds: CGRect,
        maxWindowWidth: CGFloat
    ) -> Bool {
        var hitRef: AXUIElement?
        guard AXUIElementCopyElementAtPosition(appAx, Float(point.x), Float(point.y), &hitRef) == .success,
              var cur = hitRef else {
            return false
        }
        let envCenter = CGPoint(x: envelopeBounds.midX, y: envelopeBounds.midY)
        let widthCap = max(240.0, maxWindowWidth * 0.96)
        for _ in 0..<3 {
            AXUIElementSetMessagingTimeout(cur, 0.03)
            let role = stageAXRole(cur)
            if Self.hitClimbStopAxRoles.contains(role) ||
               Self.hitWrapperVetoAxRoles.contains(role) ||
               Self.nonTextInteractiveAxRoles.contains(role) {
                return false
            }
            if let b = axCopyBounds(cur),
               b.width.isFinite,
               b.height.isFinite,
               b.width > 16.0,
               b.width <= widthCap,
               b.height > 12.0,
               b.height <= 180.0,
               b.insetBy(dx: -4.0, dy: -4.0).contains(point),
               b.insetBy(dx: -4.0, dy: -4.0).contains(envCenter) {
                return true
            }
            guard let parent = stageAXElement(cur, kAXParentAttribute as String),
                  !CFEqual(parent, cur) else {
                break
            }
            cur = parent
        }
        return false
    }

    private func evaluateTapHitEditable(
        appAx: AXUIElement,
        point: CGPoint,
        focusedTextElem: AXUIElement,
        envelopeElem: AXUIElement,
        rawCaretRect: CGRect?,
        windowWidth: CGFloat
    ) -> Bool {
        // Step 1: Veto explicit non-text interactive controls (e.g. +, Send, Model buttons nested inside a composer).
        if isPointOnNonTextInteractiveControl(
            appAx: appAx,
            point: point,
            focusedTextElem: focusedTextElem,
            envelopeElem: envelopeElem
        ) {
            return false
        }
        // Step 2: Normal-sized input box (> 8pt) -> direct envelope bounds check (+10pt finger slop)
        // plus compact visual search-pill / placeholder-overlay wrapper check.
        let envelopeBounds = axCopyBounds(envelopeElem) ?? axCopyBounds(focusedTextElem)
        if let bounds = envelopeBounds,
           bounds.width.isFinite,
           bounds.height.isFinite,
           bounds.width > 8.0,
           bounds.height > 8.0 {
            if bounds.insetBy(dx: -10.0, dy: -10.0).contains(point) {
                return true
            }
            return isPointInsideCompactInputWrapper(
                appAx: appAx,
                point: point,
                envelopeBounds: bounds,
                maxWindowWidth: windowWidth
            )
        }
        // Step 3: Hidden micro-proxy input (<= 8pt, e.g. Monaco / Canvas Docs 1x1 textarea) -> I-beam or caret proximity.
        if let caret = rawCaretRect,
           caret.width.isFinite,
           caret.height.isFinite,
           caret.insetBy(dx: -28.0, dy: -20.0).contains(point) {
            return true
        }
        return StageCursor.shared.sampleLiveShapeSync() == "ibeam"
    }

    private func inspectAndEmitTextFocus(
        tapPoint: CGPoint? = nil,
        tapSeq: UInt64? = nil,
        isPrimaryTapBeat: Bool = true
    ) {
        guard AXIsProcessTrusted(),
              let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              let pid = target.pid else {
            return
        }

        stateLock.lock()
        let fallbackWin = axSheetElement ?? axWindowElement
        stateLock.unlock()

        let appAx = stageAXApplication(pid)
        var focused = false
        var secure = false
        var focusedTextElem: AXUIElement? = nil
        var envelopeElem: AXUIElement? = nil
        var rawCaretRect: CGRect? = nil
        var caretNormRect: [String: Double]? = nil

        if let elem = stageUnwrapFocusedLeafElement(from: appAx, windowFallback: fallbackWin) {
            AXUIElementSetMessagingTimeout(elem, 0.04)
            let classified = classifyEditableTextElement(elem, pid: pid)
            if classified.editable {
                focused = true
                secure = classified.secure
                focusedTextElem = elem
                envelopeElem = classified.envelopeElem
                let envBounds = axCopyBounds(classified.envelopeElem) ?? axCopyBounds(elem)
                if secure {
                    // Secure password field: report focused = true with element geometry only, NEVER read text!
                    if let bounds = envBounds,
                       let norm = target.normalizeGlobalRect(bounds),
                       (norm["height"] ?? 1000.0) <= Self.maxFallbackControlNormHeight {
                        caretNormRect = norm
                    }
                } else {
                    if let caretRect = axRangeBounds(
                        elem,
                        envelopeElem: classified.envelopeElem,
                        containerBounds: envBounds
                    ) {
                        rawCaretRect = caretRect
                        caretNormRect = target.normalizeGlobalRect(caretRect)
                    }
                    if caretNormRect == nil,
                       let bounds = envBounds,
                       let norm = target.normalizeGlobalRect(bounds),
                       (norm["height"] ?? 1000.0) <= Self.maxFallbackControlNormHeight {
                        caretNormRect = norm
                    }
                }
            }
        }

        let now = monotonicMillis()
        var effectiveTapPoint: CGPoint? = tapPoint
        var promoteToTapSettlement = (tapPoint != nil && isPrimaryTapBeat)

        // Check if an open bounded tap transaction resolves positively on this deferred beat or AX notification.
        if tapPoint != nil && !isPrimaryTapBeat {
            if let seq = tapSeq,
               let tx = pendingTapTransaction,
               tx.seq == seq,
               !tx.resolvedPositive,
               now <= tx.expiresAtMs {
                effectiveTapPoint = tx.clickPoint
            } else {
                return
            }
        } else if tapPoint == nil, let tx = pendingTapTransaction {
            if now > tx.expiresAtMs {
                pendingTapTransaction = nil
            } else if !tx.resolvedPositive && focused {
                effectiveTapPoint = tx.clickPoint
            }
        }

        var tapHitEditable = false
        if let clickPt = effectiveTapPoint, focused, let elem = focusedTextElem {
            tapHitEditable = evaluateTapHitEditable(
                appAx: appAx,
                point: clickPt,
                focusedTextElem: elem,
                envelopeElem: envelopeElem ?? elem,
                rawCaretRect: rawCaretRect,
                windowWidth: max(320.0, target.globalShownArea.width)
            )
        }

        if tapPoint != nil && isPrimaryTapBeat {
            if focused && tapHitEditable {
                pendingTapTransaction?.resolvedPositive = true
                pendingTapTransaction = nil
                postTapFollowUpWork?.cancel()
                postTapFollowUpWork = nil
                postTapWarmupWork?.cancel()
                postTapWarmupWork = nil
            }
        } else if effectiveTapPoint != nil {
            if focused && tapHitEditable {
                promoteToTapSettlement = true
                pendingTapTransaction?.resolvedPositive = true
                pendingTapTransaction = nil
                postTapFollowUpWork?.cancel()
                postTapFollowUpWork = nil
                postTapWarmupWork?.cancel()
                postTapWarmupWork = nil
            } else if tapPoint != nil && !isPrimaryTapBeat {
                // Deferred follow-up/warmup beat did not find a newly focused editable hit at `clickPt`;
                // primary +55ms beat already reported the initial tap settlement, so stay silent.
                if let tx = pendingTapTransaction, now >= tx.expiresAtMs {
                    pendingTapTransaction = nil
                }
                return
            }
        }

        let isTapSettlement = promoteToTapSettlement

        stateLock.lock()
        axFocusedTextElement = focusedTextElem
        let sig: String
        if let r = caretNormRect {
            let rx = Int((r["x"] ?? 0) * 2)
            let ry = Int((r["y"] ?? 0) * 2)
            let rw = Int((r["width"] ?? 0) * 2)
            let rh = Int((r["height"] ?? 0) * 2)
            sig = "\(focused):\(secure):\(rx):\(ry):\(rw):\(rh)"
        } else {
            sig = "\(focused):\(secure):none"
        }
        if !isTapSettlement && sig == lastTextFocusSignature {
            stateLock.unlock()
            return
        }
        lastTextFocusSignature = sig
        stateLock.unlock()

        var payload: [String: Any] = [
            "event": "stage.event",
            "eventKind": "text_focus",
            "focused": focused,
        ]
        if secure || isTapSettlement {
            payload["secure"] = secure
        }
        if isTapSettlement {
            payload["tapTriggered"] = true
            payload["tapHitEditable"] = tapHitEditable
        }
        if let caretNormRect {
            payload["caretNormRect"] = caretNormRect
        }
        writer.sendJsonObject(payload)
    }
}
