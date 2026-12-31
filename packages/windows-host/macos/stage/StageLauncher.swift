import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - Pinyin & Query Matching Utilities

func stageRomanized(_ value: String, umlaut: String = "v") -> String {
    value.lowercased().decomposedStringWithCanonicalMapping
        .replacingOccurrences(of: "u\u{0308}", with: umlaut)
        .folding(options: .diacriticInsensitive, locale: nil)
        .components(separatedBy: CharacterSet.alphanumerics.inverted)
        .joined()
}

func stagePinyin(_ value: String) -> (full: String, initials: String) {
    var reading = value
    let overrides: [(String, String)] = [
        ("音乐", " yin yue "),
        ("音樂", " yin yue "),
        ("重启", " chong qi "),
        ("重啟", " chong qi "),
        ("备忘录", " bei wang lu "),
        ("钥匙串", " yao shi chuan "),
        ("银行", " yin hang "),
        ("长按", " chang an "),
    ]
    for (phrase, pinyin) in overrides {
        reading = reading.replacingOccurrences(of: phrase, with: pinyin)
    }
    let mutable = NSMutableString(string: reading)
    CFStringTransform(mutable, nil, kCFStringTransformToLatin, false)
    let words = (mutable as String)
        .split(whereSeparator: { $0.isWhitespace || $0.isPunctuation })
        .map { stageRomanized(String($0)) }
        .filter { !$0.isEmpty }
    let full = words.joined()
    let initials = words.compactMap { $0.first.map(String.init) }.joined()
    return (full, initials)
}

func stageQueryMatches(_ query: String, _ values: [String]) -> Bool {
    let literal = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if literal.isEmpty { return true }
    let key = stageRomanized(literal)
    return values.contains { value in
        if value.localizedCaseInsensitiveContains(literal) { return true }
        let candidate = stageRomanized(value)
        return !key.isEmpty && (
            candidate.contains(key) ||
                candidate.replacingOccurrences(of: "v", with: "u")
                .contains(key.replacingOccurrences(of: "v", with: "u"))
        )
    }
}

// MARK: - Async Stage Launcher (Runs on Dedicated `launcherQueue`)

final class StageLauncher: @unchecked Sendable {
    static let shared = StageLauncher()

    /// System overlay launchers, menu-bar-only agents & URL handlers that never produce an interactive Stage window.
    private static let nonWindowedBundleIds: Set<String> = [
        "com.apple.apps.launcher",
        "com.apple.launchpad.launcher",
        "com.apple.exposelauncher",
        "com.apple.screenshot.launcher",
        "com.apple.siri.launcher",
        "com.apple.campo",
        "com.apple.backup.launcher",
        "com.apple.dock",
        "com.apple.loginwindow",
        "com.apple.controlcenter",
        "com.apple.notificationcenterui",
        "com.apple.wallpaper.agent",
        "com.apple.systemuiserver",
        "com.apple.windowmanager",
        "com.apple.airplay.receiver",
        "com.apple.airplayuiagent",
        "com.anthropic.claude-code-url-handler",
        "io.tailscale.ipn.macsys",
        "com.orbis.host.desktop-helper",
    ]

    /// Distinguishes the co-bundled `Contents/MacOS/orbis-desktop-helper` worker (which shares
    /// `CFBundleIdentifier == "com.orbis.host"` inside `OrbisHost.app`) from the user-facing `Orbis Host` GUI process.
    static func isOrbisDesktopHelperProcess(_ app: NSRunningApplication) -> Bool {
        if app.processIdentifier == getpid() {
            return true
        }
        if let exeName = app.executableURL?.lastPathComponent.lowercased(),
           exeName == "orbis-desktop-helper" {
            return true
        }
        return false
    }

    static func isSystemDaemonOrHelperBundle(bundleId: String, path: String?) -> Bool {
        let lower = bundleId.lowercased()
        if nonWindowedBundleIds.contains(lower) {
            return true
        }
        guard let path, !path.isEmpty else { return false }
        if lower == "com.apple.finder" {
            return false
        }
        if path.hasPrefix("/System/Library/CoreServices/") ||
            path.hasPrefix("/System/Library/PrivateFrameworks/") ||
            path.hasPrefix("/System/Library/Frameworks/") ||
            path.hasPrefix("/System/Volumes/Preboot/Cryptexes/OS/System/Library/") ||
            path.hasPrefix("/usr/libexec/") {
            return true
        }
        return false
    }

    private static let protectedQuitBundleIds: Set<String> = [
        "com.orbis.host",
        "com.orbis.host.desktop-helper",
        "com.apple.finder",
        "com.apple.dock",
        "com.apple.loginwindow",
        "com.apple.windowserver",
        "com.apple.controlcenter",
        "com.apple.notificationcenterui",
        "com.apple.systemuiserver",
        "com.apple.windowmanager",
        "com.apple.wallpaper.agent",
        "io.tailscale.ipn.macsys",
        "io.tailscale.ipn.macos",
    ]

