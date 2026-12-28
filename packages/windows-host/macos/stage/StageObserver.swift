import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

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

    private var layoutDebounceWork: DispatchWorkItem? = nil
    private var splitCollapseDebounceWork: DispatchWorkItem? = nil
    private var textDebounceWork: DispatchWorkItem? = nil
    private var postTapFocusWork: DispatchWorkItem? = nil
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
        stop()
        guard target.mode == "stage", target.displayID != nil else { return }

        if let pid = target.pid, pid > 0 {
            seedKnownSameAppWindowIds(pid: pid, activeWindowId: target.windowID)
        }
        runOnMainSync {
            self.installWorkspaceObserversMain()
            if let pid = target.pid, pid > 0 {
                self.installAxObserverMain(pid: pid, windowId: target.windowID)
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
        if target.windowID != nil {
            schedulePostPlacementChecks()
        }
    }

    func stop() {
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

    private func installAxObserverMain(pid: pid_t, windowId: CGWindowID?) {
        guard AXIsProcessTrusted() else { return }

        let appElem = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElem, 0.08)
        // Enable Chromium/Electron accessibility tree on demand so text focus & caret events fire.
        _ = AXUIElementSetAttributeValue(appElem, "AXManualAccessibility" as CFString, kCFBooleanTrue)

        var obs: AXObserver?
        guard AXObserverCreate(pid, stageAxObserverTrampoline, &obs) == .success, let observer = obs else {
            return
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

    private func axCopyRangeBounds(_ element: AXUIElement, rangeValue: CFTypeRef) -> CGRect? {
        var boundsRef: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(
            element,
            kAXBoundsForRangeParameterizedAttribute as CFString,
            rangeValue,
            &boundsRef
        ) == .success,
              let value = boundsRef,
              CFGetTypeID(value) == AXValueGetTypeID() else {
            return nil
        }
        var rect = CGRect.zero
        guard AXValueGetValue(value as! AXValue, .cgRect, &rect),
              rect.origin.x.isFinite, rect.origin.y.isFinite,
              rect.width.isFinite, rect.height.isFinite,
              (rect.width > 0 || rect.height > 0) else {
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

    private func axRangeBounds(_ element: AXUIElement) -> CGRect? {
        let rangeRef = stageAXValue(element, kAXSelectedTextRangeAttribute as String)
        if let rangeRef, CFGetTypeID(rangeRef) == AXValueGetTypeID() {
            if let direct = axCopyRangeBounds(element, rangeValue: rangeRef) {
                return direct
            }
            // Custom character-grid / self-drawn text views return 0x0 for zero-length insertion points
            // (`length == 0`) while honoring 1-character cell or current-line ranges.
            var sel = CFRange(location: -1, length: 0)
            if AXValueGetValue(rangeRef as! AXValue, .cfRange, &sel), sel.location >= 0 {
                var nextChar = CFRange(location: sel.location, length: 1)
                if let axNext = AXValueCreate(.cfRange, &nextChar),
                   let nextBounds = axCopyRangeBounds(element, rangeValue: axNext) {
                    return nextBounds
                }
            }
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
               let lineBounds = axCopyRangeBounds(element, rangeValue: lineRangeRef) {
                return lineBounds
            }
        }
        if let rangeRef, CFGetTypeID(rangeRef) == AXValueGetTypeID() {
            var sel = CFRange(location: -1, length: 0)
            if AXValueGetValue(rangeRef as! AXValue, .cfRange, &sel), sel.location > 0 {
                var prevChar = CFRange(location: sel.location - 1, length: 1)
                if let axPrev = AXValueCreate(.cfRange, &prevChar),
                   let prevBounds = axCopyRangeBounds(element, rangeValue: axPrev) {
                    return prevBounds
                }
            }
        }
        return nil
    }

    func schedulePostTapTextFocusCheck(clickGlobalPoint: CGPoint) {
        observerQueue.async { [weak self] in
            guard let self else { return }
            self.postTapFocusWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                self?.inspectAndEmitTextFocus(tapPoint: clickGlobalPoint)
            }
            self.postTapFocusWork = work
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(58), execute: work)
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

    private func axIsAttributeSettable(_ element: AXUIElement, _ attribute: CFString) -> Bool {
        var settable: DarwinBoolean = false
        let err = AXUIElementIsAttributeSettable(element, attribute, &settable)
        return err == .success && settable.boolValue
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

    private func classifyEditableTextElement(_ elem: AXUIElement, pid: pid_t) -> (editable: Bool, secure: Bool) {
        if isAxElementSecure(elem) {
            return (true, true)
        }
        if let explicitEditable = axCopyBool(elem, "AXEditable") {
            return (explicitEditable, false)
        }
        let role = stageAXRole(elem)
        if Self.textControlAxRoles.contains(role) {
            let writable = axIsAttributeSettable(elem, kAXValueAttribute as CFString) ||
                axIsAttributeSettable(elem, kAXSelectedTextAttribute as CFString)
            if writable {
                return (true, false)
            }
            if role == "AXTextArea" && processHasControllingTtyDescendantCached(pid) {
                return (true, false)
            }
        }
        return (false, false)
    }

    private func isPointOnNonTextInteractiveControl(
        appAx: AXUIElement,
        point: CGPoint,
        focusedTextElem: AXUIElement
    ) -> Bool {
        var hitRef: AXUIElement?
        let err = AXUIElementCopyElementAtPosition(appAx, Float(point.x), Float(point.y), &hitRef)
        guard err == .success, var cur = hitRef else { return false }

        for _ in 0..<4 {
            AXUIElementSetMessagingTimeout(cur, 0.03)
            if CFEqual(cur, focusedTextElem) {
                return false
            }
            let role = stageAXRole(cur)
            if Self.textControlAxRoles.contains(role) || axCopyBool(cur, "AXEditable") == true {
                return false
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

    private func evaluateTapHitEditable(
        appAx: AXUIElement,
        point: CGPoint,
        focusedTextElem: AXUIElement,
        rawCaretRect: CGRect?
    ) -> Bool {
        // Step 1: Veto explicit non-text interactive controls (e.g. +, Send, Model buttons nested inside a composer).
        if isPointOnNonTextInteractiveControl(appAx: appAx, point: point, focusedTextElem: focusedTextElem) {
            return false
        }
        // Step 2: Normal-sized input box (> 8pt) -> direct bounds check with 8pt finger slop tolerance.
        if let bounds = axCopyBounds(focusedTextElem),
           bounds.width.isFinite,
           bounds.height.isFinite,
           bounds.width > 8.0,
           bounds.height > 8.0 {
            return bounds.insetBy(dx: -8.0, dy: -8.0).contains(point)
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

    private func inspectAndEmitTextFocus(tapPoint: CGPoint? = nil) {
        guard AXIsProcessTrusted(),
              let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              let pid = target.pid else {
            return
        }

        let appAx = stageAXApplication(pid)
        var focused = false
        var secure = false
        var focusedTextElem: AXUIElement? = nil
        var rawCaretRect: CGRect? = nil
        var caretNormRect: [String: Double]? = nil

        if let elem = stageAXElement(appAx, kAXFocusedUIElementAttribute as String) {
            AXUIElementSetMessagingTimeout(elem, 0.04)
            let classified = classifyEditableTextElement(elem, pid: pid)
            if classified.editable {
                focused = true
                secure = classified.secure
                focusedTextElem = elem
                if secure {
                    // Secure password field: report focused = true with element geometry only, NEVER read text!
                    if let bounds = axCopyBounds(elem),
                       let norm = target.normalizeGlobalRect(bounds),
                       (norm["height"] ?? 1000.0) <= Self.maxFallbackControlNormHeight {
                        caretNormRect = norm
                    }
                } else {
                    if let caretRect = axRangeBounds(elem) {
                        rawCaretRect = caretRect
                        caretNormRect = target.normalizeGlobalRect(caretRect)
                    }
                    if caretNormRect == nil,
                       let bounds = axCopyBounds(elem),
                       let norm = target.normalizeGlobalRect(bounds),
                       (norm["height"] ?? 1000.0) <= Self.maxFallbackControlNormHeight {
                        caretNormRect = norm
                    }
                }
            }
        }

        let isTapSettlement = (tapPoint != nil)
        var tapHitEditable = false
        if let clickPt = tapPoint, focused, let elem = focusedTextElem {
            tapHitEditable = evaluateTapHitEditable(
                appAx: appAx,
                point: clickPt,
                focusedTextElem: elem,
                rawCaretRect: rawCaretRect
            )
        }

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
