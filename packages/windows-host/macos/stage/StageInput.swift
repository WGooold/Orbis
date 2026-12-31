import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

// MARK: - Stage Input Coordinator (Virtual Display Trust Boundary, Smooth ScrollPhase, ASCII Keyboard, Text Commit)

final class StageInput: @unchecked Sendable {
    static let shared = StageInput()

    private struct KeyboardSourceJournal: Codable {
        let sourceID: String
    }

    private let keyboardLock = NSLock()
    private var savedKeyboardSource: TISInputSource? = nil
    private let axCaretLock = NSLock()
    private var lastAxCaretSnapshot: (pid: pid_t, value: String, caretUtf16: Int)? = nil
    private let keyboardJournalUrl: URL = {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".orbis", isDirectory: true)
            .appendingPathComponent("stage-keyboard-source.json")
    }()

    // Scroll phase & 120 Hz native momentum physics state (serialized via `scrollLock` across `inputQueue` & `momentumQueue`).
    private let scrollLock = NSRecursiveLock()
    private let momentumQueue = DispatchQueue(label: "com.orbis.desktop.stage.momentum", qos: .userInteractive)
    private var scrollResidualX: Double = 0.0
    private var scrollResidualY: Double = 0.0
    private var touchScrolling: Bool = false
    private var momentumScrolling: Bool = false
    private var scrollPid: pid_t? = nil
    private var scrollPoint: CGPoint? = nil
    private var scrollIsStageActive: Bool = false
    private var momentumTimer: DispatchSourceTimer? = nil
    private var momentumGeneration: UInt64 = 0
    private var momentumVelocityX: Double = 0.0
    private var momentumVelocityY: Double = 0.0
    private var momentumStartedAtNs: UInt64 = 0
    private var momentumLastTickNs: UInt64 = 0

    // ADR-0157 §2.4: Native 120 Hz (8 ms) trackpad exponential deceleration constants.
    private static let nativeMomentumTickMs: Int = 8
    private static let nativeMomentumDecayLambda: Double = 4.0
    private static let nativeMomentumMinStartSpeed: Double = 80.0
    private static let nativeMomentumStopSpeed: Double = 28.0
    private static let nativeMomentumMaxVelocity: Double = 48_000.0
    private static let nativeMomentumMaxDurationSec: Double = 2.4

    // Reactive frontmost PID cache so `inputQueue` never stalls on `DispatchQueue.main.sync` or AX IPC.
    private let frontPidLock = NSLock()
    private var cachedFrontmostPid: pid_t = 0
    private var workspaceTrackerInstalled = false
    private var workspaceObserverTokens: [NSObjectProtocol] = []
    private let activateQueue = DispatchQueue(label: "com.orbis.desktop.stage.activate", qos: .userInteractive)

    // MARK: - Virtual Display Foreground Trust Boundary

    private func ensureFrontmostTrackerInstalled() {
        frontPidLock.lock()
        let alreadyInstalled = workspaceTrackerInstalled
        if !alreadyInstalled {
            workspaceTrackerInstalled = true
        }
        frontPidLock.unlock()
        guard !alreadyInstalled else { return }

        let installBlock = { [weak self] in
            guard let self else { return }
            let initialPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
            self.frontPidLock.lock()
            if self.cachedFrontmostPid == 0 {
                self.cachedFrontmostPid = initialPid
            }
            self.frontPidLock.unlock()
            let nc = NSWorkspace.shared.notificationCenter
            let actTok = nc.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification,
                object: nil,
                queue: .main
            ) { [weak self] note in
                guard let self,
                      let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                    return
                }
                let nextPid = app.processIdentifier
                self.frontPidLock.lock()
                self.cachedFrontmostPid = nextPid
                self.frontPidLock.unlock()
            }
            let clearIfMatches: (Notification) -> Void = { [weak self] note in
                guard let self,
                      let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                    return
                }
                let endedPid = app.processIdentifier
                self.frontPidLock.lock()
                if self.cachedFrontmostPid == endedPid {
                    self.cachedFrontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
                }
                self.frontPidLock.unlock()
            }
            let deactTok = nc.addObserver(forName: NSWorkspace.didDeactivateApplicationNotification, object: nil, queue: .main, using: clearIfMatches)
            let hideTok = nc.addObserver(forName: NSWorkspace.didHideApplicationNotification, object: nil, queue: .main, using: clearIfMatches)
            let termTok = nc.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main, using: clearIfMatches)
            self.workspaceObserverTokens = [actTok, deactTok, hideTok, termTok]
        }
        if Thread.isMainThread {
            installBlock()
        } else {
            DispatchQueue.main.async(execute: installBlock)
        }
    }

    private func currentFrontmostPidFast() -> pid_t {
        ensureFrontmostTrackerInstalled()
        frontPidLock.lock()
        let cached = cachedFrontmostPid
        frontPidLock.unlock()
        return cached
    }

    /// Fast activation on discrete pointer down/click/drag when target app is not frontmost.
    /// Returns immediately with zero cursor warps or AX writes when the target app is already active,
    /// so tapping a text field never clobbers its newly acquired first-responder focus.
    func ensureTargetActiveFastIfNeeded(target: StageCaptureTarget) {
        guard let pid = target.pid, pid > 0 else { return }
        let overlayDismissed = stageDismissSystemWindowOverlaysIfNeeded(timeoutMs: 780)
        if !overlayDismissed, NSRunningApplication(processIdentifier: pid)?.isActive == true {
            frontPidLock.lock()
            cachedFrontmostPid = pid
            frontPidLock.unlock()
            return
        }

        StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle(in: target.globalShownArea)
        let didActivate: Bool = runOnMainSync {
            NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps]) ?? false
        }
        if didActivate {
            frontPidLock.lock()
            cachedFrontmostPid = pid
            frontPidLock.unlock()
        }
        if let wid = target.windowID {
            activateQueue.async {
                guard AXIsProcessTrusted() else { return }
                let appAx = stageAXApplication(pid)
                _ = AXUIElementSetAttributeValue(appAx, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
                let identity = StageWindowIdentity(id: wid, pid: pid)
                if let win = identity.resolve() {
                    if axCopyBool(win, kAXMainAttribute as String) != true {
                        _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
                    }
                    if let childSheet = stageFindAttachedSheet(window: win, pid: pid) {
                        _ = AXUIElementSetAttributeValue(childSheet, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                        _ = AXUIElementPerformAction(childSheet, kAXRaiseAction as CFString)
                    } else {
                        // Never overwrite `kAXFocusedAttribute` on `win` if an inner control (e.g. `AXTextArea`) is already focused!
                        let existingFocus = stageAXElement(appAx, kAXFocusedUIElementAttribute as String)
                        let existingRole = existingFocus.map(stageAXRole) ?? ""
                        if existingFocus == nil || existingRole == "AXWindow" || existingRole == "AXApplication" {
                            _ = AXUIElementSetAttributeValue(win, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                        }
                        _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
                    }
                }
            }
        }
    }

    /// Promotes a target process to frontmost via SkyLight `_SLPSSetFrontProcessWithOptions` when physical Mac input
    /// is idle (`>= 350ms`), working around macOS 14+ ignoring `NSRunningApplication.activate` from `.accessory` helpers.
    @discardableResult
    private func forceActivateProcessIfPhysicalIdle(pid: pid_t, windowId: CGWindowID?) -> Bool {
        guard pid > 0, StageRuntime.shared.physicalInputIdleMs() >= 350 else { return false }
        typealias GetPsnFn = @convention(c) (pid_t, UnsafeMutablePointer<UInt32>) -> OSStatus
        typealias SetFrontFn = @convention(c) (UnsafePointer<UInt32>, UInt32, UInt32) -> CGError
        let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
        guard let getSym = dlsym(rtldDefault, "GetProcessForPID"),
              let setSym = dlsym(rtldDefault, "_SLPSSetFrontProcessWithOptions") else {
            return false
        }
        let getPsn = unsafeBitCast(getSym, to: GetPsnFn.self)
        let setFront = unsafeBitCast(setSym, to: SetFrontFn.self)
        var psn: [UInt32] = [0, 0]
        guard getPsn(pid, &psn) == noErr else { return false }
        let kCPSUserGenerated: UInt32 = 0x200
        return psn.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return false }
            return setFront(base, windowId ?? 0, kCPSUserGenerated) == .success
        }
    }

    /// Ensures the active Stage app & window (or its attached modal `AXSheet`!) hold key focus before posting
    /// `.cghidEventTap` keyboard shortcuts or fallback Unicode keystrokes, waiting boundedly until `isActive`.
    func ensureKeyboardTargetFocusedIfNeeded(target: StageCaptureTarget) {
        guard let pid = target.pid, pid > 0 else { return }
        let overlayDismissed = stageDismissSystemWindowOverlaysIfNeeded(timeoutMs: 780)
        var didActivate = overlayDismissed
        let isCurrentlyFront: Bool = runOnMainSync {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        }
        let runningApp: NSRunningApplication? = runOnMainSync {
            NSRunningApplication(processIdentifier: pid)
        }
        if overlayDismissed || !isCurrentlyFront || runningApp?.isActive != true {
            StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle(in: target.globalShownArea)
            _ = forceActivateProcessIfPhysicalIdle(pid: pid, windowId: target.windowID)
            let activated = runOnMainSync {
                runningApp?.activate(options: [.activateIgnoringOtherApps]) ?? false
            }
            if activated {
                frontPidLock.lock()
                cachedFrontmostPid = pid
                frontPidLock.unlock()
            }
            if AXIsProcessTrusted() {
                _ = AXUIElementSetAttributeValue(stageAXApplication(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            }
            _ = stageWait(until: monotonicMillis() + 140, pollMs: 8) {
                if runningApp?.isTerminated == true { return true }
                return runOnMainSync { NSWorkspace.shared.frontmostApplication?.processIdentifier == pid }
            }
            didActivate = true
        }
        if AXIsProcessTrusted(), let wid = target.windowID {
            let appAx = stageAXApplication(pid)
            let curFocusedWin = stageAXElement(appAx, kAXFocusedWindowAttribute as String)
            if didActivate || curFocusedWin == nil || target.hadAttachedPanel,
               let win = StageWindowIdentity(id: wid, pid: pid).resolve() {
                if let childSheet = stageFindAttachedSheet(window: win, pid: pid) {
                    let sheetFocused = (curFocusedWin != nil && CFEqual(curFocusedWin!, childSheet)) ||
                        axCopyBool(childSheet, kAXFocusedAttribute as String) == true
                    if !sheetFocused {
                        _ = AXUIElementSetAttributeValue(childSheet, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                        _ = AXUIElementPerformAction(childSheet, kAXRaiseAction as CFString)
                        didActivate = true
                    }
                } else if curFocusedWin == nil {
                    StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle(in: target.globalShownArea)
                    if axCopyBool(win, kAXMainAttribute as String) != true {
                        _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
                    }
                    let existingFocus = stageAXElement(appAx, kAXFocusedUIElementAttribute as String)
                    let existingRole = existingFocus.map(stageAXRole) ?? ""
                    if existingFocus == nil || existingRole == "AXWindow" || existingRole == "AXApplication" {
                        _ = AXUIElementSetAttributeValue(win, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    }
                    _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
                    didActivate = true
                }
            }
        }
        if didActivate {
            usleep(14_000)
        }
    }

    /// Maps normalized `[0..1000]` or relative pointer coordinates inside the active Stage virtual display `shownArea`.
    func resolveStageMousePoint(_ ev: [String: Any], target: StageCaptureTarget) -> CGPoint {
        let area = target.globalShownArea
        if let normX = (ev["normX"] as? NSNumber)?.doubleValue,
           let normY = (ev["normY"] as? NSNumber)?.doubleValue {
            let pt = target.mapNormalizedPoint(normX: normX, normY: normY)
            StageCursor.shared.recordGlobalPoint(pt, in: area)
            return pt
        }
        if let gx = (ev["x"] as? NSNumber)?.doubleValue,
           let gy = (ev["y"] as? NSNumber)?.doubleValue {
            var pt = CGPoint(x: gx, y: gy)
            if let dispId = target.displayID {
                let dispBounds = CGDisplayBounds(dispId)
                if dispBounds.width > 0, !dispBounds.contains(pt) {
                    let candidate = CGPoint(x: dispBounds.minX + gx, y: dispBounds.minY + gy)
                    if dispBounds.contains(candidate) {
                        pt = candidate
                    }
                }
            }
            if area.insetBy(dx: -1.0, dy: -1.0).contains(pt) {
                StageCursor.shared.recordGlobalPoint(pt, in: area)
            }
            return pt
        }
        let liveCur = CGEvent(source: nil)?.location
        let base: CGPoint = {
            if let liveCur, area.insetBy(dx: -1.0, dy: -1.0).contains(liveCur) {
                return liveCur
            }
            return StageCursor.shared.globalPoint(in: area)
        }()
        if ev["deltaX"] != nil || ev["deltaY"] != nil {
            let dx = (ev["deltaX"] as? NSNumber)?.doubleValue ?? 0.0
            let dy = (ev["deltaY"] as? NSNumber)?.doubleValue ?? 0.0
            let nx = max(Double(area.minX), min(Double(area.maxX - 1), Double(base.x) + dx))
            let ny = max(Double(area.minY), min(Double(area.maxY - 1), Double(base.y) + dy))
            let pt = CGPoint(x: nx, y: ny)
            StageCursor.shared.recordGlobalPoint(pt, in: area)
            return pt
        }
        StageCursor.shared.recordGlobalPoint(base, in: area)
        return base
    }

    // MARK: - Smooth Scroll with `scrollPhase` & 120 Hz Native Momentum Physics (`host.desktop.momentum.v1`)

    private func cancelNativeMomentumTimerLocked() {
        momentumGeneration &+= 1
        momentumTimer?.cancel()
        momentumTimer = nil
        momentumVelocityX = 0.0
        momentumVelocityY = 0.0
        momentumStartedAtNs = 0
        momentumLastTickNs = 0
    }

    func endActiveScroll(source: CGEventSource?, flags: CGEventFlags = []) {
        scrollLock.lock()
        defer { scrollLock.unlock() }
        cancelNativeMomentumTimerLocked()
        guard touchScrolling || momentumScrolling else { return }
        if let scrollEv = CGEvent(
            scrollWheelEvent2Source: source,
            units: .pixel,
            wheelCount: 2,
            wheel1: 0,
            wheel2: 0,
            wheel3: 0
        ) {
            scrollEv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
            scrollEv.flags = flags
            scrollEv.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            scrollEv.setIntegerValueField(.scrollWheelEventScrollPhase, value: touchScrolling ? 4 : 0)
            scrollEv.setIntegerValueField(.scrollWheelEventMomentumPhase, value: momentumScrolling ? 3 : 0)
            if let pt = scrollPoint {
                scrollEv.location = pt
            }
            if let pid = scrollPid, pid > 0 {
                scrollEv.postToPid(pid)
            } else {
                scrollEv.post(tap: .cghidEventTap)
            }
        }
        touchScrolling = false
        momentumScrolling = false
        scrollResidualX = 0.0
        scrollResidualY = 0.0
        scrollPid = nil
        scrollPoint = nil
        scrollIsStageActive = false
    }

    private func startNativeMomentumLocked(
        velocityX: Double,
        velocityY: Double,
        point: CGPoint?,
        isStageActive: Bool,
        targetPid: pid_t?
    ) {
        cancelNativeMomentumTimerLocked()
        let clampedVx = max(-Self.nativeMomentumMaxVelocity, min(Self.nativeMomentumMaxVelocity, velocityX))
        let clampedVy = max(-Self.nativeMomentumMaxVelocity, min(Self.nativeMomentumMaxVelocity, velocityY))
        guard hypot(clampedVx, clampedVy) >= Self.nativeMomentumMinStartSpeed else {
            return
        }

        let nowNs = DispatchTime.now().uptimeNanoseconds
        momentumGeneration &+= 1
        let expectedGen = momentumGeneration
        momentumVelocityX = clampedVx
        momentumVelocityY = clampedVy
        momentumStartedAtNs = nowNs
        momentumLastTickNs = nowNs
        scrollPid = targetPid
        scrollPoint = isStageActive ? point : nil
        scrollIsStageActive = isStageActive
        scrollResidualX = 0.0
        scrollResidualY = 0.0

        let timer = DispatchSource.makeTimerSource(queue: momentumQueue)
        timer.schedule(
            deadline: .now() + .milliseconds(Self.nativeMomentumTickMs),
            repeating: .milliseconds(Self.nativeMomentumTickMs),
            leeway: .milliseconds(1)
        )
        timer.setEventHandler { [weak self] in
            self?.tickNativeMomentum(expectedGen: expectedGen)
        }
        momentumTimer = timer
        timer.resume()
    }

    private func tickNativeMomentum(expectedGen: UInt64) {
        scrollLock.lock()
        defer { scrollLock.unlock() }
        guard expectedGen == momentumGeneration, momentumTimer != nil else { return }

        let nowNs = DispatchTime.now().uptimeNanoseconds
        let rawDt = momentumLastTickNs > 0 && nowNs > momentumLastTickNs
            ? Double(nowNs - momentumLastTickNs) / 1_000_000_000.0
            : Double(Self.nativeMomentumTickMs) / 1_000.0
        let dt = max(0.001, min(0.050, rawDt))
        momentumLastTickNs = nowNs

        let totalElapsedSec = momentumStartedAtNs > 0 && nowNs > momentumStartedAtNs
            ? Double(nowNs - momentumStartedAtNs) / 1_000_000_000.0
            : 0.0

        // Exact analytical integration of v(t) = v0 * exp(-lambda * t) over [0, dt] so minor scheduling
        // jitter never alters coast distance or injects velocity discontinuities.
        let lambda = Self.nativeMomentumDecayLambda
        let decay = exp(-lambda * dt)
        let integralScale = (1.0 - decay) / lambda
        let rawSx = momentumVelocityX * integralScale
        let rawSy = momentumVelocityY * integralScale
        momentumVelocityX *= decay
        momentumVelocityY *= decay

        let remainingSpeed = hypot(momentumVelocityX, momentumVelocityY)
        let shouldFinish = remainingSpeed < Self.nativeMomentumStopSpeed || totalElapsedSec >= Self.nativeMomentumMaxDurationSec

        let accX = rawSx + scrollResidualX
        let accY = rawSy + scrollResidualY
        let sx = Int32(accX.rounded())
        let sy = Int32(accY.rounded())
        scrollResidualX = accX - Double(sx)
        scrollResidualY = accY - Double(sy)

        let source = CGEventSource(stateID: .hidSystemState)
        if scrollIsStageActive {
            StageRuntime.shared.recordRemotePointerActivity()
        }

        if sx != 0 || sy != 0 || !momentumScrolling {
            if let scrollEv = CGEvent(
                scrollWheelEvent2Source: source,
                units: .pixel,
                wheelCount: 2,
                wheel1: sy,
                wheel2: sx,
                wheel3: 0
            ) {
                let momentumPhaseVal: Int64 = momentumScrolling ? 2 : 1
                momentumScrolling = true
                scrollEv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                scrollEv.flags = []
                scrollEv.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                scrollEv.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: rawSy)
                scrollEv.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2, value: rawSx)
                scrollEv.setIntegerValueField(.scrollWheelEventPointDeltaAxis1, value: Int64(sy))
                scrollEv.setIntegerValueField(.scrollWheelEventPointDeltaAxis2, value: Int64(sx))
                scrollEv.setIntegerValueField(.scrollWheelEventScrollPhase, value: 0)
                scrollEv.setIntegerValueField(.scrollWheelEventMomentumPhase, value: momentumPhaseVal)
                if let pt = scrollPoint {
                    scrollEv.location = pt
                }
                if let pid = scrollPid, pid > 0 {
                    scrollEv.postToPid(pid)
                } else {
                    scrollEv.post(tap: .cghidEventTap)
                }
            }
        }

        if shouldFinish {
            cancelNativeMomentumTimerLocked()
            if momentumScrolling {
                if let endEv = CGEvent(
                    scrollWheelEvent2Source: source,
                    units: .pixel,
                    wheelCount: 2,
                    wheel1: 0,
                    wheel2: 0,
                    wheel3: 0
                ) {
                    endEv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                    endEv.flags = []
                    endEv.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                    endEv.setIntegerValueField(.scrollWheelEventScrollPhase, value: 0)
                    endEv.setIntegerValueField(.scrollWheelEventMomentumPhase, value: 3)
                    if let pt = scrollPoint {
                        endEv.location = pt
                    }
                    if let pid = scrollPid, pid > 0 {
                        endEv.postToPid(pid)
                    } else {
                        endEv.post(tap: .cghidEventTap)
                    }
                }
            }
            momentumScrolling = false
            scrollResidualX = 0.0
            scrollResidualY = 0.0
            scrollPid = nil
            scrollPoint = nil
            scrollIsStageActive = false
        }
    }

    func postSmoothScroll(
        ev: [String: Any],
        point: CGPoint,
        flags: CGEventFlags,
        source: CGEventSource?,
        isStageActive: Bool,
        hasHeldMouseButtons: Bool = false,
        targetPid: pid_t?
    ) -> Bool {
        scrollLock.lock()
        defer { scrollLock.unlock() }

        let phase = (ev["scrollPhase"] as? String)?.lowercased()
        let moveFirst = isStageActive
            ? (phase == nil || phase == "began")
            : (ev["normX"] != nil && ev["normY"] != nil)

        if targetPid == nil && moveFirst && !hasHeldMouseButtons {
            if let moveEv = CGEvent(
                mouseEventSource: source,
                mouseType: .mouseMoved,
                mouseCursorPosition: point,
                mouseButton: .left
            ) {
                moveEv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                moveEv.flags = flags
                moveEv.post(tap: .cghidEventTap)
            }
        }

        // Any incoming client scroll event cancels an active Host-driven momentum timer immediately (< 1 ms)
        // before computing the next phase transition.
        if phase != "momentum" && momentumTimer != nil {
            cancelNativeMomentumTimerLocked()
        }

        if phase == nil || phase == "began" || phase == "ended" || phase == "cancelled" {
            scrollResidualX = 0.0
            scrollResidualY = 0.0
        }

        let rawSy = (ev["scrollY"] as? NSNumber)?.doubleValue ?? 0.0
        let rawSx = (ev["scrollX"] as? NSNumber)?.doubleValue ?? 0.0
        let accY = rawSy + scrollResidualY
        let accX = rawSx + scrollResidualX
        let sy = Int32(accY.rounded())
        let sx = Int32(accX.rounded())
        scrollResidualY = accY - Double(sy)
        scrollResidualX = accX - Double(sx)

        guard let scrollEv = CGEvent(
            scrollWheelEvent2Source: source,
            units: .pixel,
            wheelCount: 2,
            wheel1: sy,
            wheel2: sx,
            wheel3: 0
        ) else {
            return false
        }

        scrollEv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        scrollEv.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        scrollEv.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: rawSy)
        scrollEv.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2, value: rawSx)
        scrollEv.setIntegerValueField(.scrollWheelEventPointDeltaAxis1, value: Int64(sy))
        scrollEv.setIntegerValueField(.scrollWheelEventPointDeltaAxis2, value: Int64(sx))

        if let phase {
            if (touchScrolling || momentumScrolling) && (scrollPid != targetPid || phase == "began") {
                endActiveScroll(source: source, flags: flags)
            }
            scrollPid = targetPid
            scrollIsStageActive = isStageActive
            let touchVal: Int64
            let momentumVal: Int64
            switch phase {
            case "momentum":
                cancelNativeMomentumTimerLocked()
                if touchScrolling { endActiveScroll(source: source, flags: flags) }
                touchVal = 0
                momentumVal = momentumScrolling ? 2 : 1
                momentumScrolling = true
            case "ended", "cancelled":
                touchVal = touchScrolling ? (phase == "ended" ? 4 : 8) : 0
                momentumVal = momentumScrolling ? 3 : 0
                touchScrolling = false
                momentumScrolling = false
                scrollResidualX = 0.0
                scrollResidualY = 0.0
            default: // "began" | "changed"
                if momentumScrolling { endActiveScroll(source: source, flags: flags) }
                touchVal = touchScrolling ? 2 : 1
                momentumVal = 0
                touchScrolling = true
            }
            scrollEv.setIntegerValueField(.scrollWheelEventScrollPhase, value: touchVal)
            scrollEv.setIntegerValueField(.scrollWheelEventMomentumPhase, value: momentumVal)
        } else if touchScrolling || momentumScrolling {
            endActiveScroll(source: source, flags: flags)
        }

        if isStageActive {
            scrollEv.location = point
            scrollPoint = point
        } else {
            scrollPoint = nil
        }

        scrollEv.flags = flags
        if let pid = targetPid, pid > 0 {
            scrollEv.postToPid(pid)
        } else {
            scrollEv.post(tap: .cghidEventTap)
        }

        // ADR-0157 §2.4: On touch lift (`scrollPhase == "ended"`), if the client handed off release velocity
        // (`velocityX` / `velocityY` in logical pixel deltas/sec), drive a jitter-free local 120 Hz momentum loop.
        if phase == "ended" {
            let vx = (ev["velocityX"] as? NSNumber)?.doubleValue ?? 0.0
            let vy = (ev["velocityY"] as? NSNumber)?.doubleValue ?? 0.0
            if vx.isFinite && vy.isFinite && (vx != 0.0 || vy != 0.0) {
                startNativeMomentumLocked(
                    velocityX: vx,
                    velocityY: vy,
                    point: isStageActive ? point : nil,
                    isStageActive: isStageActive,
                    targetPid: targetPid
                )
            }
        }
        return true
    }

    // MARK: - ASCII Keyboard Input Source Persistence & Recovery

    private func writeKeyboardJournal(sourceID: String) {
        let dir = keyboardJournalUrl.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(KeyboardSourceJournal(sourceID: sourceID)) {
            try? data.write(to: keyboardJournalUrl, options: .atomic)
        }
    }

    private func clearKeyboardJournal() {
        try? FileManager.default.removeItem(at: keyboardJournalUrl)
    }

    func recoverStaleKeyboardSource() {
        guard let data = try? Data(contentsOf: keyboardJournalUrl),
              let saved = try? JSONDecoder().decode(KeyboardSourceJournal.self, from: data),
              !saved.sourceID.isEmpty else {
            return
        }
        runOnMainSync {
            let props = [kTISPropertyInputSourceID as String: saved.sourceID] as CFDictionary
            if let list = TISCreateInputSourceList(props, true)?.takeRetainedValue(),
               CFArrayGetCount(list) > 0,
               let ptr = CFArrayGetValueAtIndex(list, 0) {
                let source = Unmanaged<TISInputSource>.fromOpaque(ptr).takeUnretainedValue()
                _ = TISSelectInputSource(source)
            }
            self.clearKeyboardJournal()
        }
    }

    func setStageAsciiKeyboard(_ enabled: Bool) {
        runOnMainSync {
            self.keyboardLock.lock()
            defer { self.keyboardLock.unlock() }

            if enabled {
                guard self.savedKeyboardSource == nil else { return }
                guard let current = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
                      let ascii = TISCopyCurrentASCIICapableKeyboardInputSource()?.takeRetainedValue(),
                      !CFEqual(current, ascii),
                      let rawID = TISGetInputSourceProperty(current, kTISPropertyInputSourceID) else {
                    return
                }
                let sourceID = Unmanaged<CFString>.fromOpaque(rawID).takeUnretainedValue() as String
                self.writeKeyboardJournal(sourceID: sourceID)
                if TISSelectInputSource(ascii) == noErr {
                    self.savedKeyboardSource = current
                } else {
                    self.clearKeyboardJournal()
                }
            } else {
                guard let saved = self.savedKeyboardSource else { return }
                _ = TISSelectInputSource(saved)
                self.savedKeyboardSource = nil
                self.clearKeyboardJournal()
            }
        }
    }

    // MARK: - `stage.text.commit` (Atomic AX Replace or Fast HID Backspace + Unicode Injection)

    private func sendHidKey(_ code: CGKeyCode, source: CGEventSource?, targetPid: pid_t? = nil) -> Bool {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else {
            return false
        }
        down.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        up.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        down.flags = []
        up.flags = []
        if let pid = targetPid, pid > 0 {
            down.postToPid(pid)
            up.postToPid(pid)
        } else {
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
        return true
    }

    private func sendUnicodeText(_ text: String, source: CGEventSource?, targetPid: pid_t? = nil) -> Bool {
        if text.isEmpty { return true }
        var events: [CGEvent] = []

        func appendPair(_ code: CGKeyCode, _ units: [UInt16] = []) -> Bool {
            for isDown in [true, false] {
                guard let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: isDown) else {
                    return false
                }
                ev.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                ev.flags = []
                if !units.isEmpty {
                    units.withUnsafeBufferPointer { buf in
                        ev.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                    }
                }
                events.append(ev)
            }
            return true
        }

        var chunk: [UInt16] = []
        func flushChunk() -> Bool {
            guard !chunk.isEmpty else { return true }
            let ok = appendPair(0, chunk)
            chunk.removeAll(keepingCapacity: true)
            return ok
        }

        var prevCR = false
        for scalar in text.unicodeScalars {
            if scalar.value == 0x0D { // \r
                guard flushChunk(), appendPair(36) else { return false }
                prevCR = true
                continue
            }
            if scalar.value == 0x0A { // \n
                if prevCR {
                    prevCR = false
                    continue
                }
                guard flushChunk(), appendPair(36) else { return false }
                continue
            }
            prevCR = false
            if scalar.value == 0x09 { // \t
                guard flushChunk(), appendPair(48) else { return false }
                continue
            }
            let units = Array(String(scalar).utf16)
            if chunk.count + units.count > 16 {
                guard flushChunk() else { return false }
            }
            chunk.append(contentsOf: units)
        }
        guard flushChunk() else { return false }

        for (idx, ev) in events.enumerated() {
            if let pid = targetPid, pid > 0 {
                ev.postToPid(pid)
            } else {
                ev.post(tap: .cghidEventTap)
            }
            if idx + 1 < events.count {
                usleep(1_200)
            }
        }
        return true
    }

    private static let axDirectEditableRoles: Set<String> = [
        "AXTextArea",
        "AXTextField",
        "AXSearchField",
        "AXComboBox",
    ]

    private func findUniqueEditableElement(in root: AXUIElement, maxDepth: Int = 7) -> AXUIElement? {
        var matches: [AXUIElement] = []
        var budget = 56
        func walk(_ node: AXUIElement, _ depth: Int) {
            if depth > maxDepth || budget <= 0 || matches.count > 1 { return }
            budget -= 1
            AXUIElementSetMessagingTimeout(node, 0.03)
            let role = stageAXRole(node)
            let enabled = axCopyBool(node, kAXEnabledAttribute as String) != false
            if enabled {
                if Self.axDirectEditableRoles.contains(role) || axCopyBool(node, "AXEditable") == true {
                    matches.append(node)
                    return
                }
                if let editRoot = stageAXElement(node, "AXHighestEditableAncestor")
                    ?? stageAXElement(node, "AXEditableAncestor"),
                   CFEqual(editRoot, node) {
                    matches.append(node)
                    return
                }
            }
            for child in axCopyChildren(node).prefix(14) {
                walk(child, depth + 1)
                if matches.count > 1 { return }
            }
        }
        walk(root, 0)
        return matches.count == 1 ? matches[0] : nil
    }

    private func resolveFocusedEditableElement(for target: StageCaptureTarget?) -> AXUIElement? {
        if let target, target.mode == "stage", let pid = target.pid, pid > 0 {
            let appAx = stageAXApplication(pid)
            let resolvedWin = target.windowID.flatMap { StageWindowIdentity(id: $0, pid: pid).resolve() }
            if let focused = stageUnwrapFocusedLeafElement(from: appAx, windowFallback: resolvedWin) {
                AXUIElementSetMessagingTimeout(focused, 0.04)
                let role = stageAXRole(focused)
                if role != "AXWindow" && role != "AXApplication" && role != "AXWebArea" {
                    return focused
                }
            }
            // If user opened soft keyboard directly via [⌨️] without tapping the input box first,
            // auto-focus a unique editable input box inside the staged window (e.g. Gemini's prompt box).
            if let win = resolvedWin {
                let searchRoot = stageFindAttachedSheet(window: win, pid: pid) ?? win
                if let uniqueInput = findUniqueEditableElement(in: searchRoot) {
                    _ = AXUIElementSetAttributeValue(uniqueInput, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    return uniqueInput
                }
            }
            return nil
        }
        return stageUnwrapFocusedLeafElement(from: AXUIElementCreateSystemWide())
    }

    private func recordAxCaret(element: AXUIElement, value: String, caretUtf16: Int) {
        var owner: pid_t = 0
        _ = AXUIElementGetPid(element, &owner)
        let clamped = max(0, min(value.utf16.count, caretUtf16))
        axCaretLock.lock()
        lastAxCaretSnapshot = (pid: owner, value: value, caretUtf16: clamped)
        axCaretLock.unlock()
    }

    private func readRecordedAxCaret(element: AXUIElement, currentValue: String) -> Int? {
        var owner: pid_t = 0
        _ = AXUIElementGetPid(element, &owner)
        axCaretLock.lock()
        let snap = lastAxCaretSnapshot
        axCaretLock.unlock()
        guard let snap, snap.pid == owner, snap.value == currentValue,
              snap.caretUtf16 >= 0, snap.caretUtf16 <= currentValue.utf16.count else {
            return nil
        }
        return snap.caretUtf16
    }

    /// Attempts direct atomic AX insertion for `backspacesBefore == 0` on standard in-process native editable
    /// non-secure fields (skips multi-process Web/DOM nodes whose `AXSetValue` updates `AXValue` asynchronously
    /// over IPC and requires authentic DOM `beforeinput`/`input` HID key events).
    private func tryAxInsert(text: String, in element: AXUIElement) -> Bool {
        guard !text.isEmpty,
              !text.contains("\n"),
              !text.contains("\r"),
              !text.contains("\t"),
              !isAxElementOrAncestorSecure(element).secure,
              !stageIsWebDomAxElement(element) else {
            return false
        }
        let role = stageAXRole(element)
        guard Self.axDirectEditableRoles.contains(role) else { return false }
        let beforeVal = axCopyString(element, kAXValueAttribute as String)
        let beforeCount = (stageAXValue(element, kAXNumberOfCharactersAttribute as String) as? NSNumber)?.intValue
        var rawRange: CFTypeRef?
        var origRange = CFRange(location: -1, length: 0)
        if AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, &rawRange) == .success,
           let rawRange,
           CFGetTypeID(rawRange) == AXValueGetTypeID() {
            _ = AXValueGetValue(rawRange as! AXValue, .cfRange, &origRange)
        }

        let textAttr = kAXSelectedTextAttribute as CFString
        var textWritable = DarwinBoolean(false)
        if AXUIElementIsAttributeSettable(element, textAttr, &textWritable) == .success,
           textWritable.boolValue,
           AXUIElementSetAttributeValue(element, textAttr, text as CFString) == .success {
            if let beforeVal, let afterVal = axCopyString(element, kAXValueAttribute as String), afterVal != beforeVal {
                let nextCaret: Int
                if afterVal == beforeVal + text {
                    nextCaret = afterVal.utf16.count
                } else if origRange.location >= 0 && origRange.location <= beforeVal.utf16.count {
                    nextCaret = min(afterVal.utf16.count, origRange.location + text.utf16.count)
                } else {
                    nextCaret = afterVal.utf16.count
                }
                recordAxCaret(element: element, value: afterVal, caretUtf16: nextCaret)
                return true
            }
            if let beforeCount,
               let afterCount = (stageAXValue(element, kAXNumberOfCharactersAttribute as String) as? NSNumber)?.intValue,
               afterCount != beforeCount {
                return true
            }
        }

        // Direct `kAXValueAttribute` splice fallback if an inactive view ignored `kAXSelectedTextAttribute`.
        var valWritable = DarwinBoolean(false)
        if let beforeVal,
           AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &valWritable) == .success,
           valWritable.boolValue {
            let anchorUtf16: Int = {
                if origRange.location > 0 && origRange.location <= beforeVal.utf16.count {
                    return origRange.location
                }
                if let saved = readRecordedAxCaret(element: element, currentValue: beforeVal) {
                    return saved
                }
                return beforeVal.utf16.count
            }()
            if let idx = beforeVal.utf16.index(beforeVal.utf16.startIndex, offsetBy: anchorUtf16, limitedBy: beforeVal.utf16.endIndex),
               let pos = idx.samePosition(in: beforeVal) {
                let prefix = String(beforeVal[..<pos])
                let suffix = String(beforeVal[pos...])
                let spliced = prefix + text + suffix
                if AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, spliced as CFString) == .success,
                   axCopyString(element, kAXValueAttribute as String) == spliced {
                    let nextCaret = prefix.utf16.count + text.utf16.count
                    var nextRng = CFRange(location: nextCaret, length: 0)
                    if let axRng = AXValueCreate(.cfRange, &nextRng) {
                        _ = AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, axRng)
                    }
                    recordAxCaret(element: element, value: spliced, caretUtf16: nextCaret)
                    return true
                }
            }
        }
        return false
    }

    /// Attempts atomic AX replacement for `backspacesBefore > 0` on standard in-process native editable non-secure fields.
    private func tryAxReplace(text: String, backspaces: Int, in element: AXUIElement) -> Bool {
        guard !isAxElementOrAncestorSecure(element).secure,
              !stageIsWebDomAxElement(element),
              let value = axCopyString(element, kAXValueAttribute as String) else {
            return false
        }
        let rangeAttr = kAXSelectedTextRangeAttribute as CFString
        let textAttr = kAXSelectedTextAttribute as CFString
        var rawRange: CFTypeRef?
        var original = CFRange(location: -1, length: 0)
        let hasRange: Bool = {
            guard AXUIElementCopyAttributeValue(element, rangeAttr, &rawRange) == .success,
                  let rawRange,
                  CFGetTypeID(rawRange) == AXValueGetTypeID() else {
                return false
            }
            return AXValueGetValue(rawRange as! AXValue, .cfRange, &original)
        }()

        var elemPid: pid_t = 0
        _ = AXUIElementGetPid(element, &elemPid)
        let isElemAppActive: Bool = elemPid > 0 ? runOnMainSync {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == elemPid
        } : true

        let recordedCaret = readRecordedAxCaret(element: element, currentValue: value)
        let caretUtf16: Int
        if !isElemAppActive, let recordedCaret {
            caretUtf16 = recordedCaret
        } else if hasRange, original.location >= 0, original.location + max(0, original.length) <= value.utf16.count {
            if original.length > 0 {
                caretUtf16 = original.location + original.length
            } else if original.location == 0 && !value.isEmpty, let recordedCaret, recordedCaret > 0 {
                caretUtf16 = recordedCaret
            } else {
                caretUtf16 = original.location
            }
        } else if let recordedCaret {
            caretUtf16 = recordedCaret
        } else {
            return false
        }

        guard let caret = value.utf16.index(value.utf16.startIndex, offsetBy: caretUtf16, limitedBy: value.utf16.endIndex),
              let end = caret.samePosition(in: value),
              let start = value.index(end, offsetBy: -backspaces, limitedBy: value.startIndex) else {
            return false
        }

        let utf16Len = value[start..<end].utf16.count
        let replaceStartUtf16 = caretUtf16 - utf16Len
        var rangeWritable = DarwinBoolean(false)
        var textWritable = DarwinBoolean(false)

        if hasRange,
           original.length == 0,
           original.location == caretUtf16,
           AXUIElementIsAttributeSettable(element, rangeAttr, &rangeWritable) == .success,
           rangeWritable.boolValue,
           AXUIElementIsAttributeSettable(element, textAttr, &textWritable) == .success,
           textWritable.boolValue {
            var replacement = CFRange(location: replaceStartUtf16, length: utf16Len)
            if let selected = AXValueCreate(.cfRange, &replacement),
               AXUIElementSetAttributeValue(element, rangeAttr, selected) == .success,
               AXUIElementSetAttributeValue(element, textAttr, text as CFString) == .success {
                if let afterVal = axCopyString(element, kAXValueAttribute as String) {
                    if afterVal != value || (utf16Len == 0 && text.isEmpty) {
                        recordAxCaret(element: element, value: afterVal, caretUtf16: replaceStartUtf16 + text.utf16.count)
                        return true
                    }
                }
            }
            if let rawRange {
                _ = AXUIElementSetAttributeValue(element, rangeAttr, rawRange)
            }
        }

        // Direct `kAXValueAttribute` atomic splice fallback (succeeds even when `app.isActive == false`
        // and the inactive `NSTextView` / SwiftUI `TextEditor` rejects `kAXSelectedTextRangeAttribute` mutations).
        var valWritable = DarwinBoolean(false)
        if Self.axDirectEditableRoles.contains(stageAXRole(element)),
           AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &valWritable) == .success,
           valWritable.boolValue {
            let prefix = String(value[..<start])
            let suffix = String(value[end...])
            let spliced = prefix + text + suffix
            if AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, spliced as CFString) == .success,
               axCopyString(element, kAXValueAttribute as String) == spliced {
                let nextCaret = prefix.utf16.count + text.utf16.count
                var nextRng = CFRange(location: nextCaret, length: 0)
                if let axRng = AXValueCreate(.cfRange, &nextRng) {
                    _ = AXUIElementSetAttributeValue(element, rangeAttr, axRng)
                }
                recordAxCaret(element: element, value: spliced, caretUtf16: nextCaret)
                return true
            }
        }
        return false
    }

    func handleTextCommit(params: [String: Any]) -> Result<[String: Any], HelperError> {
        guard AXIsProcessTrusted() else {
            return .failure(HelperError(code: "accessibility_denied"))
        }
        guard let text = params["text"] as? String, text.utf16.count <= 65_536 else {
            return .failure(HelperError(code: "text_commit_invalid"))
        }
        endActiveScroll(source: CGEventSource(stateID: .hidSystemState))
        StageRuntime.shared.markRemoteInteraction()
        let backspacesRaw = (params["backspacesBefore"] as? NSNumber)?.intValue ?? 0
        guard (0...4096).contains(backspacesRaw) else {
            return .failure(HelperError(code: "text_commit_invalid"))
        }

        let stageTarget = StageRuntime.shared.currentTarget()
        let focusedElem = resolveFocusedEditableElement(for: stageTarget)

        // Tier 1: Zero-cursor-warp, focus-race-free atomic AX IPC directly into the staged app's text field.
        if let focusedElem {
            if backspacesRaw > 0 {
                if !text.contains("\n") && !text.contains("\r") && !text.contains("\t"),
                   tryAxReplace(text: text, backspaces: backspacesRaw, in: focusedElem) {
                    return .success([
                        "ok": true,
                        "insertedUtf16": text.utf16.count,
                        "backspaces": backspacesRaw,
                    ])
                }
            } else if text.isEmpty {
                return .success([
                    "ok": true,
                    "insertedUtf16": 0,
                    "backspaces": 0,
                ])
            } else if tryAxInsert(text: text, in: focusedElem) {
                return .success([
                    "ok": true,
                    "insertedUtf16": text.utf16.count,
                    "backspaces": 0,
                ])
            }
        }

        // Tier 2: Synchronized foreground activation + `.privateState` HID Backspace & Unicode injection
        // (covers Terminal, Electron/WebCanvas custom editors, password fields, and multi-line/Tab segments).
        // If another app remains frontmost on a physical monitor (concurrent PC use), deliver via `postToPid`
        // so phone keystrokes never leak into the physical Mac user's active window!
        var pidTargetForHid: pid_t? = nil
        if let target = stageTarget, target.mode == "stage", let pid = target.pid, pid > 0 {
            ensureKeyboardTargetFocusedIfNeeded(target: target)
            let isTargetFrontmost: Bool = runOnMainSync {
                NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
            }
            if !isTargetFrontmost {
                pidTargetForHid = pid
            }
        }

        let source = CGEventSource(stateID: .privateState) ?? CGEventSource(stateID: .hidSystemState)
        if backspacesRaw > 0 {
            for _ in 0..<backspacesRaw {
                guard sendHidKey(51, source: source, targetPid: pidTargetForHid) else {
                    return .failure(HelperError(code: "text_commit_failed"))
                }
                usleep(1_000)
            }
        }

        guard sendUnicodeText(text, source: source, targetPid: pidTargetForHid) else {
            return .failure(HelperError(code: "text_commit_failed"))
        }
        return .success([
            "ok": true,
            "insertedUtf16": text.utf16.count,
            "backspaces": backspacesRaw,
        ])
    }
}