    static func isProtectedFromStageQuit(bundleId: String?, path: String?, pid: pid_t = 0) -> Bool {
        if pid > 0 && (pid <= 1 || pid == getpid() || pid == getppid()) {
            return true
        }
        let lower = (bundleId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !lower.isEmpty {
            if protectedQuitBundleIds.contains(lower) || lower.hasPrefix("com.orbis.host") {
                return true
            }
        }
        if isSystemDaemonOrHelperBundle(bundleId: lower, path: path) {
            return true
        }
        if let path, !path.isEmpty {
            let lowerPath = path.lowercased()
            if lowerPath.contains("orbishost.app") || lowerPath.contains("orbis-desktop-helper") {
                return true
            }
        }
        return false
    }

    func invalidateRunningCache() {
        memoLock.lock()
        cachedAxWindowSetsAtMs = 0
        cachedAxWindowSetsMap.removeAll()
        memoLock.unlock()
    }

    static func isTopLevelUserAppPath(_ path: String?) -> Bool {
        guard let raw = path?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        let normalized = raw.count > 1 && raw.hasSuffix("/") ? String(raw.dropLast()) : raw
        let lower = normalized.lowercased()
        if lower.contains(".app/contents/") || lower.hasSuffix(".appex") || normalized.contains("/.") {
            return false
        }
        return lower.hasSuffix(".app")
    }

    /// Returns true only for launchable `.app` application bundles (top-level `.app` bundles or
    /// standalone suite sub-apps under `Contents/Applications` or `Contents/Developer/Applications`),
    /// rejecting `.appex` plugins, `.xpc` services, `.framework` helpers, and internal `.app/Contents/*` workers.
    static func isLaunchableAppBundlePath(_ path: String?) -> Bool {
        guard let raw = path?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        let normalized = raw.count > 1 && raw.hasSuffix("/") ? String(raw.dropLast()) : raw
        let lower = normalized.lowercased()
        guard lower.hasSuffix(".app"),
              !lower.contains(".framework/"),
              !lower.contains(".appex/"),
              !lower.contains(".xpc/") else {
            return false
        }
        let parts = lower.components(separatedBy: ".app/contents/")
        if parts.count > 1 {
            for tail in parts.dropFirst() {
                if !tail.hasPrefix("applications/") && !tail.hasPrefix("developer/applications/") {
                    return false
                }
            }
        }
        return true
    }

    /// Single source of truth for whether a running process represents a user-facing GUI or top-level
    /// menu-bar/tray application (excluding `.prohibited` extensions, XPC workers, and nested helpers).
    static func isLaunchableRunningUserApp(_ app: NSRunningApplication) -> Bool {
        guard !app.isTerminated, !isOrbisDesktopHelperProcess(app) else {
            return false
        }
        let bPath = app.bundleURL?.path
        if app.activationPolicy == .regular {
            return bPath == nil || isLaunchableAppBundlePath(bPath)
        }
        if app.activationPolicy == .accessory {
            return isTopLevelUserAppPath(bPath)
        }
        return false
    }

    static func applicationSearchDirectories() -> [String] {
        var dirs = [
            "/Applications",
            "/System/Applications",
            "/Applications/Utilities",
            "/System/Applications/Utilities",
            FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path,
        ]
        if let volumes = try? FileManager.default.contentsOfDirectory(
            at: URL(fileURLWithPath: "/Volumes"),
            includingPropertiesForKeys: [.isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        ) {
            for vol in volumes {
                if (try? vol.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true {
                    continue
                }
                let extApps = vol.appendingPathComponent("Applications").path
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: extApps, isDirectory: &isDir), isDir.boolValue {
                    dirs.append(extApps)
                }
            }
        }
        return dirs
    }

    private func isBackgroundAgentOrStubBundle(bundleId: String, path: String?) -> Bool {
        if Self.isSystemDaemonOrHelperBundle(bundleId: bundleId, path: path) {
            return true
        }
        guard let path, !path.isEmpty, let bundle = Bundle(path: path) else {
            return false
        }
        func truthy(_ key: String) -> Bool {
            guard let raw = bundle.object(forInfoDictionaryKey: key) else { return false }
            if let b = raw as? Bool { return b }
            if let n = raw as? NSNumber { return n.intValue != 0 }
            if let s = raw as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return t == "1" || t == "true" || t == "yes"
            }
            return false
        }
        // Only filter LSBackgroundOnly; keep LSUIElement GUI apps (e.g. LocalSend) launchable!
        return truthy("LSBackgroundOnly")
    }

    private let iconCache: NSCache<NSString, NSString> = {
        let cache = NSCache<NSString, NSString>()
        cache.totalCostLimit = 8 * 1024 * 1024
        return cache
    }()

    private struct CachedThumbEntry {
        let capturedAtMs: UInt64
        let width: Int
        let height: Int
        let jpegBase64: String
    }

    private struct CachedAppMetadata {
        let bundleId: String
        let name: String
        let path: String?
        let dockIndex: Int?
        let isBackgroundStub: Bool
        let pinyinFull: String
        let pinyinInitials: String
    }

    private let memoLock = NSLock()
    private var thumbMemoByWid: [CGWindowID: CachedThumbEntry] = [:]
    private var cachedAppCatalog: [CachedAppMetadata] = []
    private var cachedAppCatalogAtMs: UInt64 = 0
    private var cachedAxWindowSetsAtMs: UInt64 = 0
    private var cachedAxWindowSetsMap: [pid_t: (all: Set<String>, stageable: Set<String>, minimized: Set<String>, bounds: [String: CGRect])] = [:]
    private let pinyinMemoCache: NSCache<NSString, NSArray> = {
        let c = NSCache<NSString, NSArray>()
        c.countLimit = 512
        return c
    }()

    /// Reads pinned Dock application order from `com.apple.dock.plist` (zero AX overhead),
    /// falling back to AX Dock tiles if the plist yields no entries.
    private func readDockApps() -> [(bundleId: String, url: URL)] {
        var result: [(String, URL)] = []
        var seen = Set<String>()

        let plistPath = "\(NSHomeDirectory())/Library/Preferences/com.apple.dock.plist"
        if let data = try? Data(contentsOf: URL(fileURLWithPath: plistPath)),
           let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
           let persistentApps = plist["persistent-apps"] as? [[String: Any]] {
            for entry in persistentApps {
                guard let tileData = entry["tile-data"] as? [String: Any] else { continue }
                let fileData = tileData["file-data"] as? [String: Any]
                let rawUrlStr = fileData?["_CFURLString"] as? String
                let url = rawUrlStr.flatMap { URL(string: $0) }
                var bid = (tileData["bundle-identifier"] as? String) ?? ""
                if bid.isEmpty, let url, url.isFileURL {
                    bid = Bundle(url: url)?.bundleIdentifier ?? ""
                }
                guard !bid.isEmpty else { continue }
                if let url, url.isFileURL, FileManager.default.fileExists(atPath: url.path) {
                    if seen.insert(bid).inserted {
                        result.append((bid, url))
                    }
                } else if let resolved = runOnMainSync({ NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid) }),
                          FileManager.default.fileExists(atPath: resolved.path) {
                    if seen.insert(bid).inserted {
                        result.append((bid, resolved))
                    }
                }
                if result.count >= 256 { break }
            }
        }

        if !result.isEmpty {
            return result
        }

        // Fallback via AX Dock list if plist was unavailable.
        guard AXIsProcessTrusted(),
              let dock = runOnMainSync({ NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first }),
              let list = axCopyChildren(stageAXApplication(dock.processIdentifier)).first(where: { stageAXRole($0) == "AXList" }) else {
            return []
        }
        for tile in axCopyChildren(list) {
            guard axCopyString(tile, kAXSubroleAttribute as String) == "AXApplicationDockItem",
                  let url = stageAXValue(tile, kAXURLAttribute as String) as? URL,
                  url.isFileURL,
                  let bid = Bundle(url: url)?.bundleIdentifier,
                  !bid.isEmpty,
                  seen.insert(bid).inserted else {
                continue
            }
            result.append((bid, url))
            if result.count >= 256 { break }
        }
        return result
    }

