import AppKit
import Carbon
import CoreGraphics
import Foundation

// MARK: - Physical Display Privacy Black Curtain (`privacyCover`, Break-Glass Safe)

func stageShouldCoverPhysicalDisplay(
    displayId: CGDirectDisplayID,
    virtualDisplayId: CGDirectDisplayID?,
    vendorNumber: UInt32
) -> Bool {
    if displayId == 0 { return false }
    if let virtualDisplayId, displayId == virtualDisplayId { return false }
    if vendorNumber == 0x4F52 { return false } // "OR" Orbis CGVirtualDisplay vendor ID
    return true
}

final class StagePrivacyCover: @unchecked Sendable {
    static let shared = StagePrivacyCover()

    private let lock = NSLock()
    private var requested: Bool = false
    private var active: Bool = false
    private var excludedVirtualDisplayId: CGDirectDisplayID? = nil
    private var curtainWindows: [CGDirectDisplayID: NSWindow] = [:]
    private var cachedCurtainWindowIds: Set<CGWindowID> = []
    private var screenObserver: NSObjectProtocol? = nil
    private var globalKeyMonitor: Any? = nil
    private var lastPhysicalEscapeAtMs: UInt64 = 0
    private var writer: PacketWriter? = nil
    var onCurtainWindowsChanged: ((@escaping @Sendable () -> Void) -> Void)? = nil

