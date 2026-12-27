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
        "com.anthropic.claude-code-url-handler",
        "io.tailscale.ipn.macsys",
        "com.orbis.host",
        "com.orbis.host.desktop-helper",
    ]

    static func isTopLevelUserAppPath(_ path: String?) -> Bool {
        guard let path, !path.isEmpty else { return false }
        if path.contains(".app/Contents/") || path.hasSuffix(".appex") || path.contains("/.") {
            return false
        }
        return path.hasSuffix(".app")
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
        let lower = bundleId.lowercased()
        if Self.nonWindowedBundleIds.contains(lower) {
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
        let url = URL(fileURLWithPath: path).resolvingSymlinksInPath()
        let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
        let key = "\(url.path):\(modified?.timeIntervalSince1970 ?? 0)" as NSString
        if let hit = iconCache.object(forKey: key) {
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
            return encoded
        }
    }

    private func captureWindowThumbnailBase64(windowId: CGWindowID) -> String? {
        guard let image = CGWindowListCreateImage(.null, .optionIncludingWindow, windowId, [.bestResolution]),
              image.width > 0, image.height > 0 else {
            return nil
        }
        let (tw, th) = computeScaledDimensions(srcWidth: image.width, srcHeight: image.height, maxDimension: 240, forceEven: false)
        guard let compact = resizeCGImage(image, width: tw, height: th),
              let data = encodeCGImage(compact, format: "jpeg", quality: 62, maxBytes: 120_000)?.data else {
            return nil
        }
        return data.base64EncodedString()
    }

    func handleList(params: [String: Any]) -> [String: Any] {
        let query = (params["query"] as? String) ?? ""
        let includeThumbnails = (params["includeThumbnails"] as? Bool) ?? false
        let knownIconAppIds = Set(params["knownIconAppIds"] as? [String] ?? [])

        let runningAppsSnapshot: [(pid: pid_t, name: String, bundleId: String, isRegular: Bool, isHidden: Bool, frontmost: Bool, path: String?)] = runOnMainSync {
            let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
            return NSWorkspace.shared.runningApplications.map { app in
                let bid = app.bundleIdentifier ?? ""
                let bPath = app.bundleURL?.path
                let isStageEligibleProcess = app.activationPolicy == .regular ||
                    (app.activationPolicy == .accessory && Self.isTopLevelUserAppPath(bPath))
                return (
                    app.processIdentifier,
                    app.localizedName ?? bid,
                    bid,
                    isStageEligibleProcess,
                    app.isHidden,
                    app.processIdentifier == frontPid,
                    bPath
                )
            }
        }

        let regularPids = Set(runningAppsSnapshot.filter(\.isRegular).map(\.pid))
        let byPid = Dictionary(runningAppsSnapshot.map { ($0.pid, $0) }, uniquingKeysWith: { _, last in last })
        let displays = enumerateDisplays()
        let activeStageWinId = StageRuntime.shared.currentTarget()?.windowID.map(String.init)

        // Bounded per-PID AX window sets to filter floating panels, closed `orderOut:` AppKit ghost buffers,
        // and inspect true `kAXMinimizedAttribute` state.
        let axTrusted = AXIsProcessTrusted()
        var axWindowsByPid: [pid_t: (all: Set<String>, stageable: Set<String>, minimized: Set<String>)] = [:]
        func axWindowSets(for pid: pid_t) -> (all: Set<String>, stageable: Set<String>, minimized: Set<String>) {
            if let cached = axWindowsByPid[pid] { return cached }
            guard axTrusted else {
                let empty = (Set<String>(), Set<String>(), Set<String>())
                axWindowsByPid[pid] = empty
                return empty
            }
            var all = Set<String>()
            var standard = Set<String>()
            var primaryDialogs = Set<String>()
            var minimized = Set<String>()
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
                if axCopyBool(win, kAXMinimizedAttribute as String) == true {
                    minimized.insert(key)
                }
                if stageIsStandardWindow(win) {
                    standard.insert(key)
                } else if stageIsStageablePrimaryWindow(win) {
                    primaryDialogs.insert(key)
                }
            }
            // Prefer regular document windows; if an app only has a standalone primary dialog (e.g. Preview Open File), expose it.
            let stageable = standard.isEmpty ? primaryDialogs : standard
            let res = (all, stageable, minimized)
            axWindowsByPid[pid] = res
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

                guard let rect = stageCGFrame(entry), rect.width >= 120, rect.height >= 120 else {
                    continue
                }

                let appMeta = byPid[winPid]
                let appName = String(((entry[kCGWindowOwnerName as String] as? String) ?? appMeta?.name ?? "").prefix(256))
                let title = String(((entry[kCGWindowName as String] as? String) ?? "").prefix(512))
                let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                let isOnscreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
                let isHidden = appMeta?.isHidden ?? false
                let widStr = String(winNum)
                let bundleId = String((appMeta?.bundleId ?? "").prefix(256))
                var isMinimized = !isOnscreen && !isHidden

                if axTrusted {
                    let sets = axWindowSets(for: winPid)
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

                let py = stagePinyin(appName + " " + title)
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
                   let thumb = captureWindowThumbnailBase64(windowId: CGWindowID(winNum)) {
                    item["thumbnailJpegBase64"] = thumb
                    capturedThumbs += 1
                }
                windows.append(item)
            }
        }

        // Build App catalog: running regular apps + Dock pinned apps + /Applications directories.
        var seenBundles = Set<String>()
        var catalog: [(name: String, bundleId: String, pid: pid_t?, path: String?)] = []

        for app in runningAppsSnapshot where app.isRegular && !app.bundleId.isEmpty && seenBundles.insert(app.bundleId).inserted {
            catalog.append((app.name, app.bundleId, app.pid, app.path))
        }

        var dockOrder: [String: Int] = [:]
        for (index, tile) in readDockApps().enumerated() {
            dockOrder[tile.bundleId] = index
            if seenBundles.insert(tile.bundleId).inserted {
                let name = FileManager.default.displayName(atPath: tile.url.path)
                catalog.append((name, tile.bundleId, nil, tile.url.path))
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
                catalog.append((name, bid, nil, url.path))
            }
        }

        var appRows: [[String: Any]] = []
        for app in catalog {
            if appRows.count >= 256 { break }
            let openCount = windowCounts[app.bundleId] ?? 0
            if openCount == 0 && isBackgroundAgentOrStubBundle(bundleId: app.bundleId, path: app.path) {
                continue
            }
            let appId = String(app.bundleId.prefix(256))
            let appName = String(app.name.prefix(256))
            let py = stagePinyin(appName)
            guard stageQueryMatches(query, [appName, appId, py.full, py.initials]) else {
                continue
            }
            // Strictly match `StageLauncherAppSchema` (z.strictObject).
            var row: [String: Any] = [
                "appId": appId,
                "appName": appName,
                "bundleId": appId,
                "isRunning": app.pid != nil,
                "windowCount": min(128, windowCounts[app.bundleId] ?? 0),
                "pinyinFull": String(py.full.prefix(512)),
                "pinyinInitials": String(py.initials.prefix(256)),
            ]
            if let pid = app.pid, pid > 0 {
                row["pid"] = Int(pid)
            }
            if let dIdx = dockOrder[app.bundleId] {
                row["dockIndex"] = min(256, dIdx)
            }
            if !knownIconAppIds.contains(appId),
               let path = app.path,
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