    private func appIconPngBase64(path: String) -> String? {
        let fastKey = path as NSString
        if let hit = iconCache.object(forKey: fastKey) {
            return hit as String
        }
        let url = URL(fileURLWithPath: path).resolvingSymlinksInPath()
        let key = url.path as NSString
        if let hit = iconCache.object(forKey: key) {
            iconCache.setObject(hit, forKey: fastKey, cost: hit.length)
            return hit as String
        }
        return autoreleasepool {
            let side = 96
            var rect = NSRect(x: 0, y: 0, width: side, height: side)
            guard let cg = NSWorkspace.shared.icon(forFile: url.path).cgImage(forProposedRect: &rect, context: nil, hints: nil),
                  let scaled = resizeCGImage(cg, width: side, height: side),
                  let png = encodeCGImage(scaled, format: "png", quality: 90, maxBytes: 48_000)?.data,
                  png.count <= 48_000 else {
                return nil
            }
            let encoded = png.base64EncodedString()
            iconCache.setObject(encoded as NSString, forKey: key, cost: encoded.utf8.count)
            if key != fastKey {
                iconCache.setObject(encoded as NSString, forKey: fastKey, cost: encoded.utf8.count)
            }
            return encoded
        }
    }

    /// Trims any residual transparent outer framing and flattens alpha against the window's own
    /// sampled edge color so JPEG encoding never produces white corner triangles or drop-shadow bands.
    private static func prepareFlushThumbnail(_ image: CGImage, maxDimension: Int) -> CGImage? {
        let (tw, th) = computeScaledDimensions(
            srcWidth: image.width,
            srcHeight: image.height,
            maxDimension: maxDimension,
            forceEven: false
        )
        guard tw >= 8, th >= 8 else { return nil }
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bytesPerRow = tw * 4
        var rgba = [UInt8](repeating: 0, count: bytesPerRow * th)
        guard let alphaCtx = CGContext(
            data: &rgba,
            width: tw,
            height: th,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        ) else {
            return resizeCGImage(image, width: tw, height: th)
        }
        alphaCtx.interpolationQuality = .high
        alphaCtx.draw(image, in: CGRect(x: 0, y: 0, width: tw, height: th))

        func alphaAt(_ x: Int, _ y: Int) -> UInt8 {
            rgba[y * bytesPerRow + x * 4 + 3]
        }

        // Trim any residual transparent framing bands (e.g. custom CSD/Electron shadow pads)
        let maxTrimX = tw / 4
        let maxTrimY = th / 4
        let yStart = max(0, th / 8)
        let yEnd = min(th - 1, th - 1 - th / 8)
        func isTransparentCol(_ x: Int) -> Bool {
            var opaqueCount = 0
            var total = 0
            let step = max(1, (yEnd - yStart) / 24)
            var y = yStart
            while y <= yEnd {
                total += 1
                if alphaAt(x, y) >= 220 { opaqueCount += 1 }
                y += step
            }
            return total > 0 && opaqueCount * 5 < total
        }

        var left = 0
        while left < maxTrimX && isTransparentCol(left) { left += 1 }
        var right = 0
        while right < maxTrimX && isTransparentCol(tw - 1 - right) { right += 1 }

        let xStart = min(tw - 1, left + max(0, (tw - left - right) / 8))
        let xEnd = max(xStart, tw - 1 - right - max(0, (tw - left - right) / 8))
        func isTransparentRow(_ y: Int) -> Bool {
            var opaqueCount = 0
            var total = 0
            let step = max(1, (xEnd - xStart) / 24)
            var x = xStart
            while x <= xEnd {
                total += 1
                if alphaAt(x, y) >= 220 { opaqueCount += 1 }
                x += step
            }
            return total > 0 && opaqueCount * 5 < total
        }

        var top = 0
        while top < maxTrimY && isTransparentRow(top) { top += 1 }
        var bottom = 0
        while bottom < maxTrimY && isTransparentRow(th - 1 - bottom) { bottom += 1 }

        let cropW = tw - left - right
        let cropH = th - top - bottom
        let useCrop = cropW >= max(16, tw / 2) && cropH >= max(16, th / 2)
        let cx = useCrop ? left : 0
        let cy = useCrop ? top : 0
        let cw = useCrop ? cropW : tw
        let ch = useCrop ? cropH : th

        // Sample opaque interior pixels near the 4 edges so macOS rounded corners flatten into the window's own tone
        let probeOffsets: [(Int, Int)] = [
            (cx + cw / 2, min(cy + ch - 1, cy + max(2, ch / 12))),
            (cx + cw / 2, max(cy, cy + ch - 1 - max(2, ch / 12))),
            (min(cx + cw - 1, cx + max(2, cw / 12)), cy + ch / 2),
            (max(cx, cx + cw - 1 - max(2, cw / 12)), cy + ch / 2),
        ]
        var sumR = 0, sumG = 0, sumB = 0, hits = 0
        for (px, py) in probeOffsets {
            let idx = py * bytesPerRow + px * 4
            let a = Int(rgba[idx + 3])
            if a >= 220 {
                sumR += min(255, (Int(rgba[idx]) * 255) / max(1, a))
                sumG += min(255, (Int(rgba[idx + 1]) * 255) / max(1, a))
                sumB += min(255, (Int(rgba[idx + 2]) * 255) / max(1, a))
                hits += 1
            }
        }
        let bgR = hits > 0 ? CGFloat(sumR / hits) / 255.0 : 0.93
        let bgG = hits > 0 ? CGFloat(sumG / hits) / 255.0 : 0.94
        let bgB = hits > 0 ? CGFloat(sumB / hits) / 255.0 : 0.96

        guard let staged = alphaCtx.makeImage() else { return nil }
        let cropped = (cx > 0 || cy > 0 || cw < tw || ch < th)
            ? (staged.cropping(to: CGRect(x: cx, y: cy, width: cw, height: ch)) ?? staged)
            : staged

        guard let opaqueCtx = CGContext(
            data: nil,
            width: cropped.width,
            height: cropped.height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        ) else {
            return cropped
        }
        opaqueCtx.setFillColor(red: bgR, green: bgG, blue: bgB, alpha: 1.0)
        opaqueCtx.fill(CGRect(x: 0, y: 0, width: cropped.width, height: cropped.height))
        opaqueCtx.draw(cropped, in: CGRect(x: 0, y: 0, width: cropped.width, height: cropped.height))
        return opaqueCtx.makeImage() ?? cropped
    }

