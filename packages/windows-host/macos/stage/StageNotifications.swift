import AppKit
import ApplicationServices
import Foundation

// MARK: - Event-Driven macOS Notification Center Banner Watcher (Zero Idle Polling)

private func stageNotificationAxTrampoline(
    _ observer: AXObserver,
    _ element: AXUIElement,
    _ notification: CFString,
    _ refcon: UnsafeMutableRawPointer?
) {
    guard let refcon else { return }
    let owner = Unmanaged<StageNotifications>.fromOpaque(refcon).takeUnretainedValue()
    owner.handleAxNotification(notification: notification as String)
}

final class StageNotifications: @unchecked Sendable {
    static let shared = StageNotifications()

    private static let notificationCenterBundleId = "com.apple.notificationcenterui"
    private static let bannerSubroles: Set<String> = [
        "AXNotificationCenterBanner",
        "AXNotificationCenterAlert",
    ]
    private static let watchedNotificationNames: [String] = [
        kAXLayoutChangedNotification as String,
        kAXWindowCreatedNotification as String,
        kAXCreatedNotification as String,
        kAXUIElementDestroyedNotification as String,
        kAXTitleChangedNotification as String,
        kAXValueChangedNotification as String,
    ]
    private static let ignoredSelfBundlePrefixes: [String] = [
        "com.orbis.host",
        "com.orbising.orbis",
    ]
    private static let ignoredSelfAppNames: Set<String> = [
        "orbis",
        "orbis host",
        "orbis host qa",
    ]
    private static let maxSeenEntries = 512
    private static let fingerprintDedupWindowMs: Int64 = 2_500

    private struct ExtractedBanner {
        let uuid: String
        let appName: String
        let bundleId: String
        let title: String
        let subtitle: String
        let body: String

        var stateKey: String {
            "\(uuid)|\(title)|\(subtitle)|\(body)"
        }

        var contentFingerprint: String {
            "\(appName.lowercased())|\(bundleId.lowercased())|\(title)|\(subtitle)|\(body)"
        }
    }

    private struct InstalledAppEntry {
        let namesLower: [String]
        let preferredName: String
        let bundleId: String
    }

    private let stateLock = NSLock()
    private let scanQueue = DispatchQueue(label: "com.orbis.desktop.stage.notifications", qos: .utility)

    private var enabled = false
    private var generation: UInt64 = 0
    private var writer: PacketWriter? = nil
    private var observedNcPid: pid_t = 0
    private var axObserver: AXObserver? = nil
    private var registeredElements: [AXUIElement] = []
    private var workspaceObservers: [NSObjectProtocol] = []

    private var fastScanWork: DispatchWorkItem? = nil
    private var settleScanWork: DispatchWorkItem? = nil

    private var seenStateKeys: Set<String> = []
    private var seenStateOrder: [String] = []
    private var recentFingerprintsMs: [String: Int64] = [:]

    private var cachedInstalledApps: [InstalledAppEntry] = []
    private var cachedInstalledAppsAtMs: Int64 = 0

    private init() {}

    func configure(enabled wantEnabled: Bool, writer packetWriter: PacketWriter) -> [String: Any] {
        if !wantEnabled {
            teardown()
            return [
                "ok": true,
                "active": false,
            ]
        }

        guard AXIsProcessTrusted() else {
            teardown()
            return [
                "ok": false,
                "active": false,
                "error": "accessibility_permission_denied",
            ]
        }

        var targetGen: UInt64 = 0
        var alreadyActive = false
        stateLock.lock()
        if self.enabled && self.axObserver != nil {
            self.writer = packetWriter
            alreadyActive = true
            targetGen = self.generation
        } else {
            self.generation &+= 1
            targetGen = self.generation
            self.enabled = true
            self.writer = packetWriter
            self.seenStateKeys.removeAll()
            self.seenStateOrder.removeAll()
            self.recentFingerprintsMs.removeAll()
        }
        stateLock.unlock()

        if alreadyActive {
            return [
                "ok": true,
                "active": true,
            ]
        }

        // Seed currently visible banners so enabling the toggle never replays old on-screen alerts.
        scanQueue.sync {
            self.seedExistingBanners(expectedGen: targetGen)
        }

        runOnMain {
            self.installObserversOnMain(expectedGen: targetGen)
        }

        return [
            "ok": true,
            "active": true,
        ]
    }

