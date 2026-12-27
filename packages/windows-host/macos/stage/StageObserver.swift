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

    private let stateLock = NSLock()
    private var observedPid: pid_t = 0
    private var observedWindowId: CGWindowID = kCGNullWindowID
    private var axObserver: AXObserver? = nil
    private var axAppElement: AXUIElement? = nil
    private var axWindowElement: AXUIElement? = nil
    private var workspaceObservers: [NSObjectProtocol] = []
    private var emittedClosedWindowId: CGWindowID = kCGNullWindowID
    private var lastTextFocusSignature: String = ""

    private var layoutDebounceWork: DispatchWorkItem? = nil
    private var textDebounceWork: DispatchWorkItem? = nil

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

        runOnMainSync {
            self.installWorkspaceObserversMain()
            if let pid = target.pid, pid > 0 {
                self.installAxObserverMain(pid: pid, windowId: target.windowID)
            }
        }
        // Emit initial text focus state once after attaching so soft keyboard avoidance is immediately accurate.
        scheduleTextFocusCheck()
    }

    func stop() {
        observerQueue.sync {
            self.layoutDebounceWork?.cancel()
            self.layoutDebounceWork = nil
            self.textDebounceWork?.cancel()
            self.textDebounceWork = nil
        }
        runOnMainSync {
            self.removeAxObserverMain()
            self.removeWorkspaceObserversMain()
        }
        stateLock.lock()
        observedPid = 0
        observedWindowId = kCGNullWindowID
        emittedClosedWindowId = kCGNullWindowID
        lastTextFocusSignature = ""
        stateLock.unlock()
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
        let appNotifications: [String] = [
            kAXFocusedWindowChangedNotification as String,
            kAXFocusedUIElementChangedNotification as String,
            kAXSelectedTextChangedNotification as String,
        ]
        for notif in appNotifications {
            _ = AXObserverAddNotification(observer, appElem, notif as CFString, selfPtr)
        }

        var winElem: AXUIElement? = nil
        if let wid = windowId, wid != kCGNullWindowID {
            let identity = StageWindowIdentity(id: wid, pid: pid)
            if let resolved = identity.resolve() {
                winElem = resolved
                let winNotifications: [String] = [
                    kAXUIElementDestroyedNotification as String,
                    kAXMovedNotification as String,
                    kAXResizedNotification as String,
                ]
                for notif in winNotifications {
                    _ = AXObserverAddNotification(observer, resolved, notif as CFString, selfPtr)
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
        self.emittedClosedWindowId = kCGNullWindowID
        stateLock.unlock()
    }

    private func removeAxObserverMain() {
        stateLock.lock()
        let obs = axObserver
        let appElem = axAppElement
        let winElem = axWindowElement
        axObserver = nil
        axAppElement = nil
        axWindowElement = nil
        stateLock.unlock()

        guard let observer = obs else { return }
        if let appElem {
            let appNotifications: [String] = [
                kAXFocusedWindowChangedNotification as String,
                kAXFocusedUIElementChangedNotification as String,
                kAXSelectedTextChangedNotification as String,
            ]
            for notif in appNotifications {
                _ = AXObserverRemoveNotification(observer, appElem, notif as CFString)
            }
        }
        if let winElem {
            let winNotifications: [String] = [
                kAXUIElementDestroyedNotification as String,
                kAXMovedNotification as String,
                kAXResizedNotification as String,
            ]
            for notif in winNotifications {
                _ = AXObserverRemoveNotification(observer, winElem, notif as CFString)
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
        let isEligible = app.activationPolicy == .regular ||
            (app.activationPolicy == .accessory && StageLauncher.isTopLevelUserAppPath(app.bundleURL?.path))
        guard isEligible else { return }
        let activatedPid = app.processIdentifier
        let appName = app.localizedName ?? ""
        let bundleId = app.bundleIdentifier ?? ""

        observerQueue.async { [weak self] in
            self?.checkFocusChangeInsideVirtualDisplay(pid: activatedPid, appName: appName, bundleId: bundleId)
        }
    }

    func handleAxNotification(element: AXUIElement, notification: String) {
        switch notification {
        case kAXUIElementDestroyedNotification:
            guard let target = StageRuntime.shared.currentTarget(),
                  let wid = target.windowID,
                  let pid = target.pid else {
                return
            }
            // Delay 120ms so apps transitioning from an Open-File / Splash / Login dialog into their main
            // document window (e.g. Preview opening a PDF after "打开") adopt the new window seamlessly
            // instead of kicking the user back to Launcher with "窗口已关闭".
            observerQueue.asyncAfter(deadline: .now() + .milliseconds(120)) { [weak self] in
                guard let self,
                      !StageRuntime.shared.hasInFlightOpenApp(),
                      let cur = StageRuntime.shared.currentTarget(),
                      cur.mode == "stage",
                      cur.windowID == wid,
                      cur.pid == pid else {
                    return
                }
                let ownerBundleId: String = runOnMainSync {
                    NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
                }
                // When a staged Gatekeeper / TCC system prompt is dismissed ("打开" / "允许"), wait up to 1.5s
                // for the newly unblocked target application window to appear and adopt it automatically.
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
                candidates.append(contentsOf: axCopyChildren(appAx, kAXWindowsAttribute as String))
                if let replacement = candidates.first(where: { win in
                    AXUIElementSetMessagingTimeout(win, 0.04)
                    guard let rwid = stageAXWindowID(win), rwid != wid else { return false }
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
                self.emitWindowClosedOnce(windowId: wid, pid: pid)
            }

        case kAXMovedNotification, kAXResizedNotification:
            scheduleLayoutReflow()

        case kAXFocusedWindowChangedNotification:
            observerQueue.async { [weak self] in
                guard let self,
                      let target = StageRuntime.shared.currentTarget(),
                      let pid = target.pid else {
                    return
                }
                let appMeta: (name: String, bundleId: String) = runOnMainSync {
                    let app = NSRunningApplication(processIdentifier: pid)
                    return (app?.localizedName ?? target.appName ?? "", app?.bundleIdentifier ?? target.bundleId ?? "")
                }
                self.checkFocusChangeInsideVirtualDisplay(pid: pid, appName: appMeta.name, bundleId: appMeta.bundleId)
                self.scheduleTextFocusCheck()
            }

        case kAXFocusedUIElementChangedNotification, kAXSelectedTextChangedNotification:
            scheduleTextFocusCheck()

        default:
            break
        }
    }

    // Never steal phone stage when user clicks an app on a physical display;
    // emit/adopt `focus_changed` when the newly focused standard window resides inside virtual display bounds
    // OR when a discrete phone interaction (tap / shortcut / menu invoke) just triggered a new window or app switch.
    private func checkFocusChangeInsideVirtualDisplay(pid: pid_t, appName: String, bundleId: String) {
        guard AXIsProcessTrusted(),
              !StageRuntime.shared.hasInFlightOpenApp(),
              let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              target.displayID != nil else {
            return
        }
        let appAx = stageAXApplication(pid)
        guard let focusedWin = stageAXElement(appAx, kAXFocusedWindowAttribute as String) else {
            return
        }
        AXUIElementSetMessagingTimeout(focusedWin, 0.05)
        guard (stageIsStandardWindow(focusedWin) || stageIsStageablePrimaryWindow(focusedWin)),
              let wid = stageAXWindowID(focusedWin),
              let bounds = axCopyBounds(focusedWin),
              stageValidFrame(bounds) else {
            return
        }

        if wid == target.windowID && pid == target.pid {
            return
        }

        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        let insideVirtual = target.displayBounds.contains(center)
        let recentRemoteAction = StageRuntime.shared.hasRecentRemoteInteraction(withinMs: 2_800)
        guard insideVirtual || recentRemoteAction else {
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

    private func scheduleLayoutReflow() {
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
            self.observerQueue.asyncAfter(deadline: .now() + .milliseconds(80), execute: work)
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

    private func axRangeBounds(_ element: AXUIElement) -> CGRect? {
        guard let rangeRef = stageAXValue(element, kAXSelectedTextRangeAttribute as String),
              CFGetTypeID(rangeRef) == AXValueGetTypeID() else {
            return nil
        }
        var boundsRef: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(
            element,
            kAXBoundsForRangeParameterizedAttribute as CFString,
            rangeRef,
            &boundsRef
        ) == .success,
              let value = boundsRef,
              CFGetTypeID(value) == AXValueGetTypeID() else {
            return nil
        }
        var rect = CGRect.zero
        guard AXValueGetValue(value as! AXValue, .cgRect, &rect),
              rect.origin.x.isFinite, rect.origin.y.isFinite,
              (rect.width > 0 || rect.height > 0) else {
            return nil
        }
        // Caret can have 0..1 width; give it a minimum 2pt visible box for normalization.
        return CGRect(x: rect.minX, y: rect.minY, width: max(2.0, rect.width), height: max(12.0, rect.height))
    }

    private func inspectAndEmitTextFocus() {
        guard AXIsProcessTrusted(),
              let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              let pid = target.pid else {
            return
        }

        let appAx = stageAXApplication(pid)
        var focused = false
        var caretNormRect: [String: Double]? = nil

        if let elem = stageAXElement(appAx, kAXFocusedUIElementAttribute as String) {
            AXUIElementSetMessagingTimeout(elem, 0.04)
            if isAxElementSecure(elem) {
                // Secure password field: report focused = true with element geometry only, NEVER read text!
                focused = true
                if let bounds = axCopyBounds(elem) {
                    caretNormRect = target.normalizeGlobalRect(bounds)
                }
            } else {
                let role = stageAXRole(elem)
                let isTextRole = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role) ||
                    (role == "AXWebArea" && axCopyBool(elem, "AXEditable") == true) ||
                    (role == "AXGroup" && axCopyBool(elem, "AXEditable") == true)
                if isTextRole {
                    focused = true
                    if let caretRect = axRangeBounds(elem),
                       let norm = target.normalizeGlobalRect(caretRect) {
                        caretNormRect = norm
                    } else if let bounds = axCopyBounds(elem),
                              let norm = target.normalizeGlobalRect(bounds) {
                        caretNormRect = norm
                    }
                }
            }
        }

        let sig: String
        if let r = caretNormRect {
            sig = "\(focused):\(Int((r["x"] ?? 0) * 2)):\(Int((r["y"] ?? 0) * 2)):\(Int((r["width"] ?? 0) * 2)):\(Int((r["height"] ?? 0) * 2))"
        } else {
            sig = "\(focused):none"
        }

        stateLock.lock()
        if sig == lastTextFocusSignature {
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
        if let caretNormRect {
            payload["caretNormRect"] = caretNormRect
        }
        writer.sendJsonObject(payload)
    }
}