    private func captureWindowThumbnailBase64(windowId: CGWindowID, logicalBounds: CGRect) -> String? {
        let nowMs = monotonicMillis()
        let rw = Int(logicalBounds.width.rounded())
        let rh = Int(logicalBounds.height.rounded())
        memoLock.lock()
        if let hit = thumbMemoByWid[windowId],
           nowMs >= hit.capturedAtMs,
           (nowMs - hit.capturedAtMs) <= 2_500,
           abs(hit.width - rw) <= 4,
           abs(hit.height - rh) <= 4 {
            memoLock.unlock()
            return hit.jpegBase64
        }
        memoLock.unlock()

        guard let image = CGWindowListCreateImage(
            .null,
            .optionIncludingWindow,
            windowId,
            [.bestResolution, .boundsIgnoreFraming]
        ),
              image.width > 0, image.height > 0 else {
            return nil
        }
        guard let compact = Self.prepareFlushThumbnail(image, maxDimension: 360),
              let data = encodeCGImage(compact, format: "jpeg", quality: 68, maxBytes: 120_000)?.data else {
            return nil
        }
        let b64 = data.base64EncodedString()
        memoLock.lock()
        if thumbMemoByWid.count >= 64 {
            thumbMemoByWid = thumbMemoByWid.filter { nowMs >= $0.value.capturedAtMs && (nowMs - $0.value.capturedAtMs) <= 10_000 }
        }
        thumbMemoByWid[windowId] = CachedThumbEntry(capturedAtMs: nowMs, width: rw, height: rh, jpegBase64: b64)
        memoLock.unlock()
        return b64
    }