    func teardown() {
        var hadResources = false
        stateLock.lock()
        if enabled || axObserver != nil || !workspaceObservers.isEmpty {
            hadResources = true
        }
        enabled = false
        generation &+= 1
        writer = nil
        seenStateKeys.removeAll()
        seenStateOrder.removeAll()
        recentFingerprintsMs.removeAll()
        stateLock.unlock()

        scanQueue.async { [weak self] in
            self?.fastScanWork?.cancel()
            self?.fastScanWork = nil
            self?.settleScanWork?.cancel()
            self?.settleScanWork = nil
        }

        guard hadResources else { return }
        if Thread.isMainThread {
            removeObserversOnMain()
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.removeObserversOnMain()
            }
        }
    }

    fileprivate func handleAxNotification(notification: String) {
        stateLock.lock()
        let isActive = enabled
        let gen = generation
        stateLock.unlock()
        guard isActive else { return }

        let needsTreeRefresh =
            notification == (kAXWindowCreatedNotification as String) ||
            notification == (kAXLayoutChangedNotification as String) ||
            notification == (kAXCreatedNotification as String)
        scheduleBannerScan(expectedGen: gen, refreshRegistrations: needsTreeRefresh)
    }

    // MARK: - Main RunLoop Observer Management

    private func runOnMain(_ block: @escaping () -> Void) {
        if Thread.isMainThread {
            block()
        } else {
            DispatchQueue.main.sync(execute: block)
        }
    }

    private func installObserversOnMain(expectedGen: UInt64) {
        stateLock.lock()
        let stillValid = enabled && generation == expectedGen
        stateLock.unlock()
        guard stillValid else { return }

        removeObserversOnMain()

        let nc = NSWorkspace.shared.notificationCenter
        let launchObs = nc.addObserver(
            forName: NSWorkspace.didLaunchApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self,
                  let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.bundleIdentifier == Self.notificationCenterBundleId else {
                return
            }
            self.reattachToNotificationCenterOnMain()
        }

        let termObs = nc.addObserver(
            forName: NSWorkspace.didTerminateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self,
                  let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.bundleIdentifier == Self.notificationCenterBundleId else {
                return
            }
            self.detachAxObserverOnlyOnMain()
        }

        workspaceObservers = [launchObs, termObs]
        reattachToNotificationCenterOnMain()
    }

    private func reattachToNotificationCenterOnMain() {
        stateLock.lock()
        let stillEnabled = enabled
        let gen = generation
        stateLock.unlock()
        guard stillEnabled, AXIsProcessTrusted() else { return }

        guard let ncApp = NSWorkspace.shared.runningApplications.first(where: {
            $0.bundleIdentifier == Self.notificationCenterBundleId
        }) else {
            detachAxObserverOnlyOnMain()
            return
        }

        let pid = ncApp.processIdentifier
        guard pid > 0 else { return }

        if observedNcPid != pid || axObserver == nil {
            detachAxObserverOnlyOnMain()
            var created: AXObserver?
            guard AXObserverCreate(pid, stageNotificationAxTrampoline, &created) == .success,
                  let observer = created else {
                return
            }
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
            axObserver = observer
            observedNcPid = pid
        }

        refreshWatchedSubtreeOnMain()
        scheduleBannerScan(expectedGen: gen, refreshRegistrations: false)
    }

    private func refreshWatchedSubtreeOnMain() {
        guard let observer = axObserver, observedNcPid > 0 else { return }
        let appElem = AXUIElementCreateApplication(observedNcPid)
        AXUIElementSetMessagingTimeout(appElem, 0.1)

        var collected: [AXUIElement] = [appElem]
        var winsObj: CFTypeRef?
        if AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &winsObj) == .success,
           let wins = winsObj as? [AXUIElement] {
            for win in wins {
                collectWatchTargets(element: win, depth: 0, maxDepth: 5, into: &collected)
            }
        }

        for elem in collected {
            let alreadyRegistered = registeredElements.contains { CFEqual($0, elem) }
            if alreadyRegistered { continue }
            let selfPtr = Unmanaged.passUnretained(self).toOpaque()
            for name in Self.watchedNotificationNames {
                _ = AXObserverAddNotification(observer, elem, name as CFString, selfPtr)
            }
            registeredElements.append(elem)
        }

        // Cap retained AXUIElement handles if NotificationCenter recreates many transient nodes.
        if registeredElements.count > 192 {
            let stale = registeredElements.dropFirst(1).prefix(registeredElements.count - 96)
            for elem in stale {
                for name in Self.watchedNotificationNames {
                    _ = AXObserverRemoveNotification(observer, elem, name as CFString)
                }
            }
            var trimmed: [AXUIElement] = [appElem]
            trimmed.append(contentsOf: registeredElements.suffix(95))
            registeredElements = trimmed
        }
    }

    private func collectWatchTargets(
        element: AXUIElement,
        depth: Int,
        maxDepth: Int,
        into out: inout [AXUIElement]
    ) {
        out.append(element)
        if depth >= maxDepth { return }
        let subrole = copyStringAttr(element, kAXSubroleAttribute) ?? ""
        if Self.bannerSubroles.contains(subrole) {
            return
        }
        var childrenObj: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenObj) == .success,
           let children = childrenObj as? [AXUIElement] {
            for child in children.prefix(24) {
                collectWatchTargets(element: child, depth: depth + 1, maxDepth: maxDepth, into: &out)
            }
        }
    }

    private func detachAxObserverOnlyOnMain() {
        if let observer = axObserver {
            for elem in registeredElements {
                for name in Self.watchedNotificationNames {
                    _ = AXObserverRemoveNotification(observer, elem, name as CFString)
                }
            }
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
        }
        registeredElements.removeAll()
        axObserver = nil
        observedNcPid = 0
    }

    private func removeObserversOnMain() {
        detachAxObserverOnlyOnMain()
        let nc = NSWorkspace.shared.notificationCenter
        for obs in workspaceObservers {
            nc.removeObserver(obs)
        }
        workspaceObservers.removeAll()
    }

    // MARK: - Debounced Banner Scanning & Extraction

    private func scheduleBannerScan(expectedGen: UInt64, refreshRegistrations: Bool) {
        if refreshRegistrations {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.stateLock.lock()
                let ok = self.enabled && self.generation == expectedGen
                self.stateLock.unlock()
                if ok {
                    self.refreshWatchedSubtreeOnMain()
                }
            }
        }

        scanQueue.async { [weak self] in
            guard let self else { return }
            self.fastScanWork?.cancel()
            let fast = DispatchWorkItem { [weak self] in
                self?.scanAndEmitNewBanners(expectedGen: expectedGen)
            }
            self.fastScanWork = fast
            self.scanQueue.asyncAfter(deadline: .now() + .milliseconds(65), execute: fast)

            self.settleScanWork?.cancel()
            let settle = DispatchWorkItem { [weak self] in
                self?.scanAndEmitNewBanners(expectedGen: expectedGen)
            }
            self.settleScanWork = settle
            self.scanQueue.asyncAfter(deadline: .now() + .milliseconds(240), execute: settle)
        }
    }

    private func seedExistingBanners(expectedGen: UInt64) {
        let banners = readCurrentBanners()
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        stateLock.lock()
        defer { stateLock.unlock() }
        guard enabled && generation == expectedGen else { return }
        for b in banners {
            rememberSeenLocked(stateKey: b.stateKey)
            recentFingerprintsMs[b.contentFingerprint] = nowMs
        }
    }

    private func scanAndEmitNewBanners(expectedGen: UInt64) {
        stateLock.lock()
        let isCurrent = enabled && generation == expectedGen
        let outWriter = writer
        stateLock.unlock()
        guard isCurrent, let outWriter else { return }

        let banners = readCurrentBanners()
        guard !banners.isEmpty else { return }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        var toEmit: [ExtractedBanner] = []

        stateLock.lock()
        guard enabled && generation == expectedGen else {
            stateLock.unlock()
            return
        }
        pruneRecentFingerprintsLocked(nowMs: nowMs)
        for banner in banners {
            if seenStateKeys.contains(banner.stateKey) {
                continue
            }
            rememberSeenLocked(stateKey: banner.stateKey)
            if let prevMs = recentFingerprintsMs[banner.contentFingerprint],
               nowMs - prevMs < Self.fingerprintDedupWindowMs {
                continue
            }
            recentFingerprintsMs[banner.contentFingerprint] = nowMs
            toEmit.append(banner)
        }
        stateLock.unlock()

        for banner in toEmit {
            var payload: [String: Any] = [
                "event": "desktop.notification",
                "notificationId": "mac-nc:\(banner.uuid)",
                "title": banner.title,
                "createdAt": nowMs,
            ]
            if !banner.appName.isEmpty {
                payload["appName"] = banner.appName
            }
            if !banner.bundleId.isEmpty {
                payload["bundleId"] = banner.bundleId
            }
            if !banner.subtitle.isEmpty {
                payload["subtitle"] = banner.subtitle
            }
            if !banner.body.isEmpty {
                payload["body"] = banner.body
            }
            outWriter.sendJsonObject(payload)
        }
    }

    private func rememberSeenLocked(stateKey: String) {
        if seenStateKeys.contains(stateKey) { return }
        seenStateKeys.insert(stateKey)
        seenStateOrder.append(stateKey)
        while seenStateOrder.count > Self.maxSeenEntries {
            let evicted = seenStateOrder.removeFirst()
            seenStateKeys.remove(evicted)
        }
    }

    private func pruneRecentFingerprintsLocked(nowMs: Int64) {
        if recentFingerprintsMs.count <= 128 { return }
        recentFingerprintsMs = recentFingerprintsMs.filter { _, ts in
            nowMs - ts <= Self.fingerprintDedupWindowMs * 4
        }
    }

    // MARK: - Accessibility Tree Inspection & App Identity Resolution

    private func readCurrentBanners() -> [ExtractedBanner] {
        guard AXIsProcessTrusted(),
              let ncApp = NSWorkspace.shared.runningApplications.first(where: {
                  $0.bundleIdentifier == Self.notificationCenterBundleId
              }) else {
            return []
        }
        let appElem = AXUIElementCreateApplication(ncApp.processIdentifier)
        AXUIElementSetMessagingTimeout(appElem, 0.12)

        var winsObj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &winsObj) == .success,
              let wins = winsObj as? [AXUIElement], !wins.isEmpty else {
            return []
        }

        var bannerElements: [AXUIElement] = []
        for win in wins {
            findBannerElements(element: win, depth: 0, maxDepth: 8, into: &bannerElements)
        }
        guard !bannerElements.isEmpty else { return [] }

        var results: [ExtractedBanner] = []
        for elem in bannerElements {
            if let parsed = parseBannerElement(elem) {
                results.append(parsed)
            }
        }
        return results
    }

    private func findBannerElements(
        element: AXUIElement,
        depth: Int,
        maxDepth: Int,
        into out: inout [AXUIElement]
    ) {
        if let subrole = copyStringAttr(element, kAXSubroleAttribute),
           Self.bannerSubroles.contains(subrole) {
            out.append(element)
            return
        }
        if depth >= maxDepth { return }
        var childrenObj: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenObj) == .success,
           let children = childrenObj as? [AXUIElement] {
            for child in children.prefix(32) {
                findBannerElements(element: child, depth: depth + 1, maxDepth: maxDepth, into: &out)
            }
        }
    }

    private func parseBannerElement(_ banner: AXUIElement) -> ExtractedBanner? {
        let rawId = sanitizeSingleLine(copyStringAttr(banner, kAXIdentifierAttribute) ?? "", limit: 160)
        let bannerDesc = sanitizeText(copyStringAttr(banner, kAXDescriptionAttribute) ?? "", limit: 2400)

        var explicitTitle: String? = nil
        var explicitSubtitle: String? = nil
        var explicitBody: String? = nil
        var fallbackTexts: [String] = []

        collectStaticTexts(
            element: banner,
            depth: 0,
            maxDepth: 5,
            explicitTitle: &explicitTitle,
            explicitSubtitle: &explicitSubtitle,
            explicitBody: &explicitBody,
            fallbackTexts: &fallbackTexts
        )

        var title = sanitizeSingleLine(explicitTitle ?? "", limit: 512)
        var subtitle = sanitizeSingleLine(explicitSubtitle ?? "", limit: 512)
        var body = sanitizeText(explicitBody ?? "", limit: 2048)

        if title.isEmpty && body.isEmpty && !fallbackTexts.isEmpty {
            title = sanitizeSingleLine(fallbackTexts[0], limit: 512)
            if fallbackTexts.count >= 3 {
                subtitle = sanitizeSingleLine(fallbackTexts[1], limit: 512)
                body = sanitizeText(fallbackTexts.dropFirst(2).joined(separator: "\n"), limit: 2048)
            } else if fallbackTexts.count == 2 {
                body = sanitizeText(fallbackTexts[1], limit: 2048)
            }
        } else if title.isEmpty && !body.isEmpty {
            title = sanitizeSingleLine(body, limit: 512)
            body = ""
        }

        // Wait until SwiftUI mounts non-empty text before locking in the banner UUID.
        if title.isEmpty && body.isEmpty {
            return nil
        }

        let resolvedApp = resolveSourceApplication(
            bannerDescription: bannerDesc,
            firstTextAnchor: !title.isEmpty ? title : body
        )

        if isSelfOrbisApp(appName: resolvedApp.appName, bundleId: resolvedApp.bundleId) {
            return nil
        }

        let effectiveTitle = !title.isEmpty
            ? title
            : (!resolvedApp.appName.isEmpty ? resolvedApp.appName : "桌面通知")
        let uuid = !rawId.isEmpty
            ? rawId
            : stableFallbackHash("\(resolvedApp.appName)|\(effectiveTitle)|\(subtitle)|\(body)")

        return ExtractedBanner(
            uuid: uuid,
            appName: sanitizeSingleLine(resolvedApp.appName, limit: 256),
            bundleId: sanitizeSingleLine(resolvedApp.bundleId, limit: 256),
            title: effectiveTitle,
            subtitle: subtitle,
            body: body
        )
    }

    private func collectStaticTexts(
        element: AXUIElement,
        depth: Int,
        maxDepth: Int,
        explicitTitle: inout String?,
        explicitSubtitle: inout String?,
        explicitBody: inout String?,
        fallbackTexts: inout [String]
    ) {
        let role = copyStringAttr(element, kAXRoleAttribute) ?? ""
        if role == (kAXStaticTextRole as String) {
            let ident = (copyStringAttr(element, kAXIdentifierAttribute) ?? "").lowercased()
            let text = (copyStringAttr(element, kAXValueAttribute) ?? copyStringAttr(element, kAXTitleAttribute) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return }
            switch ident {
            case "title":
                if explicitTitle == nil { explicitTitle = text }
            case "subtitle":
                if explicitSubtitle == nil { explicitSubtitle = text }
            case "body":
                if explicitBody == nil { explicitBody = text }
            default:
                if !isTimestampBadge(text) {
                    fallbackTexts.append(text)
                }
            }
            return
        }
        if depth >= maxDepth || role == (kAXButtonRole as String) {
            return
        }
        var childrenObj: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenObj) == .success,
           let children = childrenObj as? [AXUIElement] {
            for child in children.prefix(24) {
                collectStaticTexts(
                    element: child,
                    depth: depth + 1,
                    maxDepth: maxDepth,
                    explicitTitle: &explicitTitle,
                    explicitSubtitle: &explicitSubtitle,
                    explicitBody: &explicitBody,
                    fallbackTexts: &fallbackTexts
                )
            }
        }
    }

    private func resolveSourceApplication(
        bannerDescription: String,
        firstTextAnchor: String
    ) -> (appName: String, bundleId: String) {
        var candidateName = ""
        if !bannerDescription.isEmpty && !firstTextAnchor.isEmpty,
           let anchorRange = bannerDescription.range(of: firstTextAnchor),
           anchorRange.lowerBound > bannerDescription.startIndex {
            let prefix = String(bannerDescription[..<anchorRange.lowerBound])
            candidateName = trimAppPrefixDecorations(prefix)
        }

        let catalog = currentAppCatalog()
        if !candidateName.isEmpty {
            let lower = candidateName.lowercased()
            if let exact = catalog.first(where: { $0.namesLower.contains(lower) }) {
                return (candidateName, exact.bundleId)
            }
            return (candidateName, "")
        }

        if !bannerDescription.isEmpty {
            let descLower = bannerDescription.lowercased()
            for entry in catalog {
                for nameLower in entry.namesLower where !nameLower.isEmpty {
                    if descLower.hasPrefix(nameLower + " ") ||
                       descLower.hasPrefix(nameLower + ",") ||
                       descLower.hasPrefix(nameLower + "，") {
                        return (entry.preferredName, entry.bundleId)
                    }
                }
            }
        }
        return ("", "")
    }

    private func currentAppCatalog() -> [InstalledAppEntry] {
        var entries: [InstalledAppEntry] = []
        var seenBundles: Set<String> = []

        for app in NSWorkspace.shared.runningApplications {
            guard app.activationPolicy != .prohibited else { continue }
            let bundleId = (app.bundleIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let locName = (app.localizedName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let urlStem = (app.bundleURL?.deletingPathExtension().lastPathComponent ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let names = [locName, urlStem].filter { !$0.isEmpty }
            guard !names.isEmpty else { continue }
            if !bundleId.isEmpty { seenBundles.insert(bundleId) }
            entries.append(InstalledAppEntry(
                namesLower: Array(Set(names.map { $0.lowercased() })),
                preferredName: !locName.isEmpty ? locName : urlStem,
                bundleId: bundleId
            ))
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if cachedInstalledApps.isEmpty || nowMs - cachedInstalledAppsAtMs > 60_000 {
            cachedInstalledApps = scanApplicationDirectories()
            cachedInstalledAppsAtMs = nowMs
        }
        for diskApp in cachedInstalledApps where !seenBundles.contains(diskApp.bundleId) {
            entries.append(diskApp)
        }

        // Prefer longer names first so "Android Studio" matches before "Android".
        return entries.sorted { lhs, rhs in
            let lMax = lhs.namesLower.map(\.count).max() ?? 0
            let rMax = rhs.namesLower.map(\.count).max() ?? 0
            return lMax > rMax
        }
    }

    private func scanApplicationDirectories() -> [InstalledAppEntry] {
        let fm = FileManager.default
        let roots = [
            "/Applications",
            "/System/Applications",
            "/System/Applications/Utilities",
            (NSHomeDirectory() as NSString).appendingPathComponent("Applications"),
        ]
        var list: [InstalledAppEntry] = []
        for root in roots {
            guard let items = try? fm.contentsOfDirectory(atPath: root) else { continue }
            for item in items where item.hasSuffix(".app") {
                let fullPath = (root as NSString).appendingPathComponent(item)
                guard let bundle = Bundle(path: fullPath),
                      let bundleId = bundle.bundleIdentifier, !bundleId.isEmpty else {
                    continue
                }
                let stem = (item as NSString).deletingPathExtension
                let locDisp = (bundle.localizedInfoDictionary?["CFBundleDisplayName"] as? String)
                    ?? (bundle.localizedInfoDictionary?["CFBundleName"] as? String)
                    ?? ""
                let rawDisp = (bundle.infoDictionary?["CFBundleDisplayName"] as? String)
                    ?? (bundle.infoDictionary?["CFBundleName"] as? String)
                    ?? ""
                let names = [locDisp, rawDisp, stem]
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                guard !names.isEmpty else { continue }
                list.append(InstalledAppEntry(
                    namesLower: Array(Set(names.map { $0.lowercased() })),
                    preferredName: names[0],
                    bundleId: bundleId
                ))
            }
        }
        return list
    }

    private func isSelfOrbisApp(appName: String, bundleId: String) -> Bool {
        let bLower = bundleId.lowercased()
        for prefix in Self.ignoredSelfBundlePrefixes where bLower.hasPrefix(prefix) {
            return true
        }
        let nLower = appName.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        return Self.ignoredSelfAppNames.contains(nLower)
    }

    private func isTimestampBadge(_ text: String) -> Bool {
        let lower = text.lowercased()
        if ["现在", "刚刚", "now", "just now"].contains(lower) {
            return true
        }
        return false
    }

    private func trimAppPrefixDecorations(_ raw: String) -> String {
        let trimSet = CharacterSet.whitespacesAndNewlines
            .union(CharacterSet(charactersIn: ",，:：-—·\u{200E}\u{200F}"))
        return raw.trimmingCharacters(in: trimSet)
    }

    private func copyStringAttr(_ element: AXUIElement, _ attr: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr as CFString, &value) == .success,
              let unwrapped = value else {
            return nil
        }
        if let str = unwrapped as? String {
            return str
        }
        return nil
    }

    private func sanitizeSingleLine(_ text: String, limit: Int) -> String {
        let collapsed = text
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        if collapsed.count <= limit {
            return collapsed
        }
        return String(collapsed.prefix(limit))
    }

    private func sanitizeText(_ text: String, limit: Int) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count <= limit {
            return trimmed
        }
        return String(trimmed.prefix(limit))
    }

    private func stableFallbackHash(_ input: String) -> String {
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in input.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        return String(format: "%016llx", hash)
    }
}
