import AppKit
import ApplicationServices
import Carbon
import Foundation

// MARK: - Native App Menu Bar Reader & Action Invoker (`launcherQueue`, Zero Blocking)

func stageFormatMenuShortcutFromRaw(
    cmdChar: String?,
    modifiersMask: Int,
    virtualKey: Int?
) -> String? {
    let trimmedChar = (cmdChar ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let keyToken: String? = {
        if !trimmedChar.isEmpty {
            let scalars = Array(trimmedChar.unicodeScalars)
            if scalars.count == 1 {
                switch scalars[0].value {
                case 0x08, 0x7F: return "⌫"
                case 0x09: return "⇥"
                case 0x0D, 0x03: return "⏎"
                case 0x1B: return "⎋"
                case 0x20: return "Space"
                default:
                    if scalars[0].value > 0x20 && scalars[0].value != 0xF700 {
                        return trimmedChar.uppercased()
                    }
                }
            } else {
                return trimmedChar.uppercased()
            }
        }
        guard let vk = virtualKey else { return nil }
        switch vk {
        case kVK_Return, kVK_ANSI_KeypadEnter: return "⏎"
        case kVK_Tab: return "⇥"
        case kVK_Space: return "Space"
        case kVK_Delete: return "⌫"
        case kVK_ForwardDelete: return "⌦"
        case kVK_Escape: return "⎋"
        case kVK_LeftArrow: return "←"
        case kVK_RightArrow: return "→"
        case kVK_UpArrow: return "↑"
        case kVK_DownArrow: return "↓"
        case kVK_PageUp: return "⇞"
        case kVK_PageDown: return "⇟"
        case kVK_Home: return "↖"
        case kVK_End: return "↘"
        case kVK_F1: return "F1"
        case kVK_F2: return "F2"
        case kVK_F3: return "F3"
        case kVK_F4: return "F4"
        case kVK_F5: return "F5"
        case kVK_F6: return "F6"
        case kVK_F7: return "F7"
        case kVK_F8: return "F8"
        case kVK_F9: return "F9"
        case kVK_F10: return "F10"
        case kVK_F11: return "F11"
        case kVK_F12: return "F12"
        default: return nil
        }
    }()
    guard let keyToken, !keyToken.isEmpty else { return nil }

    // AXMenuItemCmdModifiers bitmask (Carbon/HIServices):
    // bit 0 (1): Shift, bit 1 (2): Option, bit 2 (4): Control, bit 3 (8): No Command
    var prefix = ""
    if (modifiersMask & (1 << 2)) != 0 { prefix += "⌃" }
    if (modifiersMask & (1 << 1)) != 0 { prefix += "⌥" }
    if (modifiersMask & (1 << 0)) != 0 { prefix += "⇧" }
    if (modifiersMask & (1 << 3)) == 0 { prefix += "⌘" }
    return prefix + keyToken
}

private func stageFormatMenuShortcut(_ item: AXUIElement) -> String? {
    let cmdChar = axCopyString(item, kAXMenuItemCmdCharAttribute as String)
    let modsNum = stageAXValue(item, kAXMenuItemCmdModifiersAttribute as String) as? NSNumber
    let vkNum = stageAXValue(item, kAXMenuItemCmdVirtualKeyAttribute as String) as? NSNumber
    return stageFormatMenuShortcutFromRaw(
        cmdChar: cmdChar,
        modifiersMask: modsNum?.intValue ?? 0,
        virtualKey: vkNum?.intValue
    )
}

private func stageMenuSubmenu(_ element: AXUIElement) -> AXUIElement? {
    if let direct = stageAXElement(element, "AXSubmenu") {
        AXUIElementSetMessagingTimeout(direct, 0.05)
        return direct
    }
    if let child = axCopyChildren(element).first(where: { stageAXRole($0) == "AXMenu" }) {
        AXUIElementSetMessagingTimeout(child, 0.05)
        return child
    }
    return nil
}

final class StageMenuBar: @unchecked Sendable {
    static let shared = StageMenuBar()

    private let maxChildrenPerMenu = 96
    private let maxSearchDepth = 4
    private let maxSearchMatches = 80

    private func resolveTargetPid(_ params: [String: Any]) -> (pid: pid_t, appName: String) {
        if let explicit = (params["pid"] as? NSNumber)?.int32Value, explicit > 0 {
            let name = runOnMainSync {
                NSRunningApplication(processIdentifier: explicit)?.localizedName
            } ?? ""
            return (explicit, name)
        }
        if let target = StageRuntime.shared.currentTarget(),
           let pid = target.pid,
           pid > 0 {
            let name = target.appName ?? runOnMainSync {
                NSRunningApplication(processIdentifier: pid)?.localizedName
            } ?? ""
            return (pid, name)
        }
        let front: (pid_t, String) = runOnMainSync {
            guard let app = NSWorkspace.shared.frontmostApplication else { return (0, "") }
            return (app.processIdentifier, app.localizedName ?? "")
        }
        return front
    }

    private func copyMenuBarRoots(pid: pid_t) -> [AXUIElement]? {
        guard pid > 0, AXIsProcessTrusted() else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.06)
        guard let menuBar = stageAXElement(app, kAXMenuBarAttribute as String) else { return nil }
        AXUIElementSetMessagingTimeout(menuBar, 0.05)
        let roots = axCopyChildren(menuBar)
        return roots.isEmpty ? nil : roots
    }

    private func isSystemAppleMenuRoot(index: Int, title: String) -> Bool {
        if index == 0 && (title == "Apple" || title == "" || title.isEmpty) {
            return true
        }
        return title.isEmpty
    }

    private func serializeMenuItem(
        _ element: AXUIElement,
        menuPath: [Int],
        breadcrumb: String? = nil,
        includePinyin: Bool = false
    ) -> [String: Any]? {
        AXUIElementSetMessagingTimeout(element, 0.04)
        let rawTitle = (axCopyString(element, kAXTitleAttribute as String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let submenu = stageMenuSubmenu(element)
        let hasSubmenu = submenu != nil

        if rawTitle.isEmpty && !hasSubmenu {
            return [
                "title": "",
                "menuPath": menuPath,
                "enabled": false,
                "hasSubmenu": false,
                "isSeparator": true,
            ]
        }
        guard !rawTitle.isEmpty else { return nil }

        let enabled = axCopyBool(element, kAXEnabledAttribute as String) ?? true
        let mark = (axCopyString(element, kAXMenuItemMarkCharAttribute as String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        var dict: [String: Any] = [
            "title": rawTitle,
            "menuPath": menuPath,
            "enabled": enabled,
            "hasSubmenu": hasSubmenu,
        ]
        if !mark.isEmpty {
            dict["checked"] = true
        }
        if !hasSubmenu, let shortcut = stageFormatMenuShortcut(element) {
            dict["shortcut"] = shortcut
        }
        if let breadcrumb, !breadcrumb.isEmpty {
            dict["breadcrumb"] = breadcrumb
        }
        if includePinyin {
            let py = stagePinyin(breadcrumb ?? rawTitle)
            if !py.full.isEmpty { dict["pinyinFull"] = py.full }
            if !py.initials.isEmpty { dict["pinyinInitials"] = py.initials }
        }
        return dict
    }

    private func trimRedundantSeparators(_ items: [[String: Any]]) -> [[String: Any]] {
        var cleaned: [[String: Any]] = []
        for item in items {
            let isSep = (item["isSeparator"] as? Bool) == true
            if isSep {
                if cleaned.isEmpty { continue }
                if (cleaned.last?["isSeparator"] as? Bool) == true { continue }
            }
            cleaned.append(item)
        }
        if (cleaned.last?["isSeparator"] as? Bool) == true {
            cleaned.removeLast()
        }
        return cleaned
    }

    private func searchMenuTree(
        elements: [AXUIElement],
        parentPath: [Int],
        parentLabels: [String],
        depth: Int,
        query: String,
        visited: inout [AXUIElement],
        matches: inout [[String: Any]]
    ) {
        guard depth <= maxSearchDepth, matches.count < maxSearchMatches else { return }
        for (idx, element) in elements.prefix(maxChildrenPerMenu).enumerated() {
            if matches.count >= maxSearchMatches { break }
            let currentPath = parentPath + [idx]
            AXUIElementSetMessagingTimeout(element, 0.04)
            let title = (axCopyString(element, kAXTitleAttribute as String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if parentPath.isEmpty && isSystemAppleMenuRoot(index: idx, title: title) {
                continue
            }
            guard !title.isEmpty else { continue }

            let nextLabels = parentLabels + [title]
            let crumb = nextLabels.joined(separator: " › ")

            if let submenu = stageMenuSubmenu(element) {
                if depth < maxSearchDepth, !visited.contains(where: { CFEqual($0, submenu) }) {
                    visited.append(submenu)
                    let children = axCopyChildren(submenu)
                    searchMenuTree(
                        elements: children,
                        parentPath: currentPath,
                        parentLabels: nextLabels,
                        depth: depth + 1,
                        query: query,
                        visited: &visited,
                        matches: &matches
                    )
                }
            } else {
                let py = stagePinyin(crumb)
                if stageQueryMatches(query, [title, crumb, py.full, py.initials]),
                   var serialized = serializeMenuItem(element, menuPath: currentPath, breadcrumb: crumb) {
                    if !py.full.isEmpty { serialized["pinyinFull"] = py.full }
                    if !py.initials.isEmpty { serialized["pinyinInitials"] = py.initials }
                    matches.append(serialized)
                }
            }
        }
    }

    func handleList(params: [String: Any]) -> [String: Any] {
        let (pid, appName) = resolveTargetPid(params)
        let rawParentPath = (params["parentPath"] as? [NSNumber])?.map(\.intValue)
            ?? (params["parentPath"] as? [Int])
            ?? []
        let parentPath = Array(rawParentPath.prefix(5))
        let query = ((params["query"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        var response: [String: Any] = [
            "items": [[String: Any]](),
        ]
        if pid > 0 { response["pid"] = Int(pid) }
        if !appName.isEmpty { response["appName"] = appName }
        if !parentPath.isEmpty { response["parentPath"] = parentPath }

        guard let roots = copyMenuBarRoots(pid: pid) else {
            return response
        }

        if !query.isEmpty {
            var visited: [AXUIElement] = []
            var matches: [[String: Any]] = []
            searchMenuTree(
                elements: roots,
                parentPath: [],
                parentLabels: [],
                depth: 0,
                query: query,
                visited: &visited,
                matches: &matches
            )
            response["items"] = matches
            return response
        }

        if !parentPath.isEmpty {
            var currentElements = roots
            var labels: [String] = []
            for idx in parentPath {
                guard currentElements.indices.contains(idx) else {
                    return response
                }
                let node = currentElements[idx]
                AXUIElementSetMessagingTimeout(node, 0.04)
                let t = (axCopyString(node, kAXTitleAttribute as String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { labels.append(t) }
                guard let submenu = stageMenuSubmenu(node) else {
                    return response
                }
                currentElements = axCopyChildren(submenu)
            }
            var subItems: [[String: Any]] = []
            for (idx, child) in currentElements.prefix(maxChildrenPerMenu).enumerated() {
                if let item = serializeMenuItem(child, menuPath: parentPath + [idx]) {
                    subItems.append(item)
                }
            }
            response["items"] = trimRedundantSeparators(subItems)
            return response
        }

        // Top-level menu bar headers
        var topItems: [[String: Any]] = []
        for (idx, root) in roots.prefix(32).enumerated() {
            AXUIElementSetMessagingTimeout(root, 0.04)
            let title = (axCopyString(root, kAXTitleAttribute as String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if isSystemAppleMenuRoot(index: idx, title: title) {
                continue
            }
            let hasSubmenu = stageMenuSubmenu(root) != nil
            let enabled = axCopyBool(root, kAXEnabledAttribute as String) ?? true
            topItems.append([
                "title": title,
                "menuPath": [idx],
                "enabled": enabled,
                "hasSubmenu": hasSubmenu,
            ])
        }
        response["items"] = topItems
        return response
    }

    func handleInvoke(
        params: [String: Any],
        stageQueue: DispatchQueue? = nil,
        stream: StreamController? = nil,
        observer: StageObserver? = nil,
        writer: PacketWriter? = nil
    ) -> Result<[String: Any], HelperError> {
        let rawPath = (params["menuPath"] as? [NSNumber])?.map(\.intValue)
            ?? (params["menuPath"] as? [Int])
            ?? []
        guard (1...6).contains(rawPath.count), rawPath.allSatisfy({ $0 >= 0 && $0 <= 255 }) else {
            return .failure(HelperError(code: "menu_path_invalid"))
        }
        let (pid, appName) = resolveTargetPid(params)
        if StageRuntime.shared.currentTarget()?.mode == "stage" {
            _ = stageDismissSystemWindowOverlaysIfNeeded(timeoutMs: 780)
        }
        if pid > 0 {
            let frontPid: pid_t = runOnMainSync {
                NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
            }
            if frontPid != pid {
                if StageRuntime.shared.currentTarget()?.mode == "stage" {
                    StageRuntime.shared.anchorCursorOnVirtualDisplayIfIdle()
                }
                _ = runOnMainSync {
                    NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps])
                }
                usleep(30_000)
            }
        }
        guard let roots = copyMenuBarRoots(pid: pid) else {
            return .failure(HelperError(code: "menu_bar_unavailable"))
        }
        let beforeWindowIds = Set(
            axCopyChildren(stageAXApplication(pid), kAXWindowsAttribute as String)
                .compactMap(stageAXWindowID)
        )

        var currentElements = roots
        for (level, index) in rawPath.enumerated() {
            guard currentElements.indices.contains(index) else {
                return .failure(HelperError(code: "menu_path_invalid"))
            }
            let target = currentElements[index]
            AXUIElementSetMessagingTimeout(target, 0.06)
            if axCopyBool(target, kAXEnabledAttribute as String) == false {
                return .failure(HelperError(code: "menu_item_disabled"))
            }
            if level + 1 < rawPath.count {
                guard let submenu = stageMenuSubmenu(target) else {
                    return .failure(HelperError(code: "menu_submenu_unavailable"))
                }
                currentElements = axCopyChildren(submenu)
            } else {
                guard stageMenuSubmenu(target) == nil else {
                    return .failure(HelperError(code: "menu_item_is_submenu"))
                }
                let title = (axCopyString(target, kAXTitleAttribute as String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                StageRuntime.shared.markRemoteInteraction()
                guard !title.isEmpty,
                      AXUIElementPerformAction(target, kAXPressAction as CFString) == .success else {
                    return .failure(HelperError(code: "menu_press_failed"))
                }
                // Follow-through check for newly opened standard windows (e.g., "新建窗口", "设置…", "打开…")
                // that some apps spawn on the physical screen without firing kAXFocusedWindowChangedNotification immediately.
                if let stageQueue, let stream, let observer, let writer, pid > 0 {
                    final class AdoptOnceBox: @unchecked Sendable {
                        var done = false
                    }
                    let adoptOnce = AdoptOnceBox()
                    for delayMs in [65, 190, 380, 680] {
                        stageQueue.asyncAfter(deadline: .now() + .milliseconds(delayMs)) {
                            guard !adoptOnce.done,
                                  let cur = StageRuntime.shared.currentTarget(),
                                  cur.mode == "stage",
                                  StageRuntime.shared.currentDisplay()?.isReady == true else {
                                return
                            }
                            let appAx = stageAXApplication(pid)
                            var candidates: [AXUIElement] = []
                            if let fw = stageAXElement(appAx, kAXFocusedWindowAttribute as String) {
                                candidates.append(fw)
                            }
                            candidates.append(contentsOf: axCopyChildren(appAx, kAXWindowsAttribute as String))
                            var foundWid: CGWindowID? = nil
                            for win in candidates {
                                AXUIElementSetMessagingTimeout(win, 0.04)
                                guard let wid = stageAXWindowID(win), wid != cur.windowID else { continue }
                                if !beforeWindowIds.contains(wid) && stageIsStandardWindow(win) {
                                    foundWid = wid
                                    break
                                }
                            }
                            // Fallback to CGWindowList in case Finder/AppKit spawned a standard layer-0 window not yet in AXWindows.
                            if foundWid == nil,
                               let cgRows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
                                for row in cgRows {
                                    let ownerPid = pid_t((row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
                                    guard ownerPid == pid else { continue }
                                    let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
                                    guard layer == 0,
                                          let rect = stageCGFrame(row),
                                          rect.width >= 160, rect.height >= 140 else { continue }
                                    let wid = CGWindowID((row[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0)
                                    guard wid != kCGNullWindowID, wid != cur.windowID, !beforeWindowIds.contains(wid) else { continue }
                                    if let resolved = StageWindowIdentity(id: wid, pid: pid).resolve(), !stageIsStandardWindow(resolved) {
                                        continue
                                    }
                                    foundWid = wid
                                    break
                                }
                            }
                            guard let newWid = foundWid else { return }
                            adoptOnce.done = true
                            let bundleId: String = runOnMainSync {
                                NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? cur.bundleId ?? ""
                            }
                            StageWindowManager.shared.adoptFocusedWindowOnStage(
                                windowId: newWid,
                                pid: pid,
                                appName: appName,
                                bundleId: bundleId,
                                stream: stream,
                                observer: observer,
                                writer: writer
                            )
                        }
                    }
                }
                return .success([
                    "ok": true,
                    "triggeredTitle": title,
                ])
            }
        }
        return .failure(HelperError(code: "menu_path_invalid"))
    }
}