    func handleList(params: [String: Any]) -> [String: Any] {
        let query = (params["query"] as? String) ?? ""
        let includeThumbnails = (params["includeThumbnails"] as? Bool) ?? false
        let includeApps = (params["includeApps"] as? Bool) ?? true
        let knownIconAppIds = Set(params["knownIconAppIds"] as? [String] ?? [])

        let runningAppsSnapshot: [(pid: pid_t, name: String, bundleId: String, isRegular: Bool, isPrimaryPolicy: Bool, isHidden: Bool, frontmost: Bool, path: String?)] = runOnMainSync {
            let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
            return NSWorkspace.shared.runningApplications.compactMap { app in
                guard !app.isTerminated, !Self.isOrbisDesktopHelperProcess(app) else { return nil }
                let rawBid = app.bundleIdentifier ?? ""
                let bPath = app.bundleURL?.path
                let isPrimaryPolicy = (app.activationPolicy == .regular)
                let isStageEligibleProcess = !Self.isSystemDaemonOrHelperBundle(bundleId: rawBid, path: bPath) &&
                    Self.isLaunchableRunningUserApp(app)
                let effectiveBid: String = {
                    if !rawBid.isEmpty { return rawBid }
                    if let bPath, !bPath.isEmpty { return bPath }
                    return ""
                }()
                let fallbackName = bPath.map {
                    URL(fileURLWithPath: $0).deletingPathExtension().lastPathComponent
                } ?? effectiveBid
                return (
                    app.processIdentifier,
                    app.localizedName ?? fallbackName,
                    effectiveBid,
                    isStageEligibleProcess,
                    isPrimaryPolicy,
                    app.isHidden,
                    app.processIdentifier == frontPid,
                    bPath
                )
            }
        }

        let regularPids = Set(runningAppsSnapshot.filter(\.isRegular).map(\.pid))
        let byPid = Dictionary(runningAppsSnapshot.map { ($0.pid, $0) }, uniquingKeysWith: { _, last in last })
        let displays = enumerateDisplays(includeStageVirtual: true)
        let activeStageWinId = StageRuntime.shared.currentTarget()?.windowID.map(String.init)

        // Bounded per-PID AX window sets to filter floating panels, closed `orderOut:` AppKit ghost buffers,
        // inspect true `kAXMinimizedAttribute` state, and read logical AppKit bounds unaffected by Exposé scaling.
        let axTrusted = AXIsProcessTrusted()
        typealias AxPidWindowSet = (all: Set<String>, stageable: Set<String>, minimized: Set<String>, bounds: [String: CGRect])
        let nowAxMs = monotonicMillis()
        var axWindowsByPid: [pid_t: AxPidWindowSet] = {
            memoLock.lock()
            defer { memoLock.unlock() }
            if !cachedAxWindowSetsMap.isEmpty,
               nowAxMs >= cachedAxWindowSetsAtMs,
               (nowAxMs - cachedAxWindowSetsAtMs) <= 450 {
                return cachedAxWindowSetsMap
            }
            return [:]
        }()
        var didPopulateAxSets = false
        func axWindowSets(for pid: pid_t) -> AxPidWindowSet {
            if let cached = axWindowsByPid[pid] { return cached }
            guard axTrusted else {
                let empty: AxPidWindowSet = ([], [], [], [:])
                axWindowsByPid[pid] = empty
                return empty
            }
            var all = Set<String>()
            var standard = Set<String>()
            var primaryDialogs = Set<String>()
            var minimized = Set<String>()
            var boundsMap: [String: CGRect] = [:]
            let deadline = monotonicMillis() + 140
            for win in axCopyChildren(stageAXApplication(pid), kAXWindowsAttribute as String) {
                guard monotonicMillis() < deadline else { break }
                AXUIElementSetMessagingTimeout(win, 0.035)
                var owner: pid_t = 0
                guard AXUIElementGetPid(win, &owner) == .success,
                      owner == pid,
                      let wid = stageAXWindowID(win) else {
                    continue
                }
                let key = String(wid)
                all.insert(key)
                if let axRect = axCopyBounds(win), stageValidFrame(axRect) {
                    boundsMap[key] = axRect
                }
                if axCopyBool(win, kAXMinimizedAttribute as String) == true {
                    minimized.insert(key)
                }
                if stageIsStandardWindow(win) {
                    standard.insert(key)
                } else if stageIsStageablePrimaryWindow(win) {
                    if axCopyBool(win, kAXModalAttribute as String) == true {
                        standard.insert(key)
                    } else {
                        primaryDialogs.insert(key)
                    }
                }
            }
            // Prefer regular document windows; if an app only has a standalone primary dialog (e.g. Preview Open File), expose it.
            let stageable = standard.isEmpty ? primaryDialogs : standard
            let res: AxPidWindowSet = (all, stageable, minimized, boundsMap)
            axWindowsByPid[pid] = res
            didPopulateAxSets = true
            return res
        }

        var windows: [[String: Any]] = []
        var windowCounts: [String: Int] = [:]
        var capturedThumbs = 0
        var seenWindowIds = Set<Int>()
        let ownPid = getpid()

        if let rawList = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
            var markedFocused = false
            for entry in rawList {
                let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
                guard layer == 0 || layer == 8 else { continue }
                let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
                guard alpha > 0.01 else { continue }
                let winPid = pid_t((entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
                guard winPid > 0, winPid != ownPid else { continue }
                if !regularPids.isEmpty && !regularPids.contains(winPid) { continue }
                let winNum = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
                guard winNum > 0, seenWindowIds.insert(winNum).inserted else { continue }

                let widStr = String(winNum)
                let cgRect = stageCGFrame(entry)
                let axSets = axTrusted ? axWindowSets(for: winPid) : nil
                let resolvedRect = axSets?.bounds[widStr] ?? cgRect
                guard let rect = resolvedRect, rect.width >= 120, rect.height >= 120 else {
                    continue
                }

                let appMeta = byPid[winPid]
                let appName = String(((entry[kCGWindowOwnerName as String] as? String) ?? appMeta?.name ?? "").prefix(256))
                let title = String(((entry[kCGWindowName as String] as? String) ?? "").prefix(512))
                let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                let isOnscreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
                let isHidden = appMeta?.isHidden ?? false
                let bundleId = String((appMeta?.bundleId ?? "").prefix(256))
                var isMinimized = !isOnscreen && !isHidden

                if let sets = axSets {
                    if sets.all.contains(widStr) {
                        guard sets.stageable.contains(widStr) else { continue }
                        isMinimized = sets.minimized.contains(widStr)
                    } else if isOnscreen {
                        if !sets.all.isEmpty || trimmedTitle.isEmpty || rect.width < 220 || rect.height < 160 {
                            continue
                        }
                    } else {
                        // Offscreen CGWindow absent from AXWindows when AX is trusted is a closed (`orderOut:`)
                        // AppKit backing buffer (e.g. closed Mail / Activity Monitor windows) — never list as live.
                        continue
                    }
                } else if (!isOnscreen || isHidden) && trimmedTitle.isEmpty {
                    continue
                }

                if !bundleId.isEmpty {
                    windowCounts[bundleId, default: 0] += 1
                }
                guard windows.count < 128 else { continue }

                let pyKey = (appName + "\u{001F}" + title) as NSString
                let py: (full: String, initials: String)
                if let cachedPy = pinyinMemoCache.object(forKey: pyKey),
                   cachedPy.count == 2,
                   let f = cachedPy[0] as? String,
                   let i = cachedPy[1] as? String {
                    py = (f, i)
                } else {
                    py = stagePinyin(appName + " " + title)
                    pinyinMemoCache.setObject([py.full, py.initials] as NSArray, forKey: pyKey)
                }
                guard stageQueryMatches(query, [appName, title, bundleId, py.full, py.initials]) else {
                    continue
                }

                let isFocused: Bool
                if let activeStageWinId {
                    isFocused = (widStr == activeStageWinId)
                } else {
                    let front = (appMeta?.frontmost ?? false) && !markedFocused && isOnscreen
                    if front { markedFocused = true }
                    isFocused = front
                }

                // Strictly match `StageLauncherWindowSchema` (z.strictObject).
                var item: [String: Any] = [
                    "windowId": widStr,
                    "pid": Int(winPid),
                    "appName": appName,
                    "title": title,
                    "bounds": [
                        "x": Int(rect.origin.x.rounded()),
                        "y": Int(rect.origin.y.rounded()),
                        "width": max(1, Int(rect.size.width.rounded())),
                        "height": max(1, Int(rect.size.height.rounded())),
                    ],
                    "isFocused": isFocused,
                    "isMinimized": isMinimized,
                    "isHidden": isHidden,
                    "pinyinFull": String(py.full.prefix(512)),
                    "pinyinInitials": String(py.initials.prefix(256)),
                ]
                if !bundleId.isEmpty {
                    item["bundleId"] = bundleId
                }
                if let did = findDisplayIdForBounds(rect, displays: displays) {
                    item["displayId"] = String(did.prefix(128))
                }
                if includeThumbnails && capturedThumbs < 16,
                   let thumb = captureWindowThumbnailBase64(windowId: CGWindowID(winNum), logicalBounds: rect) {
                    item["thumbnailJpegBase64"] = thumb
                    capturedThumbs += 1
                }
                windows.append(item)
            }
        }
        if didPopulateAxSets {
            memoLock.lock()
            cachedAxWindowSetsMap = axWindowsByPid
            cachedAxWindowSetsAtMs = nowAxMs
            memoLock.unlock()
        }

        // Stabilize window ordering across bursts so CGWindowList Z-order churn never shuffles cards mid-pull.
        windows.sort { a, b in
            let fa = (a["isFocused"] as? Bool) ?? false
            let fb = (b["isFocused"] as? Bool) ?? false
            if fa != fb { return fa && !fb }
            let ma = (a["isMinimized"] as? Bool) ?? false
            let mb = (b["isMinimized"] as? Bool) ?? false
            if ma != mb { return !ma && mb }
            let pa = (a["pid"] as? Int) ?? 0
            let pb = (b["pid"] as? Int) ?? 0
            if pa != pb { return pa < pb }
            let wa = Int((a["windowId"] as? String) ?? "0") ?? 0
            let wb = Int((b["windowId"] as? String) ?? "0") ?? 0
            return wa < wb
        }

        if !includeApps {
            return [
                "windows": windows,
                "apps": [],
            ]
        }

        // Build or reuse 15-second memoized App catalog (Dock pinned apps + /Applications scan + Pinyin),
        // overlaying live `runningAppsSnapshot` (`isRunning`, `pid`, `windowCount`) on every request.
        let nowCatalogMs = monotonicMillis()
        let baseCatalog: [CachedAppMetadata] = {
            memoLock.lock()
            if !cachedAppCatalog.isEmpty,
               nowCatalogMs >= cachedAppCatalogAtMs,
               (nowCatalogMs - cachedAppCatalogAtMs) <= 15_000 {
                let hit = cachedAppCatalog
                memoLock.unlock()
                return hit
            }
            memoLock.unlock()

            var seenBundles = Set<String>()
            var dockOrder: [String: Int] = [:]
            var rawEntries: [(name: String, bundleId: String, path: String?)] = []

            for (index, tile) in readDockApps().enumerated() {
                dockOrder[tile.bundleId] = index
                if seenBundles.insert(tile.bundleId).inserted {
                    let name = FileManager.default.displayName(atPath: tile.url.path)
                        .replacingOccurrences(of: ".app", with: "")
                    rawEntries.append((name, tile.bundleId, tile.url.path))
                }
            }

            let appDirs = Self.applicationSearchDirectories()
            for root in appDirs {
                guard let urls = try? FileManager.default.contentsOfDirectory(
                    at: URL(fileURLWithPath: root),
                    includingPropertiesForKeys: nil
                ) else {
                    continue
                }
                for url in urls where url.pathExtension == "app" {
                    guard let bundle = Bundle(url: url),
                          let bid = bundle.bundleIdentifier,
                          !bid.isEmpty,
                          seenBundles.insert(bid).inserted else {
                        continue
                    }
                    let name = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
                        ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
                        ?? url.deletingPathExtension().lastPathComponent
                    rawEntries.append((name, bid, url.path))
                }
            }

            let built: [CachedAppMetadata] = rawEntries.map { item in
                let py = stagePinyin(item.name)
                return CachedAppMetadata(
                    bundleId: item.bundleId,
                    name: item.name,
                    path: item.path,
                    dockIndex: dockOrder[item.bundleId],
                    isBackgroundStub: isBackgroundAgentOrStubBundle(bundleId: item.bundleId, path: item.path),
                    pinyinFull: String(py.full.prefix(512)),
                    pinyinInitials: String(py.initials.prefix(256))
                )
            }
            memoLock.lock()
            cachedAppCatalog = built
            cachedAppCatalogAtMs = nowCatalogMs
            memoLock.unlock()
            return built
        }()

        let runningByBundle = Dictionary(
            runningAppsSnapshot
                .filter { $0.isRegular && !$0.bundleId.isEmpty }
                .map { ($0.bundleId, $0) },
            uniquingKeysWith: { first, second in
                if first.frontmost != second.frontmost {
                    return first.frontmost ? first : second
                }
                if first.isPrimaryPolicy != second.isPrimaryPolicy {
                    return first.isPrimaryPolicy ? first : second
                }
                return first
            }
        )

        var mergedCatalog: [(meta: CachedAppMetadata, pid: pid_t?, path: String?)] = []
        var includedBundles = Set<String>()
        for meta in baseCatalog {
            includedBundles.insert(meta.bundleId)
            let run = runningByBundle[meta.bundleId]
            mergedCatalog.append((meta, run?.pid, run?.path ?? meta.path))
        }
        for app in runningAppsSnapshot where app.isRegular && !app.bundleId.isEmpty && includedBundles.insert(app.bundleId).inserted {
            let py = stagePinyin(app.name)
            let meta = CachedAppMetadata(
                bundleId: app.bundleId,
                name: app.name,
                path: app.path,
                dockIndex: nil,
                isBackgroundStub: isBackgroundAgentOrStubBundle(bundleId: app.bundleId, path: app.path),
                pinyinFull: String(py.full.prefix(512)),
                pinyinInitials: String(py.initials.prefix(256))
            )
            mergedCatalog.append((meta, app.pid, app.path))
        }

        var appRows: [[String: Any]] = []
        for entry in mergedCatalog {
            if appRows.count >= 256 { break }
            let meta = entry.meta
            let openCount = windowCounts[meta.bundleId] ?? 0
            if openCount == 0 && meta.isBackgroundStub {
                continue
            }
            let appId = String(meta.bundleId.prefix(256))
            let appName = String(meta.name.prefix(256))
            guard stageQueryMatches(query, [appName, appId, meta.pinyinFull, meta.pinyinInitials]) else {
                continue
            }
            // Strictly match `StageLauncherAppSchema` (z.strictObject).
            var row: [String: Any] = [
                "appId": appId,
                "appName": appName,
                "bundleId": appId,
                "isRunning": entry.pid != nil,
                "windowCount": min(128, openCount),
                "pinyinFull": meta.pinyinFull,
                "pinyinInitials": meta.pinyinInitials,
            ]
            if let pid = entry.pid, pid > 0 {
                row["pid"] = Int(pid)
            }
            if let dIdx = meta.dockIndex {
                row["dockIndex"] = min(256, dIdx)
            }
            if !knownIconAppIds.contains(appId),
               let path = entry.path,
               let iconB64 = appIconPngBase64(path: path) {
                row["iconPngBase64"] = iconB64
            }
            appRows.append(row)
        }

        // Attach icons onto windows whose app wasn't already delivered with an icon (e.g. title-only query match).
        let deliveredAppIds = Set(appRows.compactMap { $0["iconPngBase64"] != nil ? ($0["appId"] as? String) : nil })
        for idx in windows.indices {
            guard let pid = (windows[idx]["pid"] as? NSNumber)?.int32Value,
                  let app = byPid[pid_t(pid)],
                  !deliveredAppIds.contains(app.bundleId),
                  !knownIconAppIds.contains(app.bundleId),
                  let path = app.path,
                  let iconB64 = appIconPngBase64(path: path) else {
                continue
            }
            windows[idx]["iconPngBase64"] = iconB64
        }

        appRows.sort {
            ($0["appName"] as? String ?? "").localizedStandardCompare($1["appName"] as? String ?? "") == .orderedAscending
        }

        return [
            "windows": windows,
            "apps": appRows,
        ]
    }
}