    var isActive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return active
    }

    var isRequested: Bool {
        lock.lock()
        defer { lock.unlock() }
        return requested
    }

    var curtainWindowIDs: Set<CGWindowID> {
        lock.lock()
        defer { lock.unlock() }
        return cachedCurtainWindowIds
    }

    /// Updates privacy curtain state for all physical monitors while strictly excluding the Stage virtual display.
    /// Safe in CI/tests via `ORBIS_STAGE_DRY_RUN_CURTAIN=1`.
    @discardableResult
    func setEnabled(
        _ enabled: Bool,
        virtualDisplayId: CGDirectDisplayID?,
        writer: PacketWriter?
    ) -> Bool {
        return runOnMainSync {
            self.lock.lock()
            self.requested = enabled
            self.excludedVirtualDisplayId = virtualDisplayId
            if let writer {
                self.writer = writer
            }
            self.lock.unlock()

            self.reconcileMain()
            return self.isActive
        }
    }

    func teardown() {
        _ = setEnabled(false, virtualDisplayId: nil, writer: nil)
    }

    private func reconcileMain() {
        let dryRun = ProcessInfo.processInfo.environment["ORBIS_STAGE_DRY_RUN_CURTAIN"] == "1"
        lock.lock()
        let wantCover = requested
        let virtualId = excludedVirtualDisplayId
        lock.unlock()

        if !wantCover {
            for (_, win) in curtainWindows {
                win.orderOut(nil)
            }
            curtainWindows.removeAll()
            uninstallMonitorsMain()
            var notifyChanged: ((@escaping @Sendable () -> Void) -> Void)? = nil
            lock.lock()
            let hadIds = !cachedCurtainWindowIds.isEmpty
            cachedCurtainWindowIds.removeAll()
            active = false
            lastPhysicalEscapeAtMs = 0
            if hadIds {
                notifyChanged = onCurtainWindowsChanged
            }
            lock.unlock()
            notifyChanged?({})
            return
        }

        installMonitorsIfNeededMain()

        if dryRun {
            for (_, win) in curtainWindows {
                win.orderOut(nil)
            }
            curtainWindows.removeAll()
            lock.lock()
            cachedCurtainWindowIds.removeAll()
            active = true
            lock.unlock()
            return
        }

        let targetScreens: [(CGDirectDisplayID, NSScreen)] = NSScreen.screens.compactMap { screen in
            guard let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value else {
                return nil
            }
            let vendor = CGDisplayVendorNumber(id)
            guard stageShouldCoverPhysicalDisplay(displayId: id, virtualDisplayId: virtualId, vendorNumber: vendor) else {
                return nil
            }
            return (id, screen)
        }

        let desiredIds = Set(targetScreens.map(\.0))
        for existingId in Array(curtainWindows.keys) where !desiredIds.contains(existingId) {
            curtainWindows.removeValue(forKey: existingId)?.orderOut(nil)
        }

        for (id, screen) in targetScreens {
            if let existing = curtainWindows[id] {
                existing.setFrame(screen.frame, display: true)
                existing.alphaValue = 1.0
                existing.orderFrontRegardless()
                continue
            }
            let window = makeCurtainWindow(frame: screen.frame)
            // Start nearly transparent (`0.004` < 1/255) while registering in WindowServer so an active
            // Desktop Mode `SCStream` can add this `CGWindowID` to `excludingWindows` before turning opaque black,
            // guaranteeing zero single-frame black flash on the remote stream.
            window.alphaValue = 0.004
            window.orderFrontRegardless()
            curtainWindows[id] = window
        }

        let nextIds = Set(
            curtainWindows.values.compactMap { win -> CGWindowID? in
                let num = win.windowNumber
                return num > 0 ? CGWindowID(num) : nil
            }
        )
        var notifyChanged: ((@escaping @Sendable () -> Void) -> Void)? = nil
        lock.lock()
        active = !curtainWindows.isEmpty
        if nextIds != cachedCurtainWindowIds {
            cachedCurtainWindowIds = nextIds
            notifyChanged = onCurtainWindowsChanged
        }
        lock.unlock()
        if let notifyChanged {
            notifyChanged { [weak self] in
                DispatchQueue.main.async {
                    self?.revealCurtainsIfActiveMain()
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(80)) { [weak self] in
                self?.revealCurtainsIfActiveMain()
            }
        } else {
            revealCurtainsIfActiveMain()
        }
    }

    private func revealCurtainsIfActiveMain() {
        lock.lock()
        let isStillActive = active && requested
        lock.unlock()
        guard isStillActive else { return }
        for (_, win) in curtainWindows where win.alphaValue < 1.0 {
            win.alphaValue = 1.0
        }
    }

    private func makeCurtainWindow(frame: CGRect) -> NSWindow {
        let window = NSWindow(
            contentRect: frame,
            styleMask: .borderless,
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.backgroundColor = .black
        window.isOpaque = true
        window.hasShadow = false
        window.level = .screenSaver
        window.sharingType = .none
        window.ignoresMouseEvents = true
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]

        let container = NSView(frame: CGRect(origin: .zero, size: frame.size))
        container.autoresizingMask = [.width, .height]

        let hint = NSTextField(labelWithString: "Orbis · 连按两次 Esc 解除隐私黑屏")
        hint.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        hint.textColor = NSColor(white: 1.0, alpha: 0.16)
        hint.alignment = .center
        hint.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(hint)
        NSLayoutConstraint.activate([
            hint.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            hint.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -36),
        ])
        window.contentView = container
        return window
    }

    private func installMonitorsIfNeededMain() {
        if screenObserver == nil {
            screenObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.reconcileMain()
            }
        }
        if globalKeyMonitor == nil {
            globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
                self?.handleGlobalKeyDown(event)
            }
        }
    }

    private func uninstallMonitorsMain() {
        if let obs = screenObserver {
            NotificationCenter.default.removeObserver(obs)
            screenObserver = nil
        }
        if let mon = globalKeyMonitor {
            NSEvent.removeMonitor(mon)
            globalKeyMonitor = nil
        }
    }

    private func handleGlobalKeyDown(_ event: NSEvent) {
        // Ignore synthetic keystrokes injected by Orbis Remote Desktop itself.
        if let cg = event.cgEvent,
           cg.getIntegerValueField(.eventSourceUserData) == kOrbisEventUserData {
            return
        }
        guard Int(event.keyCode) == kVK_Escape, !event.isARepeat else { return }

        let now = monotonicMillis()
        var shouldBreakGlass = false
        var notifyWriter: PacketWriter? = nil
        lock.lock()
        if active && requested {
            if lastPhysicalEscapeAtMs > 0 && now >= lastPhysicalEscapeAtMs && (now - lastPhysicalEscapeAtMs) <= 480 {
                requested = false
                lastPhysicalEscapeAtMs = 0
                shouldBreakGlass = true
                notifyWriter = writer
            } else {
                lastPhysicalEscapeAtMs = now
            }
        }
        lock.unlock()

        guard shouldBreakGlass else { return }
        DispatchQueue.main.async { [weak self] in
            self?.reconcileMain()
            notifyWriter?.sendJsonObject([
                "event": "stage.event",
                "eventKind": "privacy_cover_changed",
                "privacyCoverActive": false,
            ])
        }
    }
}
