import Foundation
import Combine

func connectionProtocolText(connected: Bool) -> String {
    connected ? "WS" : L10n.tr("暂不可用")
}

func connectionLatencyText(_ rttMs: Double?, connected: Bool) -> String {
    guard connected, let rttMs, rttMs.isFinite, rttMs >= 0 else { return L10n.tr("暂不可用") }
    return String(format: "%.0f ms", locale: Locale(identifier: "en_US_POSIX"), rttMs.rounded())
}

/// A promoted or removed reading anchor keeps the pixel offset instead of dragging the reader.
func catalogAnchorMoved(previous: [String], current: [String], anchor: String, updated: Set<String>? = nil) -> Bool {
    guard let old = previous.firstIndex(of: anchor), let next = current.firstIndex(of: anchor) else { return true }
    if let updated { return old != next && updated.contains(anchor) }
    let positions = Dictionary(uniqueKeysWithValues: current.enumerated().map { ($0.element, $0.offset) })
    return previous[..<old].contains { (positions[$0] ?? -1) > next }
}
import Combine

struct SessionProviderOption: Identifiable {
    let key: String
    let label: String
    var id: String { key }
}

func sessionProviderOptions(_ sessions: [SessionSummary], kind: String, current: String?, knownProviders: [String] = [], hasUnknown: Bool = false) -> [SessionProviderOption] {
    let rows = sessions.filter { $0.agentKind == kind }
    var result = [SessionProviderOption(key: "current", label: current.map { L10n.tr("{0}（当前使用）", $0) } ?? L10n.tr("当前 provider（尚未获取）")),
                  SessionProviderOption(key: "all", label: L10n.tr("全部 provider"))]
    let providers = Set((rows.compactMap(\.modelProvider) + knownProviders).filter { !$0.isEmpty }).sorted()
    result += providers.filter { $0 != current }.map { SessionProviderOption(key: "provider:" + $0, label: $0) }
    if hasUnknown || rows.contains(where: { $0.modelProvider == nil || $0.modelProvider?.isEmpty == true }) {
        result.append(SessionProviderOption(key: "unknown", label: L10n.tr("未知 provider")))
    }
    return result
}

func matchesSessionProvider(_ session: SessionSummary, filter: String, current: String?) -> Bool {
    let provider = session.modelProvider.flatMap { $0.isEmpty ? nil : $0 }
    switch filter {
    case "all": return true
    case "current": return current != nil && provider == current
    case "unknown": return provider == nil
    default: return filter.hasPrefix("provider:") && provider == String(filter.dropFirst("provider:".count))
    }
}

/// Session list time in the app's own language: 今天 / 昨天 with a clock time, then a date.
func sessionTimeTitle(_ milliseconds: Int64, now: Date = Date(), calendar: Calendar = .current, absoluteTime: Bool = false) -> String {
    let date = Date(timeIntervalSince1970: Double(milliseconds) / 1000)
    let formatter = DateFormatter()
    formatter.locale = L10n.locale; formatter.calendar = calendar; formatter.timeZone = calendar.timeZone
    if absoluteTime { formatter.dateFormat = L10n.tr("yyyy年M月d日") + " HH:mm" }
    else if calendar.isDate(date, inSameDayAs: now) { formatter.dateFormat = L10n.tr("今天 HH:mm") }
    else if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) { formatter.dateFormat = L10n.tr("昨天 HH:mm") }
    else if calendar.isDate(date, equalTo: now, toGranularity: .year) { formatter.dateFormat = L10n.tr("M月d日") }
    else { formatter.dateFormat = L10n.tr("yyyy年M月d日") }
    return formatter.string(from: date)
}

/// A Codex session owned by a provider other than the current one; nil when it matches or is unknown.
func sessionOtherProvider(_ session: SessionSummary, current: String?) -> String? {
    guard session.agentKind == "codex" || session.agentKind == "codexDesktop",
          let provider = session.modelProvider, !provider.isEmpty, let current, provider != current else { return nil }
    return provider
}

/// Label for a slash command's source; nil for the agent's own built-ins (same words as Android).
func slashSourceTitle(_ source: String?) -> String? {
    switch source {
    case nil, "builtin": return nil
    case "extension": return L10n.tr("扩展")
    case "prompt": return L10n.tr("模板")
    case "skill": return "Skill"
    default: return source
    }
}

/// How a message sent during a running turn is delivered; the same words on Android.
func deliveryTitle(_ delivery: String) -> String { delivery == "steer" ? L10n.tr("插入当前任务") : L10n.tr("完成后发送") }

func runtimeStatusTitle(_ status: String) -> String {
    switch status {
    case "running": return L10n.tr("运行中")
    case "compacting": return L10n.tr("压缩中")
    case "background": return L10n.tr("子代理运行中")
    case "background_commands": return L10n.tr("空闲")
    case "tasks_unknown": return L10n.tr("后台任务状态待核对")
    case "waiting", "waiting_interaction", "waiting_local_interaction": return L10n.tr("等待交互")
    case "error": return L10n.tr("异常")
    case "idle": return L10n.tr("空闲")
    case "unknown": return L10n.tr("状态待核对")
    case "starting": return L10n.tr("启动中")
    case "launch_unconfirmed": return L10n.tr("启动未确认")
    default: return status
    }
}

func sessionMessagePreview(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    var sentence = ""
    for character in trimmed {
        if character == "\n" || character == "\r" { break }
        sentence.append(character)
        if "。！？.!?".contains(character) { break }
    }
    sentence = sentence.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return sentence.count > 40 ? String(sentence.prefix(39)).trimmingCharacters(in: .whitespaces) + "…" : sentence
}

func sessionTitle(runtime: RuntimeSummary?, session: SessionSummary?, messages: [ChatMessage] = []) -> String {
    let explicitTitleClear = runtime?.sessionName == "" || session?.name == ""
    if !explicitTitleClear {
        for candidate in [runtime?.sessionName, session?.name] {
            if let title = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
               !title.isEmpty, title != session?.sessionId, title != runtime?.sessionId, title != runtime?.directorySessionId {
                return title
            }
        }
    }
    let unreconciledRuntimeClear = runtime?.sessionName == "" && session?.name != ""
    if !unreconciledRuntimeClear,
       let cached = session?.cachedDisplayName?.trimmingCharacters(in: .whitespacesAndNewlines), !cached.isEmpty {
        return cached
    }
    if let preview = sessionMessagePreview(session?.firstMessage) { return preview }
    for message in messages where message.role == "user" {
        if let preview = sessionMessagePreview(message.content.filter { $0.type == "text" }.compactMap(\.text).joined(separator: "\n")) { return preview }
    }
    return session?.sessionId ?? runtime?.sessionId ?? runtime?.runtimeId ?? L10n.tr("Session 已离线")
}

func directoryTitle(_ path: String) -> String {
    path.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? path
}

func remoteBrowsePath(parent: String?, name: String) -> String {
    guard let parent, !parent.isEmpty else { return name }
    if parent.hasSuffix("/") || parent.hasSuffix("\\") { return parent + name }
    let separator = parent.hasPrefix("/") || (parent.contains("/") && !parent.contains("\\")) ? "/" : "\\"
    return parent + separator + name
}

/// Include the pairing namespace and session identity: a different computer,
/// re-pairing, or a runtime moving to another session must never inherit a draft.
func localSessionKey(host: HostPairing?, runtime: RuntimeSummary) -> String {
    let components = [host?.relay.relayUrl ?? "", host?.relay.deviceId ?? "", host?.hostId ?? "",
                      runtime.codexCatalogId == nil ? runtime.runtimeId : "codex-history", runtime.directorySessionId ?? ""]
    return components.map { "\($0.utf8.count):\($0)" }.joined()
}

func offlineSessionKey(host: HostPairing?, sessionId: String) -> String {
    [host?.relay.relayUrl ?? "", host?.relay.deviceId ?? "", host?.hostId ?? ""].map { "\($0.utf8.count):\($0)" }.joined() + "session:\(sessionId.utf8.count):\(sessionId)"
}

/// 一台已配对电脑在本机偏好里的键前缀；草稿与会话目录缓存都以它开头。
func hostKeyPrefix(_ host: HostPairing) -> String {
    [host.relay.relayUrl, host.relay.deviceId, host.hostId].map { "\($0.utf8.count):\($0)" }.joined()
}

struct SessionDirectory: Identifiable {
    let path: String
    let sessions: [SessionSummary]
    var id: String { workspaceDirectoryGroupKey(path) }
    /// 目录的「最近使用」时间 = 其中最新会话的修改时间（与 Android `CachedDirectoryGroup.modifiedAt` 一致）。
    var modifiedAt: Int64 { sessions.map(\.modifiedAt).max() ?? 0 }
}

/// 展开的目录默认只列出最近的几条会话，其余由「再显示 N 个会话」展开（与 Android 侧栏一致）。
let directorySessionPreviewLimit = 3

func isWindowsWorkspacePath(_ path: String) -> Bool {
    let utf8 = Array(path.utf8)
    if utf8.count >= 3 {
        let first = utf8[0]
        let isAsciiAlpha = (first >= 65 && first <= 90) || (first >= 97 && first <= 122)
        if isAsciiAlpha && utf8[1] == 58 && (utf8[2] == 92 || utf8[2] == 47) { return true }
    }
    if utf8.count >= 5 && utf8[0] == 92 && utf8[1] == 92 && utf8[2] != 92 && utf8[2] != 47 {
        return path.dropFirst(2).contains(where: { $0 == "\\" || $0 == "/" })
    }
    return false
}

func workspaceDirectoryGroupKey(_ path: String) -> String {
    let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    if isWindowsWorkspacePath(trimmed) {
        let unified = trimmed.replacingOccurrences(of: "/", with: "\\")
        if unified.count == 3, unified.dropFirst().hasPrefix(":\\") {
            return unified.lowercased()
        }
        var stripped = unified
        while stripped.count > 1 && stripped.hasSuffix("\\") { stripped.removeLast() }
        if stripped.count == 2 && stripped.hasSuffix(":") { stripped += "\\" }
        return stripped.lowercased()
    }
    if trimmed.count > 1 && trimmed.hasSuffix("/") {
        var stripped = trimmed
        while stripped.count > 1 && stripped.hasSuffix("/") { stripped.removeLast() }
        return stripped
    }
    return trimmed
}

func preferredWorkspaceDirectoryPath<S: Sequence>(_ paths: S) -> String where S.Element == String {
    var best: String?
    var bestScore = -1
    for candidate in paths {
        if candidate.isEmpty {
            if best == nil { best = "" }
            continue
        }
        if !isWindowsWorkspacePath(candidate) {
            return best ?? candidate
        }
        let utf8 = Array(candidate.utf8)
        var score = 0
        if utf8.count >= 3 && utf8[0] >= 65 && utf8[0] <= 90 && utf8[1] == 58 && utf8[2] == 92 { score += 8 }
        else if utf8.count >= 3 && utf8[0] >= 65 && utf8[0] <= 90 && utf8[1] == 58 && utf8[2] == 47 { score += 4 }
        else if candidate.contains("\\") { score += 2 }
        let body = candidate.dropFirst(min(3, candidate.count))
        let hasUpper = body.utf8.contains { $0 >= 65 && $0 <= 90 }
        let hasLower = body.utf8.contains { $0 >= 97 && $0 <= 122 }
        if hasUpper && hasLower { score += 2 }
        else if hasUpper { score += 1 }
        if best == nil || score > bestScore {
            best = candidate
            bestScore = score
        }
    }
    return best ?? ""
}

func directoryTotalForPath(_ directoryTotals: [String: Int]?, cwd: String) -> Int {
    guard let directoryTotals, !directoryTotals.isEmpty else { return 0 }
    let key = workspaceDirectoryGroupKey(cwd)
    var sum = 0
    for (rawPath, count) in directoryTotals where workspaceDirectoryGroupKey(rawPath) == key {
        sum += count
    }
    return sum
}

/// 目录按最近使用排序：最新会话越新越靠前，同一时间再按路径；目录内会话按修改时间倒序。
func sessionDirectories(_ sessions: [SessionSummary], query: String, kind: String?, archived: Bool,
                        title: (SessionSummary) -> String) -> [SessionDirectory] {
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let visible = sessions.filter { session in
        let effectiveKind = session.agentKind ?? inferredCatalogAgentKind(session.sessionId) ?? "pi"
        return (session.archived == true) == archived && (kind == nil || effectiveKind == kind) &&
            (term.isEmpty || session.cwd.localizedCaseInsensitiveContains(term) || title(session).localizedCaseInsensitiveContains(term))
    }
    return Dictionary(grouping: visible, by: { workspaceDirectoryGroupKey($0.cwd) }).values.map { sessions in
        let canonicalPath = preferredWorkspaceDirectoryPath(sessions.map(\.cwd))
        return SessionDirectory(path: canonicalPath, sessions: sessions.sorted { lhs, rhs in
            lhs.modifiedAt != rhs.modifiedAt ? lhs.modifiedAt > rhs.modifiedAt : lhs.sessionId < rhs.sessionId
        })
    }.sorted { lhs, rhs in
        let left = lhs.modifiedAt, right = rhs.modifiedAt
        return left != right ? left > right : lhs.path.localizedStandardCompare(rhs.path) == .orderedAscending
    }
}

/// 侧栏一次只展开一个目录：优先当前会话所在目录，否则展开最近使用的目录。
func defaultExpandedDirectory(_ directories: [SessionDirectory], preferred: String?) -> String? {
    if let preferred {
        let key = workspaceDirectoryGroupKey(preferred)
        if let matched = directories.first(where: { workspaceDirectoryGroupKey($0.path) == key }) { return matched.path }
    }
    return directories.first?.path
}

/// Host 的 runtime 元数据（`RuntimeMetadata`）不携带 agentKind，缺省会被当成 Pi。
/// 展示时先用会话目录里同一 sessionId 的 agentKind（Host 扫描出的事实），
/// 再退回 Host 的 runtimeId 约定：`codex` / `codex:<thread>`、`codex-desktop` / `codex-desktop:<thread>`、`dsh:<id>`、`dsh-desktop:<id>`、`claude:<session>`。
/// Pi 的 runtimeId 是随机 UUID，不会命中这些前缀。
/// `catalogKind` 是目录里同一 sessionId 的 agentKind，调用方用索引查好再传入。
func resolvedAgentKind(runtimeId: String, declared: String?, catalogKind: String?) -> String? {
    if let declared, !declared.isEmpty { return declared }
    if let catalogKind, !catalogKind.isEmpty { return catalogKind }
    return runtimeAgentKind(runtimeId)
}

let kimiCodeKind = "kimiCode"
let kimiCodeDesktopKind = "kimiCodeDesktop"
private let kimiCodeFeature = "agent.kimiCode"
private let kimiCodeDesktopFeature = "agent.kimiCodeDesktop"

func readyAdmitsAgentEnablement(_ ready: [String: Any]) -> Bool {
    let feature = "agent.enablement.v1"
    return (ready["hostFeatures"] as? [String] ?? []).contains(feature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(feature)
}

let agentDialReviewFeature = "agent.enablement.review.v1"
func readyAdmitsAgentDialReview(_ ready: [String: Any]) -> Bool {
    readyAdmitsAgentEnablement(ready) && (ready["hostFeatures"] as? [String] ?? []).contains(agentDialReviewFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(agentDialReviewFeature)
}

let agentExtensionsFeature = "agent.extensions.v1"
/// ADR-0101: 移动端保留扩展管理代码但不挂载生产入口，默认不参与特性协商。
var mobileAgentExtensionsEnabled: Bool {
    #if DEBUG
    ProcessInfo.processInfo.arguments.contains("--preview-agent-extensions") ||
        ProcessInfo.processInfo.arguments.contains("--preview-agent-extensions-ui")
    #else
    false
    #endif
}
func readyAdmitsAgentExtensions(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(agentExtensionsFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(agentExtensionsFeature)
}

struct AgentExtensionsSnapshotData: Equatable {
    struct TargetInfo: Equatable, Identifiable {
        let target: String
        let installed: Bool
        let remote: Bool
        let supportsMcp: Bool
        let supportsSkills: Bool
        let mcpReloadEffect: String
        let skillReloadEffect: String
        var id: String { target }
    }
    struct TargetBinding: Equatable, Identifiable {
        let target: String
        let enabled: Bool
        let state: String
        let detail: String?
        var id: String { target }
    }
    struct SkillItem: Equatable, Identifiable {
        let id: String
        let directory: String
        let name: String
        let description: String?
        let source: String
        let origin: String
        let targets: [TargetBinding]
    }
    struct McpItem: Equatable, Identifiable {
        let id: String
        let name: String
        let transport: String
        let endpointSummary: String
        let envKeys: [String]
        let headerKeys: [String]
        let description: String?
        let source: String
        let origin: String
        let targets: [TargetBinding]
    }
    struct UnmanagedItem: Equatable, Identifiable {
        let kind: String
        let target: String
        let itemId: String
        let name: String
        let origin: String
        let transport: String?
        let description: String?
        var id: String { "\(kind):\(target):\(itemId)" }
    }

    let revision: Int
    let skillDeployMode: String
    let targets: [TargetInfo]
    let skills: [SkillItem]
    let mcpServers: [McpItem]
    let unmanaged: [UnmanagedItem]

    var builtinCount: Int {
        mcpServers.filter { $0.origin == "builtin" }.count +
            skills.filter { $0.origin == "builtin" }.count +
            unmanaged.filter { $0.origin == "builtin" }.count
    }

    var driftedCount: Int {
        mcpServers.filter { $0.origin != "builtin" }.reduce(0) { $0 + $1.targets.filter { $0.state == "drifted" }.count } +
            skills.filter { $0.origin != "builtin" }.reduce(0) { $0 + $1.targets.filter { $0.state == "drifted" }.count }
    }

    private static func parseBindings(_ raw: [[String: Any]]?) -> [TargetBinding]? {
        guard let raw else { return [] }
        var out: [TargetBinding] = []
        for item in raw {
            guard let target = item["target"] as? String, !target.isEmpty,
                  let enabled = item["enabled"] as? Bool,
                  let state = item["state"] as? String, !state.isEmpty else { return nil }
            out.append(TargetBinding(target: target, enabled: enabled, state: state, detail: item["detail"] as? String))
        }
        return out
    }

    static func parse(_ raw: [String: Any]?) -> AgentExtensionsSnapshotData? {
        guard let raw,
              let revision = (raw["revision"] as? Int) ?? (raw["revision"] as? NSNumber)?.intValue,
              revision >= 0 else { return nil }
        let deployMode = raw["skillDeployMode"] as? String ?? "auto"
        let targets = (raw["targets"] as? [[String: Any]] ?? []).compactMap { obj -> TargetInfo? in
            guard let target = obj["target"] as? String, !target.isEmpty else { return nil }
            return TargetInfo(
                target: target,
                installed: obj["installed"] as? Bool == true,
                remote: obj["remote"] as? Bool == true,
                supportsMcp: obj["supportsMcp"] as? Bool == true,
                supportsSkills: obj["supportsSkills"] as? Bool == true,
                mcpReloadEffect: obj["mcpReloadEffect"] as? String ?? "next_session",
                skillReloadEffect: obj["skillReloadEffect"] as? String ?? "next_session"
            )
        }
        var skills: [SkillItem] = []
        for obj in (raw["skills"] as? [[String: Any]] ?? []) {
            guard let id = obj["id"] as? String, !id.isEmpty,
                  let bindings = parseBindings(obj["targets"] as? [[String: Any]]) else { return nil }
            let dir = (obj["directory"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
            let name = (obj["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
            skills.append(SkillItem(
                id: id,
                directory: dir,
                name: name,
                description: obj["description"] as? String,
                source: obj["source"] as? String ?? "manual",
                origin: (obj["origin"] as? String) == "builtin" ? "builtin" : "user",
                targets: bindings
            ))
        }
        var mcpServers: [McpItem] = []
        for obj in (raw["mcpServers"] as? [[String: Any]] ?? []) {
            guard let id = obj["id"] as? String, !id.isEmpty,
                  let bindings = parseBindings(obj["targets"] as? [[String: Any]]) else { return nil }
            let name = (obj["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
            let transport = obj["transport"] as? String ?? "stdio"
            let endpoint = obj["endpointSummary"] as? String ?? transport
            mcpServers.append(McpItem(
                id: id,
                name: name,
                transport: transport,
                endpointSummary: endpoint,
                envKeys: obj["envKeys"] as? [String] ?? [],
                headerKeys: obj["headerKeys"] as? [String] ?? [],
                description: obj["description"] as? String,
                source: obj["source"] as? String ?? "manual",
                origin: (obj["origin"] as? String) == "builtin" ? "builtin" : "user",
                targets: bindings
            ))
        }
        let unmanaged = (raw["unmanaged"] as? [[String: Any]] ?? []).compactMap { obj -> UnmanagedItem? in
            guard let kind = obj["kind"] as? String, !kind.isEmpty,
                  let target = obj["target"] as? String, !target.isEmpty,
                  let id = obj["id"] as? String, !id.isEmpty else { return nil }
            return UnmanagedItem(
                kind: kind,
                target: target,
                itemId: id,
                name: (obj["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id,
                origin: (obj["origin"] as? String) == "builtin" ? "builtin" : "user",
                transport: obj["transport"] as? String,
                description: obj["description"] as? String
            )
        }
        return AgentExtensionsSnapshotData(
            revision: revision,
            skillDeployMode: deployMode,
            targets: targets,
            skills: skills,
            mcpServers: mcpServers,
            unmanaged: unmanaged
        )
    }
}

struct ManagedExtensionTarget: Identifiable, Equatable {
    let id: String
    let label: String
}

let managedExtensionTargets: [ManagedExtensionTarget] = AgentCatalog.managedExtensionTargets.map {
    .init(id: $0.id, label: $0.label)
}

struct ExtensionTargetsSummary: Equatable {
    let enabledTargets: [String]
    let hasAttention: Bool
}

func summarizeExtensionTargets(_ bindings: [AgentExtensionsSnapshotData.TargetBinding]) -> ExtensionTargetsSummary {
    let byTarget = Dictionary(uniqueKeysWithValues: bindings.map { ($0.target, $0) })
    let enabled = managedExtensionTargets.compactMap { meta -> String? in
        byTarget[meta.id]?.enabled == true ? meta.id : nil
    }
    let attentionStates: Set<String> = ["drifted", "conflict", "unsupported"]
    let hasAttention = bindings.contains { $0.enabled && attentionStates.contains($0.state) }
    return ExtensionTargetsSummary(enabledTargets: enabled, hasAttention: hasAttention)
}

func filterAndOrderMcpItems(
    _ items: [AgentExtensionsSnapshotData.McpItem],
    showBuiltin: Bool,
    query: String,
    targetFilter: String
) -> [AgentExtensionsSnapshotData.McpItem] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let filtered = items.filter { item in
        (showBuiltin || item.origin != "builtin") &&
        (q.isEmpty ||
            item.name.lowercased().contains(q) ||
            item.endpointSummary.lowercased().contains(q) ||
            item.transport.lowercased().contains(q) ||
            (item.description?.lowercased().contains(q) == true) ||
            item.envKeys.contains { $0.lowercased().contains(q) } ||
            item.headerKeys.contains { $0.lowercased().contains(q) })
    }
    if targetFilter.isEmpty { return filtered }
    let enabled = filtered.filter { item in item.targets.contains { $0.target == targetFilter && $0.enabled } }
    let disabled = filtered.filter { item in !item.targets.contains { $0.target == targetFilter && $0.enabled } }
    return enabled + disabled
}

func filterAndOrderSkillItems(
    _ items: [AgentExtensionsSnapshotData.SkillItem],
    showBuiltin: Bool,
    query: String,
    targetFilter: String
) -> [AgentExtensionsSnapshotData.SkillItem] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let filtered = items.filter { item in
        (showBuiltin || item.origin != "builtin") &&
        (q.isEmpty ||
            item.name.lowercased().contains(q) ||
            item.directory.lowercased().contains(q) ||
            (item.description?.lowercased().contains(q) == true))
    }
    if targetFilter.isEmpty { return filtered }
    let enabled = filtered.filter { item in item.targets.contains { $0.target == targetFilter && $0.enabled } }
    let disabled = filtered.filter { item in !item.targets.contains { $0.target == targetFilter && $0.enabled } }
    return enabled + disabled
}

func filterAndGroupUnmanagedItems(
    _ items: [AgentExtensionsSnapshotData.UnmanagedItem],
    showBuiltin: Bool,
    query: String,
    targetFilter: String
) -> (thirdParty: [AgentExtensionsSnapshotData.UnmanagedItem], builtin: [AgentExtensionsSnapshotData.UnmanagedItem]) {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let filtered = items.filter { item in
        (showBuiltin || item.origin != "builtin") &&
        (targetFilter.isEmpty || item.target == targetFilter) &&
        (q.isEmpty ||
            item.name.lowercased().contains(q) ||
            item.itemId.lowercased().contains(q) ||
            item.target.lowercased().contains(q) ||
            item.kind.lowercased().contains(q) ||
            (item.description?.lowercased().contains(q) == true))
    }
    return (
        thirdParty: filtered.filter { $0.origin != "builtin" },
        builtin: filtered.filter { $0.origin == "builtin" }
    )
}

let promptSuggestionsFeature = "composer.predictions.v1"
func readyAdmitsPromptSuggestions(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(promptSuggestionsFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(promptSuggestionsFeature)
}

func visiblePromptSuggestion(
    runtimeStatus: String,
    suggestion: PromptSuggestion?,
    showPromptSuggestions: Bool,
    currentDraft: String,
    hasAttachments: Bool,
    hasPendingActions: Bool,
    hasQueuedMessages: Bool,
    isVoiceActive: Bool,
    dismissedTurnId: String?
) -> PromptSuggestion? {
    guard showPromptSuggestions,
          runtimeStatus == "idle",
          let suggestion,
          !suggestion.text.isEmpty,
          dismissedTurnId != suggestion.turnId,
          currentDraft.isEmpty,
          !hasAttachments,
          !hasPendingActions,
          !hasQueuedMessages,
          !isVoiceActive else {
        return nil
    }
    return suggestion
}

func deviceAgentFeatures(
    _ ready: [String: Any],
    includeExtensions: Bool = mobileAgentExtensionsEnabled,
    includePromptSuggestions: Bool = OrbisChatPreferences.showPromptSuggestions()
) -> [String] {
    let advertised = ready["hostFeatures"] as? [String] ?? []
    guard advertised.contains("device.features") else { return [] }
    var supported = [
        kimiCodeFeature,
        kimiCodeDesktopFeature,
        messageRenderFeature,
        "agent.openclaw",
        "agent.hermes",
        "agent.opencode",
        agyFeature,
        agyDesktopFeature,
        agyDesktopArchiveFeature,
        geminiWebFeature,
        extAgentsFeature,
        "agent.enablement.v1",
        agentDialReviewFeature,
        "state.compact-bootstrap.v1",
        "session.history.interest.v1",
        "claude.send-now.v1",
        runtimeCloseFeature,
        runtimeViewCloseFeature,
        codexUnifiedHistoryFeature,
        hostResourcesFeature,
        hostRemoteDesktopFeature,
        hostDesktopStageFeature,
        hostDesktopStagePluginsFeature,
        hostDesktopNotificationsFeature,
        hostDesktopHevcFeature,
        hostDesktopMomentumFeature,
        hostSessionP2PFeature,
        hostP2PV2Feature,
        hostSharedWorkspaceFeature,
        hostBotFeature,
        hostBotDispatchPoolFeature,
        hostBotConnectorsFeature,
        hostBotSchedulesFeature,
    ]
    if includeExtensions { supported.append(agentExtensionsFeature) }
    if includePromptSuggestions { supported.append(promptSuggestionsFeature) }
    return ["agent.dshDesktop"] + supported.filter { advertised.contains($0) }
}

func pathTitle(_ path: String?) -> String {
    switch path {
    case "lan": return L10n.tr("局域网")
    case "p2p": return "P2P"
    case "relay": return L10n.tr("中继")
    default: return L10n.tr("尚未确认")
    }
}

let agyFeature = "agent.agy"
func readyAdmitsAgy(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(agyFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(agyFeature)
}

let agyDesktopFeature = "agent.agyDesktop"
func readyAdmitsAgyDesktop(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(agyDesktopFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(agyDesktopFeature)
}

let agyDesktopArchiveFeature = "agent.agyDesktop.archive"
func readyAdmitsAgyDesktopArchive(_ ready: [String: Any]) -> Bool {
    readyAdmitsAgyDesktop(ready) &&
        (ready["hostFeatures"] as? [String] ?? []).contains(agyDesktopArchiveFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(agyDesktopArchiveFeature)
}

let geminiWebFeature = "agent.geminiWeb"
func readyAdmitsGeminiWeb(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(geminiWebFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(geminiWebFeature)
}

let extAgentsFeature = "agent.ext.v1"
func readyAdmitsExtAgents(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(extAgentsFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(extAgentsFeature)
}

func parseCustomAgentSpecs(_ raw: Any?) -> [AgentCatalog.CustomAgentSpec] {
    guard let list = raw as? [[String: Any]] else { return [] }
    return list.compactMap { item in
        guard let kind = item["kind"] as? String, AgentCatalog.isExtKind(kind),
              let slug = item["slug"] as? String,
              let title = item["title"] as? String, !title.isEmpty else { return nil }
        let shortTitle = (item["shortTitle"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? String(title.prefix(32))
        let lightHex = AgentCatalog.parseHexUInt24(item["lightHex"] as? String, fallback: 0x2B5B84)
        let darkHex = AgentCatalog.parseHexUInt24(item["darkHex"] as? String, fallback: 0x8CC4F7)
        let monogram = (item["monogram"] as? String).flatMap { $0.isEmpty ? nil : String($0.uppercased().prefix(3)) } ?? (AgentCatalog.monogram(for: kind) ?? "EX")
        return AgentCatalog.CustomAgentSpec(
            kind: kind,
            slug: slug,
            title: title,
            shortTitle: shortTitle,
            lightHex: lightHex,
            darkHex: darkHex,
            monogram: monogram,
            variantBadge: item["variantBadge"] as? String,
            transport: (item["transport"] as? String) ?? "acp-ws",
            viewOnlyClose: (item["viewOnlyClose"] as? Bool) ?? false
        )
    }
}

func isGeminiWebAgent(kind: String?, runtimeId: String?) -> Bool {
    kind == "geminiWeb" || runtimeId?.hasPrefix("gemini-web:") == true
}

func supportsGeminiWeb(kind: String?, runtimeId: String? = nil, negotiated: Bool) -> Bool {
    !isGeminiWebAgent(kind: kind, runtimeId: runtimeId) || negotiated
}

func geminiWebDialStatus(_ state: String?, reason: String? = nil) -> (label: String, tone: String)? {
    if reason?.contains("可更新") == true, ["attached", "noGeminiTab", "waitingExtension"].contains(state) {
        return ("扩展可更新", "warning")
    }
    switch state {
    case "attached": return ("已连接", "success")
    case "noGeminiTab": return ("桥已就绪", "success")
    case "waitingExtension": return ("待加载 Chrome 扩展", "warning")
    case "blocked": return ("需网页登录/验证", "warning")
    case "error": return ("接入失败", "error")
    default: return nil
    }
}

let runtimeCloseFeature = "runtime.close.v1"
let runtimeViewCloseFeature = "runtime.view-close.v1"
func readyAdmitsRuntimeClose(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(runtimeCloseFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(runtimeCloseFeature)
}
func readyAdmitsRuntimeViewClose(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(runtimeViewCloseFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(runtimeViewCloseFeature)
}

let codexUnifiedHistoryFeature = "codex.history-unified.v1"

func readyAdmitsCodexHistory(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(codexUnifiedHistoryFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(codexUnifiedHistoryFeature)
}

/// A full authenticated ready follows the declaration; a filtered fallback is not an acknowledgment.
func hasNegotiatedKimiCode(_ ready: [String: Any]) -> Bool {
    ready["dshDesktop"] != nil && deviceAgentFeatures(ready).contains(kimiCodeFeature) && (ready["deviceFeatures"] as? [String] ?? []).contains(kimiCodeFeature)
}
func hasNegotiatedKimiCodeDesktop(_ ready: [String: Any]) -> Bool {
    ready["dshDesktop"] != nil && deviceAgentFeatures(ready).contains(kimiCodeDesktopFeature) && (ready["deviceFeatures"] as? [String] ?? []).contains(kimiCodeDesktopFeature)
}

func resolvedKimiCodeKind(kind: String?, id: String?) -> String? {
    if kind == kimiCodeDesktopKind { return kimiCodeDesktopKind }
    if kind == kimiCodeKind { return kimiCodeKind }
    guard let id, let resolved = AgentCatalog.runtimeAgentKind(id),
          resolved == kimiCodeKind || resolved == kimiCodeDesktopKind else { return nil }
    return resolved
}

func supportsKimiCode(kind: String?, id: String? = nil, web: Bool, desktop: Bool) -> Bool {
    switch resolvedKimiCodeKind(kind: kind, id: id) {
    case kimiCodeKind: return web
    case kimiCodeDesktopKind: return desktop
    default: return true
    }
}

func isKimiCode(kind: String?, id: String?) -> Bool {
    resolvedKimiCodeKind(kind: kind, id: id) != nil
}

func kimiSpawnMode(_ kind: String?, otherwise mode: String = "tui") -> String {
    kind == kimiCodeKind || kind == kimiCodeDesktopKind ? "headless" : mode
}

func runtimeAgentKind(_ runtimeId: String) -> String? {
    AgentCatalog.runtimeAgentKind(runtimeId)
}

struct MarkdownBlock: Identifiable, Equatable {
    enum Kind: Equatable { case text, code(String) }
    let id: Int
    let kind: Kind
    let text: String
}

extension ChatContent {
    var replyCopyText: String? {
        switch type {
        case "text":
            guard let value = text.map(copyableMessageText),
                  !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return value
        case "render":
            return renderLabel
        default:
            return nil
        }
    }
}

struct ChatRow: Identifiable {
    var messages: [ChatMessage]
    /// Optional explicit copy scope; ordinary visual cards copy their own content.
    var copyMessages: [ChatMessage]? = nil
    var copyText: String? = nil
    /// Compared by the UI without walking a whole long turn. Reused by the transcript worker.
    var contentRevision = UUID()
    var cardId: String? = nil
    var completedMessageIds: Set<String>? = nil
    var id: String { cardId ?? messages[0].messageId }
    var plainText: String {
        if let copyText { return copyText }
        let source = copyMessages ?? messages
        if isUser { return source.map(\.text).joined(separator: "\n\n") }
        return source.flatMap { $0.content.compactMap(\.replyCopyText) }.joined(separator: "\n\n")
    }
    var isUser: Bool { messages[0].role == "user" }
    var completedIds: Set<String> { completedMessageIds ?? Set(messages.map(\.messageId)) }
}

/// A pointer into the existing transcript, never a new message or an inferred turn identity.
struct ChatQuestion: Equatable {
    let messageId: String
    let text: String
    let accessibilityLabel: String

    init?(_ message: ChatMessage) {
        guard message.role == "user", message.isError != true else { return nil }
        let text = message.content.compactMap { block -> String? in
            if block.type == "text", let text = block.text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return text }
            if block.type == "artifact", let file = block.artifact { return L10n.tr("附件：{0}", file.fileName) }
            return nil
        }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        self.messageId = message.messageId
        self.text = text
        accessibilityLabel = L10n.tr("最近提问，{0}", text)
    }
}

// Message packing is a transport detail. Prose has a shared block budget; tools page locally.
let chatCardProseLimit = 4
let chatToolPageSize = 8
let chatCommentaryMaxCodePoints = 200
let chatCommentaryMaxLines = 4
func chatViewportRows(_ rows: [ChatRow], previous: [ChatRow] = []) -> [ChatRow] { rows }

private func parseSplitAssistantSegmentId(_ messageId: String) -> (prefix: String, index: Int)? {
    let prefixes = ["agy-desktop-msg:s", "agy-hub-msg:s"]
    guard let matchedPrefix = prefixes.first(where: { messageId.hasPrefix($0) }) else { return nil }
    let rest = messageId.dropFirst(matchedPrefix.count)
    guard let markerRange = rest.range(of: ":a:") else { return nil }
    let stepDigits = rest[..<markerRange.lowerBound]
    let segDigits = rest[markerRange.upperBound...]
    guard !stepDigits.isEmpty, stepDigits.allSatisfy(\.isNumber),
          !segDigits.isEmpty, segDigits.allSatisfy(\.isNumber),
          let segIndex = Int(segDigits) else { return nil }
    return ("\(matchedPrefix)\(stepDigits):a:", segIndex)
}

func isSplitAssistantContinuation(previous: ChatMessage?, current: ChatMessage) -> Bool {
    guard let previous, previous.role == "assistant", current.role == "assistant",
          let prev = parseSplitAssistantSegmentId(previous.messageId),
          let curr = parseSplitAssistantSegmentId(current.messageId) else { return false }
    return prev.prefix == curr.prefix && curr.index == prev.index + 1
}

private func isContinuationTailMessageId(_ messageId: String) -> Bool {
    guard let parsed = parseSplitAssistantSegmentId(messageId) else { return false }
    return parsed.index > 0
}

private func isMarkdownHeadingLine(_ line: String) -> Bool {
    var hashes = 0
    var idx = line.startIndex
    while idx < line.endIndex && hashes <= 6 && line[idx] == "#" {
        hashes += 1
        idx = line.index(after: idx)
    }
    return (1...6).contains(hashes) && idx < line.endIndex && line[idx].isWhitespace
}

private func isMarkdownTableDelimiterLine(_ line: String) -> Bool {
    guard line.contains("|"), line.contains("-") else { return false }
    return line.allSatisfy { $0 == "|" || $0 == "-" || $0 == ":" || $0 == " " || $0 == "\t" }
}

func isLightweightCommentaryText(_ rawText: String?) -> Bool {
    let trimmed = rawText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !trimmed.isEmpty else { return false }
    if trimmed.unicodeScalars.count > chatCommentaryMaxCodePoints { return false }
    if trimmed.contains("```") || trimmed.contains("~~~") { return false }
    let nonEmptyLines = trimmed.split(whereSeparator: { $0 == "\n" || $0 == "\r" })
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
    if nonEmptyLines.isEmpty || nonEmptyLines.count > chatCommentaryMaxLines { return false }
    if nonEmptyLines.contains(where: isMarkdownHeadingLine) { return false }
    if nonEmptyLines.contains(where: isMarkdownTableDelimiterLine) { return false }
    return true
}

func isLightweightCommentaryCandidate(_ message: ChatMessage, _ block: ChatContent) -> Bool {
    message.role == "assistant" &&
        message.isError != true &&
        !isContinuationTailMessageId(message.messageId) &&
        block.type == "text" &&
        block.truncated != true &&
        block.artifact == nil &&
        isLightweightCommentaryText(block.text)
}

private func packBlockCoord(_ messageIndex: Int, _ blockIndex: Int) -> Int64 {
    (Int64(messageIndex) << 32) | (Int64(blockIndex) & 0xffffffff)
}

private func precomputeCommentaryCoords(
    _ messages: [ChatMessage],
    startIndex: Int,
    endIndex: Int,
    showToolOutput: Bool
) -> Set<Int64> {
    guard showToolOutput, startIndex < endIndex else { return [] }
    func isTool(_ message: ChatMessage, _ block: ChatContent) -> Bool {
        message.role == "tool" || ["tool_call", "toolCall"].contains(block.type)
    }
    func isFolded(_ block: ChatContent) -> Bool {
        block.type == "process_summary" && block.foldedProcess != nil
    }
    func isThinking(_ message: ChatMessage, _ block: ChatContent) -> Bool {
        !isTool(message, block) && !isFolded(block) && block.type == "thinking" &&
            block.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }
    func isProse(_ message: ChatMessage, _ block: ChatContent) -> Bool {
        !isTool(message, block) && !isFolded(block) && block.type != "thinking" &&
            (block.artifact != nil || block.type == "render" ||
             block.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
    }
    func isVisible(_ message: ChatMessage, _ block: ChatContent) -> Bool {
        isTool(message, block) || isFolded(block) || isThinking(message, block) || isProse(message, block)
    }

    var coords = Set<Int64>()
    var nextNonCandidateIsProcess = false
    for msgIndex in stride(from: endIndex - 1, through: startIndex, by: -1) {
        let msg = messages[msgIndex]
        let hasSyntheticTool = msg.toolSummary != nil && !msg.content.contains { isTool(msg, $0) }
        for blockIndex in msg.content.indices.reversed() {
            let block = msg.content[blockIndex]
            guard isVisible(msg, block) else { continue }
            let isProcess = isTool(msg, block) || isFolded(block) || isThinking(msg, block)
            if isProcess {
                nextNonCandidateIsProcess = true
            } else if isLightweightCommentaryCandidate(msg, block) {
                if nextNonCandidateIsProcess {
                    coords.insert(packBlockCoord(msgIndex, blockIndex))
                }
            } else {
                nextNonCandidateIsProcess = false
            }
        }
        if hasSyntheticTool {
            nextNonCandidateIsProcess = true
        }
    }
    return coords
}

/// Timings describe the native work ending in this card, independently of visual boundaries.
/// If several native turns end here (e.g. Pi / Claude / DSH multi-step tool loops), the interval
/// spans all of them and remains live until all finish.
func groupTurnTiming(_ timings: [SessionTurnTiming]) -> SessionTurnTiming? {
    guard let first = timings.min(by: { ($0.startedAt, $0.turnId) < ($1.startedAt, $1.turnId) }) else { return nil }
    if timings.contains(where: { $0.durationMs == nil }) {
        return SessionTurnTiming(turnId: first.turnId, startedAt: first.startedAt, durationMs: nil, turnIndex: first.turnIndex, messageId: first.messageId)
    }
    let lastEnd = timings.map { $0.startedAt + ($0.durationMs ?? 0) }.max() ?? first.startedAt
    return SessionTurnTiming(turnId: first.turnId, startedAt: first.startedAt, durationMs: max(0, lastEnd - first.startedAt), turnIndex: first.turnIndex, messageId: first.messageId)
}

func isAutonomousTurnStartMessage(_ messageId: String) -> Bool {
    messageId.hasPrefix("bot-notice:") ||
        messageId.hasPrefix("bot-entry:bot-notice:") ||
        messageId.hasPrefix("bot-turn:") ||
        messageId.contains(":bot-turn")
}

extension ChatMessage {
    var hasAnyToolActivity: Bool {
        role == "tool" || toolSummary != nil || content.contains { ["tool_call", "toolCall", "process_summary"].contains($0.type) }
    }
}

/// Identifies non-user-separated assistant messages that start a brand-new independent turn
/// (e.g. silent scheduled/connector Bot wakeups after an earlier tool-free turn already finished),
/// while preserving multi-sub-turn tool continuations (Pi / Claude / DSH) and 4 KiB segments.
func detectIndependentTurnStartIds(
    _ messages: [ChatMessage],
    timings: [SessionTurnTiming],
    aliases: [String: String] = [:],
    displayIds: [String: String] = [:]
) -> Set<String> {
    guard !messages.isEmpty, !timings.isEmpty else { return [] }
    var timingsByMessage: [String: [SessionTurnTiming]] = [:]
    func appendUnique(_ timing: SessionTurnTiming, for id: String) {
        if timingsByMessage[id]?.contains(where: { $0.turnId == timing.turnId }) != true {
            timingsByMessage[id, default: []].append(timing)
        }
    }
    for timing in timings {
        guard let mid = timing.messageId else { continue }
        appendUnique(timing, for: mid)
        if let display = displayIds[mid] {
            appendUnique(timing, for: display)
        }
        if let canonical = aliases[mid] {
            appendUnique(timing, for: canonical)
            if let display = displayIds[canonical] {
                appendUnique(timing, for: display)
            }
        }
    }
    for (live, canonical) in aliases {
        if let items = timingsByMessage[canonical] {
            for item in items { appendUnique(item, for: live) }
        }
    }
    guard !timingsByMessage.isEmpty else { return [] }
    var starts: Set<String> = []
    var lastToolFreeFinished: SessionTurnTiming?
    var firstCandidateAfterFinished: String?
    for message in messages {
        if message.role == "user" || message.hasAnyToolActivity || message.role != "assistant" {
            lastToolFreeFinished = nil
            firstCandidateAfterFinished = nil
            continue
        }
        if lastToolFreeFinished != nil && firstCandidateAfterFinished == nil {
            firstCandidateAfterFinished = message.messageId
        }
        let msgTimings = timingsByMessage[message.messageId] ?? []
        if let prev = lastToolFreeFinished,
           msgTimings.contains(where: { next in next.turnId != prev.turnId && next.startedAt >= prev.startedAt + (prev.durationMs ?? 0) }) {
            starts.insert(firstCandidateAfterFinished ?? message.messageId)
            firstCandidateAfterFinished = nil
        }
        if let latestFinished = msgTimings.filter({ $0.durationMs != nil }).max(by: { ($0.startedAt + ($0.durationMs ?? 0)) < ($1.startedAt + ($1.durationMs ?? 0)) }) {
            lastToolFreeFinished = latestFinished
            firstCandidateAfterFinished = nil
        }
    }
    return starts
}

/// Returns unique source messages whose truncation flag lived on a non-prose block (e.g. `thinking`)
/// so the card still renders `TruncatedMessageContent` ("查看完整内容") after extracting process items.
func truncatedNonProseMessages(in messages: [ChatMessage], excluding alreadyRenderedIds: Set<String>) -> [ChatMessage] {
    var seen = alreadyRenderedIds
    var result: [ChatMessage] = []
    for message in messages where message.content.contains(where: { $0.truncated == true }) {
        if seen.insert(message.messageId).inserted {
            result.append(message)
        }
    }
    return result
}

struct ChatPresentation {
    let messages: [ChatMessage]
    let toolResults: [String: ChatMessage]
}

enum OrbisAppearance: String, CaseIterable {
    case mist, sage
    static func migrate(_ defaults: UserDefaults = .standard) {
        guard defaults.string(forKey: "orbis.appearance") == nil else { return }
        defaults.set("mist", forKey: "orbis.appearance")
        defaults.removeObject(forKey: "orbis.visualStyle")
    }
}

enum OrbisChatPreferences {
    static let showToolOutputKey = "orbis.showProcessTrace"
    static let legacyShowToolOutputKey = "orbis.showToolOutput"
    static let showPromptSuggestionsKey = "orbis.showPromptSuggestions"
    static func migrate(_ defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: legacyShowToolOutputKey)
    }
    static func showToolOutput(in defaults: UserDefaults? = .standard) -> Bool {
        guard let defaults else { return true }
        return defaults.object(forKey: showToolOutputKey) as? Bool ?? true
    }
    static func setShowToolOutput(_ enabled: Bool, in defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: showToolOutputKey)
        defaults.removeObject(forKey: legacyShowToolOutputKey)
    }
    static func showPromptSuggestions(in defaults: UserDefaults? = .standard) -> Bool {
        guard let defaults else { return true }
        return defaults.object(forKey: showPromptSuggestionsKey) as? Bool ?? true
    }
    static func setShowPromptSuggestions(_ enabled: Bool, in defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: showPromptSuggestionsKey)
    }
}

/// Display preferences, read from defaults in one place (PERF-12). SwiftUI re-evaluates every
/// `@AppStorage` property on any `UserDefaults.standard` write, whatever its key — a draft keystroke,
/// a catalog cache — and re-renders the window from there. This publishes only when the appearance
/// or color mode actually changes. Writers store to `UserDefaults.standard` directly.
@MainActor final class OrbisDisplaySettings: ObservableObject {
    static let shared = OrbisDisplaySettings()
    @Published private(set) var appearance = ""
    @Published private(set) var colorMode = ""
    @Published private(set) var showToolOutput = OrbisChatPreferences.showToolOutput()
    @Published private(set) var showPromptSuggestions = OrbisChatPreferences.showPromptSuggestions()
    @Published var stageForegroundVisible = false
    @Published private(set) var cloudStyle = CloudStyleSettings.load()
    private var observer: NSObjectProtocol?
    private init() {
        reload()
        observer = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: nil) { [weak self] _ in
            // Defaults can change on any thread; the comparison and publication happen on main.
            if Thread.isMainThread { MainActor.assumeIsolated { self?.reload() } }
            else { DispatchQueue.main.async { self?.reload() } }
        }
    }
    func setShowToolOutput(_ enabled: Bool) {
        OrbisChatPreferences.setShowToolOutput(enabled)
        if showToolOutput != enabled { showToolOutput = enabled }
    }
    func setShowPromptSuggestions(_ enabled: Bool) {
        OrbisChatPreferences.setShowPromptSuggestions(enabled)
        if showPromptSuggestions != enabled { showPromptSuggestions = enabled }
    }
    func updateCloudStyle(_ transform: (CloudStyleSettings) -> CloudStyleSettings) {
        let next = transform(cloudStyle).normalized()
        next.save()
        if cloudStyle != next { cloudStyle = next }
    }
    func resetCloudStyle() {
        CloudStyleSettings.defaults.save()
        if cloudStyle != CloudStyleSettings.defaults { cloudStyle = CloudStyleSettings.defaults }
    }
    private func reload() {
        let appearance = UserDefaults.standard.string(forKey: "orbis.appearance") ?? OrbisAppearance.mist.rawValue
        let colorMode = UserDefaults.standard.string(forKey: "orbis.colorMode") ?? "system"
        let showToolOutput = OrbisChatPreferences.showToolOutput()
        let showPromptSuggestions = OrbisChatPreferences.showPromptSuggestions()
        let cloudStyle = CloudStyleSettings.load()
        if appearance != self.appearance { self.appearance = appearance }
        if colorMode != self.colorMode { self.colorMode = colorMode }
        if showToolOutput != self.showToolOutput { self.showToolOutput = showToolOutput }
        if showPromptSuggestions != self.showPromptSuggestions { self.showPromptSuggestions = showPromptSuggestions }
        if cloudStyle != self.cloudStyle { self.cloudStyle = cloudStyle }
    }
}

/// A projection applies many replacements as one batch. Tombstones preserve the original
/// remove-then-append ordering without copying/scanning the complete transcript per row.
struct ChatMessageBatch {
    private var slots: [ChatMessage?]
    private var positions: [String: [Int]]
    init(_ messages: [ChatMessage]) {
        slots = messages.map(Optional.some)
        positions = [:]
        for (index, message) in messages.enumerated() { positions[message.messageId, default: []].append(index) }
    }
    mutating func upsert(_ message: ChatMessage) {
        if let index = positions[message.messageId]?.first {
            if slots[index] != message { slots[index] = message }
        } else {
            positions[message.messageId] = [slots.count]
            slots.append(message)
        }
    }
    mutating func remove(_ id: String) {
        for index in positions.removeValue(forKey: id) ?? [] { slots[index] = nil }
    }
    var messages: [ChatMessage] { slots.compactMap { $0 } }
}

/// Tool results belong to their call, and a persisted replacement keeps the
/// first message's position while replacing its content.
func chatPresentation(_ messages: [ChatMessage], showToolOutput: Bool = true) -> ChatPresentation {
    var order: [String] = [], byId: [String: ChatMessage] = [:]
    for message in messages {
        if byId[message.messageId] == nil { order.append(message.messageId) }
        byId[message.messageId] = message
    }
    let normalized = order.compactMap { byId[$0] }.filter { message in
        message.toolSummary != nil || message.content.contains { block in
            if block.type == "artifact" { return block.artifact != nil }
            if block.type == "process_summary" { return block.foldedProcess != nil }
            if ["tool_call", "toolCall"].contains(block.type) { return block.toolCallId?.isEmpty == false || block.toolName?.isEmpty == false || block.arguments != nil || block.text?.isEmpty == false }
            return block.text?.isEmpty == false
        }
    }
    if !showToolOutput {
        return ChatPresentation(messages: normalized.filter { $0.role != "tool" }, toolResults: [:])
    }
    let results = Dictionary(normalized.compactMap { message -> (String, ChatMessage)? in
        guard message.role == "tool", let id = message.toolCallId else { return nil }
        return (id, message)
    }, uniquingKeysWith: { _, last in last })
    let represented = Set(normalized.flatMap(\.content).compactMap(\.toolCallId))
    let visible = normalized.compactMap { message -> ChatMessage? in
        guard message.role == "tool" else { return message }
        guard let summary = message.toolSummary, !represented.contains(message.toolCallId ?? "") else { return nil }
        return ChatMessage(messageId: message.messageId, role: "assistant", content: [
            ChatContent(type: "tool_call", text: nil, toolName: message.toolName ?? summary.toolName, artifact: nil,
                summary: summary, toolCallId: message.toolCallId ?? summary.tool?.toolCallId)
        ], timestamp: message.timestamp, isError: nil)
    }
    return ChatPresentation(messages: visible, toolResults: results)
}

func toolArgumentsText(_ content: ChatContent) -> String? {
    guard let arguments = content.arguments else { return content.text }
    let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    return (try? encoder.encode(arguments)).map { String(decoding: $0, as: UTF8.self) }
}

func fullMessageText(_ message: ChatMessage) -> String {
    message.content.compactMap { content in
        if ["tool_call", "toolCall"].contains(content.type) {
            return "[工具] " + (content.toolName ?? message.toolName ?? L10n.tr("工具")) + "\n" + (toolArgumentsText(content) ?? "")
        }
        return content.visibleText
    }.joined(separator: "\n\n")
}

/// The transcript worker formats legacy tool payloads before a lazy row mounts.
/// Expanding or scrolling a retained disclosure only reads the prepared strings.
struct PreparedChatToolText {
    let arguments: String?
    let result: String?
    init(content: ChatContent, result: ChatMessage?) {
        arguments = toolArgumentsText(content)
        self.result = result.map(fullMessageText)
    }
}

func desktopAttachTitle(_ state: String?) -> String {
    ["attached": L10n.tr("已接入"), "closed": L10n.tr("未接入"), "notInstalled": L10n.tr("未安装"), "unsupported": L10n.tr("不可用"), "error": L10n.tr("接入失败")][state ?? ""] ?? L10n.tr("未知")
}

/// Everything the chat list derives from messages and turn timings. It is built once per change
/// of those inputs, never per view update (Android remembers the same projection by its inputs);
/// rebuilding it on every scroll frame kept the main thread busy on long sessions.
struct ChatTranscript {
    let hasVisibleToolWork: Bool
    let rows: [ChatRow]
    let firstMessageId: String?
    let rowIndex: [String: Int]
    private let readingQuestions: [String: ChatQuestion]
    private let sourceQuestions: [String: ChatQuestion]
    /// Only the tool results and timings that belong to each row, so an unchanged row compares equal.
    let toolResultsByRow: [String: [String: ChatMessage]]
    let toolTextByRow: [String: [String: PreparedChatToolText]]
    let timingsByRow: [String: [SessionTurnTiming]]
    let changeAnchorsByRow: [String: Set<String>]
    let contentRevision: UUID

    static let empty = ChatTranscript(messages: [], turnTimings: [:])

    /// Inclusive predecessor; the caller hides it when the top row is the question itself.
    func question(at rowID: String) -> ChatQuestion? { readingQuestions[rowID] }

    init(messages: [ChatMessage], turnTimings: [String: SessionTurnTiming], previousRows: [ChatRow] = [],
         displayIds: [String: String] = [:], aliases: [String: String] = [:], contentRevision: UUID = UUID(),
         previous: ChatTranscript? = nil, excludedQuestions: Set<String> = [],
         showToolOutput: Bool = true, hasRunningTool: Bool = false,
         prepareToolText: (ChatContent, ChatMessage?) -> PreparedChatToolText = { PreparedChatToolText(content: $0, result: $1) }) {
        hasVisibleToolWork = showToolOutput && hasRunningTool
        let presentation = chatPresentation(messages, showToolOutput: showToolOutput)
        let timings = turnTimings.values.sorted { ($0.startedAt, $0.turnId) < ($1.startedAt, $1.turnId) }
        let turnIds = Dictionary(timings.compactMap { timing in timing.messageId.map { ($0, timing.turnId) } }, uniquingKeysWith: { _, last in last })
        let independentStarts = detectIndependentTurnStartIds(messages, timings: timings, aliases: aliases, displayIds: displayIds)
        let previousByID = Dictionary(previousRows.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        rows = chatRows(presentation.messages, turnIdsByMessageId: turnIds, previous: previousRows, showToolOutput: showToolOutput, independentTurnStartIds: independentStarts).map { row in
            guard let old = previousByID[row.id], old.messages == row.messages,
                  old.copyMessages == row.copyMessages, old.copyText == row.copyText,
                  old.completedIds == row.completedIds else { return row }
            return old
        }
        firstMessageId = rows.first?.id
        var indices: [String: Int] = [:]
        var questions: [String: ChatQuestion] = [:], predecessors: [String: ChatQuestion] = [:]
        var question: ChatQuestion?
        var results: [String: [String: ChatMessage]] = [:], rowTimings: [String: [SessionTurnTiming]] = [:]
        var toolText: [String: [String: PreparedChatToolText]] = [:]
        var anchorsByMessage: [String: Set<String>] = [:], rowAnchors: [String: Set<String>] = [:]
        var displayTargetsByTimingId: [String: Set<String>] = [:]
        for (entry, message) in displayIds {
            anchorsByMessage[message, default: []].insert(entry)
            displayTargetsByTimingId[entry, default: []].insert(message)
        }
        for (message, entry) in aliases {
            anchorsByMessage[message, default: []].insert(entry)
            displayTargetsByTimingId[message, default: []].insert(entry)
            displayTargetsByTimingId[entry, default: []].insert(message)
            if let canonicalDisplay = displayIds[entry] {
                displayTargetsByTimingId[message, default: []].insert(canonicalDisplay)
            }
        }
        let rawById = Dictionary(messages.map { ($0.messageId, $0) }, uniquingKeysWith: { _, last in last })
        let allCompleted = Set(rows.filter { !$0.isUser }.flatMap(\.completedIds))
        func matchesCompleted(_ messageId: String, in target: Set<String>) -> Bool {
            target.contains(messageId) || (displayTargetsByTimingId[messageId]?.isDisjoint(with: target) == false)
        }
        let unboundLive = timings.filter { timing in
            timing.durationMs == nil && (timing.messageId.map { !matchesCompleted($0, in: allCompleted) } ?? true)
        }
        let tailAssistantRowId = rows.last.flatMap { $0.isUser ? nil : $0.id }
        for (index, row) in rows.enumerated() {
            indices[row.id] = index
            if row.isUser, !excludedQuestions.contains(row.id), let message = row.messages.first {
                let retained = previousByID[row.id]?.contentRevision == row.contentRevision ? previous?.sourceQuestions[row.id] : nil
                if let source = retained ?? ChatQuestion(message) {
                    questions[row.id] = source
                    question = source
                }
            }
            predecessors[row.id] = question
            let calls = row.messages.flatMap { message in
                message.content.flatMap { [$0.toolCallId, $0.summary?.tool?.toolCallId].compactMap { $0 } } + [message.toolCallId].compactMap { $0 }
            }
            let owned = Dictionary(calls.compactMap { id in presentation.toolResults[id].map { (id, $0) } }, uniquingKeysWith: { first, _ in first })
            if !owned.isEmpty { results[row.id] = owned }
            if previousByID[row.id]?.contentRevision == row.contentRevision,
               (previous?.toolResultsByRow[row.id] ?? [:]) == owned,
               let cached = previous?.toolTextByRow[row.id] {
                toolText[row.id] = cached
            } else {
                let oldRow = previousByID[row.id]
                let oldBlocks: [String: ChatContent] = oldRow.map { prev in
                    Dictionary(prev.messages.flatMap { m in
                        m.content.enumerated().compactMap { i, b -> (String, ChatContent)? in
                            guard ["tool_call", "toolCall"].contains(b.type) else { return nil }
                            return (ChatCardTool(message: m, block: b, index: i).id, b)
                        }
                    }, uniquingKeysWith: { _, last in last })
                } ?? [:]
                let oldResults = previous?.toolResultsByRow[row.id] ?? [:]
                let oldPrepared = previous?.toolTextByRow[row.id] ?? [:]
                var prepared: [String: PreparedChatToolText] = [:]
                for message in row.messages {
                    for (index, block) in message.content.enumerated() where ["tool_call", "toolCall"].contains(block.type) {
                        let result = block.toolCallId.flatMap { owned[$0] }
                        guard block.summary == nil, result?.toolSummary == nil else { continue }
                        let id = ChatCardTool(message: message, block: block, index: index).id
                        let oldResult = block.toolCallId.flatMap { oldResults[$0] }
                        if oldBlocks[id] == block, oldResult == result, let cached = oldPrepared[id] {
                            prepared[id] = cached
                        } else {
                            prepared[id] = prepareToolText(block, result)
                        }
                    }
                }
                toolText[row.id] = prepared
            }
            let completedIds = row.completedIds
            let foldedTurnIds = Set(row.messages.flatMap(\.content).compactMap(\.foldedProcess).flatMap { $0.turnIds ?? [] })
            var rowTiming = timings.filter { timing in
                foldedTurnIds.contains(timing.turnId) || timing.messageId.map { matchesCompleted($0, in: completedIds) } == true
            }
            if row.id == tailAssistantRowId, !unboundLive.isEmpty, let minLiveStart = unboundLive.map(\.startedAt).min() {
                let hasPriorFinished = rowTiming.contains { $0.durationMs != nil }
                let shouldAttach: Bool
                if hasPriorFinished {
                    let hasTerminalOutcome = rowTiming.contains {
                        $0.durationMs != nil && ["completed", "failed", "cancelled"].contains($0.outcome ?? "")
                    }
                    if hasTerminalOutcome {
                        shouldAttach = false
                    } else {
                        let hasNonTerminalSubTurn = rowTiming.contains { $0.durationMs != nil && $0.outcome == "unknown" }
                        let lastEnd = rowTiming.compactMap { t in t.durationMs.map { t.startedAt + $0 } }.max()
                        let cardHasTools = completedIds.union(row.messages.map(\.messageId)).contains { id in rawById[id]?.hasAnyToolActivity == true }
                        shouldAttach = hasNonTerminalSubTurn ||
                            ((cardHasTools || hasRunningTool) && lastEnd != nil && minLiveStart <= lastEnd! + 5_000)
                    }
                } else if !rowTiming.isEmpty {
                    shouldAttach = true
                } else {
                    let maxCardTs = completedIds.union(row.messages.map(\.messageId)).compactMap { rawById[$0]?.timestamp }.max()
                    shouldAttach = maxCardTs != nil && maxCardTs! >= minLiveStart - 5_000
                }
                if shouldAttach {
                    var seenTurns = Set(rowTiming.map(\.turnId))
                    for live in unboundLive where seenTurns.insert(live.turnId).inserted {
                        rowTiming.append(live)
                    }
                }
            }
            if !rowTiming.isEmpty { rowTimings[row.id] = rowTiming }
            let turn = row.copyMessages ?? row.messages
            if !row.isUser, row.messages.last?.messageId == turn.last?.messageId {
                var anchors = completedIds
                for messageId in completedIds { anchors.formUnion(anchorsByMessage[messageId] ?? []) }
                rowAnchors[row.id] = anchors
            }
        }
        rowIndex = indices; readingQuestions = predecessors; sourceQuestions = questions
        toolResultsByRow = results; timingsByRow = rowTimings
        toolTextByRow = toolText
        changeAnchorsByRow = rowAnchors
        self.contentRevision = contentRevision
    }
}

/// ADR-0136: coalesce all reasoning, prose, and tool steps within one user-prompted reply into
/// a single outer card (bounded only by chatCardProseLimit), while merging all thinking and tool
/// blocks across the card into one unified leading activity capsule.
func chatRows(_ messages: [ChatMessage], turnIdsByMessageId: [String: String] = [:], previous: [ChatRow] = [], showToolOutput: Bool = true, independentTurnStartIds: Set<String> = []) -> [ChatRow] {
    var rows: [ChatRow] = [], pending: [ChatMessage] = [], completed = Set<String>(), orphanCompleted = Set<String>()
    var cardId: String?, cardIdFromPrevious = false, proseCount = 0
    let starts = Set(previous.filter { !$0.isUser }.map(\.id))
    var usedCardIds = Set<String>()

    func considerCardId(_ candidate: String) {
        if cardId == nil {
            cardId = candidate
            cardIdFromPrevious = starts.contains(candidate) && !usedCardIds.contains(candidate)
        } else if !cardIdFromPrevious && starts.contains(candidate) && !usedCardIds.contains(candidate) {
            cardId = candidate
            cardIdFromPrevious = true
        }
    }

    func flush() {
        if !pending.isEmpty {
            let allCompleted = orphanCompleted.isEmpty ? completed : completed.union(orphanCompleted)
            orphanCompleted = []
            var row = ChatRow(messages: pending)
            let rawId = cardId ?? pending[0].messageId
            let resolvedId: String
            if usedCardIds.insert(rawId).inserted {
                resolvedId = rawId
            } else {
                resolvedId = "\(pending[0].messageId):dup:\(rows.count)"
                usedCardIds.insert(resolvedId)
            }
            row.cardId = resolvedId; row.completedMessageIds = allCompleted
            row.copyText = assistantCardReplyCopyText(pending)
            rows.append(row)
        }
        pending = []; completed = []; cardId = nil; cardIdFromPrevious = false; proseCount = 0
    }
    func drainOrphanCompletedToLastRow() {
        guard !orphanCompleted.isEmpty else { return }
        if let lastIndex = rows.indices.last, !rows[lastIndex].isUser {
            rows[lastIndex].completedMessageIds = rows[lastIndex].completedIds.union(orphanCompleted)
        }
        orphanCompleted = []
    }
    func partId(_ message: ChatMessage, _ index: Int) -> String {
        if message.content.indices.contains(index), let tool = message.content[index].toolCallId, !tool.isEmpty { return "tool-card:\(tool)" }
        return index == 0 ? message.messageId : "\(message.messageId):card:\(index)"
    }
    func isToolBlock(_ message: ChatMessage, _ block: ChatContent) -> Bool {
        message.role == "tool" || ["tool_call", "toolCall"].contains(block.type)
    }
    func isFoldedProcessBlock(_ block: ChatContent) -> Bool {
        block.type == "process_summary" && block.foldedProcess != nil
    }
    func isThinkingBlock(_ message: ChatMessage, _ block: ChatContent) -> Bool {
        !isToolBlock(message, block) && !isFoldedProcessBlock(block) && block.type == "thinking" && block.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }
    func isSubstantiveProseBlock(_ message: ChatMessage, _ block: ChatContent) -> Bool {
        !isToolBlock(message, block) && !isFoldedProcessBlock(block) && block.type != "thinking" && (block.artifact != nil || block.type == "render" || block.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
    }
    func isVisibleBlock(_ message: ChatMessage, _ block: ChatContent) -> Bool {
        showToolOutput ? (isToolBlock(message, block) || isFoldedProcessBlock(block) || isThinkingBlock(message, block) || isSubstantiveProseBlock(message, block))
                       : isSubstantiveProseBlock(message, block)
    }
    func append(_ message: ChatMessage, _ start: Int, _ end: Int) {
        let slice = Array(message.content[start..<end])
        let visible = slice.filter { isVisibleBlock(message, $0) }
        if visible.isEmpty && (!message.content.isEmpty || (!showToolOutput && (message.role == "tool" || message.toolSummary != nil))) {
            if !showToolOutput && end == message.content.count { orphanCompleted.insert(message.messageId) }
            return
        }
        if cardId == nil {
            let firstVisible = (start..<end).first { isVisibleBlock(message, message.content[$0]) } ?? start
            considerCardId(partId(message, firstVisible))
        }
        if visible.count == message.content.count && (showToolOutput || message.toolSummary == nil) {
            pending.append(message)
        } else {
            var fragment = ChatMessage(messageId: message.messageId, role: message.role, content: visible,
                                       timestamp: message.timestamp, isError: message.isError)
            fragment.toolSummary = showToolOutput ? message.toolSummary : nil
            fragment.toolCallId = message.toolCallId
            fragment.toolName = message.toolName; fragment.clientMessageId = message.clientMessageId; fragment.clientMessageIds = message.clientMessageIds
            pending.append(fragment)
        }
        if end == message.content.count { completed.insert(message.messageId) }
    }
    func isStandaloneBoundary(_ message: ChatMessage) -> Bool {
        if message.role == "user" { return true }
        let isPureToolCarrier = message.role == "tool" || (!message.content.isEmpty && message.content.allSatisfy { isToolBlock(message, $0) })
        return !["assistant", "tool"].contains(message.role) || (message.isError == true && !isPureToolCarrier)
    }
    var cursor = 0
    while cursor < messages.count {
        let head = messages[cursor]
        if head.role == "user" {
            flush()
            drainOrphanCompletedToLastRow()
            orphanCompleted = []
            rows.append(ChatRow(messages: [head]))
            cursor += 1
            continue
        }
        if isStandaloneBoundary(head) {
            flush()
            append(head, 0, head.content.count)
            flush()
            cursor += 1
            continue
        }
        var sliceEnd = cursor + 1
        while sliceEnd < messages.count && !isStandaloneBoundary(messages[sliceEnd]) {
            let candidate = messages[sliceEnd]
            if candidate.role == "assistant",
               (isAutonomousTurnStartMessage(candidate.messageId) || independentTurnStartIds.contains(candidate.messageId)) {
                break
            }
            sliceEnd += 1
        }
        let rowsBeforeSlice = rows.count
        let commentaryCoords = precomputeCommentaryCoords(messages, startIndex: cursor, endIndex: sliceEnd, showToolOutput: showToolOutput)
        for msgIndex in cursor..<sliceEnd {
            let message = messages[msgIndex]
            let isContinuationSegment = isSplitAssistantContinuation(previous: pending.last, current: message)
            var start = 0
            for (index, block) in message.content.enumerated() {
                if !isVisibleBlock(message, block) { continue }
                let tool = isToolBlock(message, block) || isFoldedProcessBlock(block)
                let thinking = isThinkingBlock(message, block)
                let attachment = (block.type == "render" && block.renderKind == "file_reference") || block.type == "artifact"
                let commentary = commentaryCoords.contains(packBlockCoord(msgIndex, index))
                let substantiveProse = !tool && !thinking && !attachment && !commentary
                let blockKey = partId(message, index)
                let knownProseStart = !isContinuationSegment && substantiveProse && proseCount > 0 && starts.contains(blockKey)
                if knownProseStart || (!isContinuationSegment && substantiveProse && proseCount >= chatCardProseLimit) {
                    if start < index { append(message, start, index) }
                    flush()
                    start = index
                }
                considerCardId(blockKey)
                if substantiveProse && !isContinuationSegment {
                    proseCount += 1
                }
            }
            append(message, start, message.content.count)
        }
        flush()
        if rows.count > rowsBeforeSlice {
            drainOrphanCompletedToLastRow()
        } else {
            orphanCompleted = []
        }
        cursor = sliceEnd
    }
    flush()
    drainOrphanCompletedToLastRow()
    return rows
}

func historyEntryPreviewRows(_ message: ChatMessage, showToolOutput: Bool) -> [ChatRow] {
    if showToolOutput { return [ChatRow(messages: [message])] }
    let presentation = chatPresentation([message], showToolOutput: false)
    return chatRows(presentation.messages, showToolOutput: false)
}

func hasVisibleNonToolMessages(_ messages: [ChatMessage]) -> Bool {
    guard !messages.isEmpty else { return false }
    let presentation = chatPresentation(messages, showToolOutput: false)
    return !chatRows(presentation.messages, showToolOutput: false).isEmpty
}

struct ChatCardTool: Identifiable {
    let message: ChatMessage
    let block: ChatContent
    let index: Int
    var id: String {
        if let callId = block.toolCallId, !callId.isEmpty { return callId }
        return "\(message.messageId):tool:\(index)"
    }
    var displayMessage: ChatMessage {
        ChatMessage(messageId: id, role: "assistant", content: [block], timestamp: message.timestamp, isError: message.isError)
    }
}

func assistantCardContent(_ messages: [ChatMessage]) -> (prose: [ChatMessage], tools: [ChatCardTool]) {
    var prose: [ChatMessage] = [], tools: [ChatCardTool] = []
    for message in messages {
        let content = message.content.enumerated().compactMap { index, block -> ChatContent? in
            if ["tool_call", "toolCall"].contains(block.type) { tools.append(ChatCardTool(message: message, block: block, index: index)); return nil }
            if block.type == "process_summary" { return nil }
            return block
        }
        if content.isEmpty { continue }
        if content.count == message.content.count { prose.append(message) }
        else {
            prose.append(ChatMessage(messageId: message.messageId, role: message.role, content: content, timestamp: message.timestamp, isError: message.isError))
        }
    }
    return (prose, tools)
}

enum ChatProcessItem: Identifiable {
    case thinking(id: String, text: String)
    case commentary(id: String, text: String)
    case tool(ChatCardTool)
    case folded(id: String, span: SessionFoldedProcessSpan)
    var id: String {
        switch self {
        case .thinking(let id, _): return id
        case .commentary(let id, _): return id
        case .tool(let call): return call.id
        case .folded(let id, _): return id
        }
    }
}

enum AssistantCardSegment: Identifiable {
    case process(id: String, items: [ChatProcessItem])
    case prose(id: String, messages: [ChatMessage])
    var id: String {
        switch self {
        case .process(let id, _): return "process:" + id
        case .prose(let id, _): return "prose:" + id
        }
    }
}

/// ADR-0136 §2: merges all thinking, pre-tool lightweight commentary, and tool items across the card
/// into one leading Process capsule above final/substantive prose messages, keeping chatty progress
/// narration inside the chronological trace timeline.
func assistantCardSegments(_ messages: [ChatMessage]) -> [AssistantCardSegment] {
    let commentaryCoords = precomputeCommentaryCoords(messages, startIndex: 0, endIndex: messages.count, showToolOutput: true)
    var processItems: [ChatProcessItem] = []
    var proseMessages: [ChatMessage] = []
    var seenProseIds = Set<String>()
    var seenProcessKeys = Set<String>()
    var toolIndexByCallId: [String: Int] = [:]

    func addTool(_ call: ChatCardTool) {
        if let callId = call.block.toolCallId, !callId.isEmpty {
            if let existingIdx = toolIndexByCallId[callId],
               case .tool(let existingCall) = processItems[existingIdx] {
                if call.block.summary != nil || existingCall.block.summary == nil {
                    processItems[existingIdx] = .tool(call)
                }
                return
            }
            toolIndexByCallId[callId] = processItems.count
            seenProcessKeys.insert(call.id)
            processItems.append(.tool(call))
        } else if seenProcessKeys.insert(call.id).inserted {
            processItems.append(.tool(call))
        } else {
            var uniqueMsg = ChatMessage(
                messageId: "\(call.message.messageId):proc:\(processItems.count)",
                role: call.message.role, content: call.message.content,
                timestamp: call.message.timestamp, isError: call.message.isError
            )
            uniqueMsg.toolName = call.message.toolName
            uniqueMsg.toolCallId = call.message.toolCallId
            uniqueMsg.toolSummary = call.message.toolSummary
            let uniqueCall = ChatCardTool(message: uniqueMsg, block: call.block, index: call.index)
            seenProcessKeys.insert(uniqueCall.id)
            processItems.append(.tool(uniqueCall))
        }
    }

    for (msgIndex, message) in messages.enumerated() {
        if message.role == "tool" {
            let toolCalls = message.content.enumerated().compactMap { index, block -> ChatCardTool? in
                guard ["tool_call", "toolCall"].contains(block.type) else { return nil }
                return ChatCardTool(message: message, block: block, index: index)
            }
            if !toolCalls.isEmpty {
                for call in toolCalls { addTool(call) }
            } else if let summary = message.toolSummary {
                let synthetic = ChatContent(
                    type: "tool_call",
                    text: nil,
                    toolName: message.toolName ?? summary.toolName,
                    artifact: nil,
                    summary: summary,
                    toolCallId: message.toolCallId ?? summary.tool?.toolCallId
                )
                addTool(ChatCardTool(message: message, block: synthetic, index: 0))
            } else if !message.content.isEmpty {
                let nonBlank = message.content.compactMap { block -> String? in
                    guard let t = block.text,
                          !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                        return nil
                    }
                    return t
                }.joined(separator: "\n")
                let synthetic = ChatContent(
                    type: "tool_call",
                    text: nonBlank.isEmpty ? nil : nonBlank,
                    toolName: message.toolName,
                    artifact: nil,
                    toolCallId: message.toolCallId
                )
                addTool(ChatCardTool(message: message, block: synthetic, index: 0))
            }
            continue
        }
        if let summary = message.toolSummary,
           !message.content.contains(where: { ["tool_call", "toolCall"].contains($0.type) }) {
            let synthetic = ChatContent(
                type: "tool_call",
                text: nil,
                toolName: message.toolName ?? summary.toolName,
                artifact: nil,
                summary: summary,
                toolCallId: message.toolCallId ?? summary.tool?.toolCallId
            )
            addTool(ChatCardTool(message: message, block: synthetic, index: 0))
        }
        var currentProseBlocks: [ChatContent] = []
        for (index, block) in message.content.enumerated() {
            if ["tool_call", "toolCall"].contains(block.type) {
                addTool(ChatCardTool(message: message, block: block, index: index))
            } else if block.type == "process_summary", let span = block.foldedProcess {
                let rawKey = "folded:\(span.anchorEntryId)"
                let uniqueKey: String
                if seenProcessKeys.insert(rawKey).inserted {
                    uniqueKey = rawKey
                } else {
                    uniqueKey = "\(rawKey):dup:\(processItems.count)"
                    seenProcessKeys.insert(uniqueKey)
                }
                processItems.append(.folded(id: uniqueKey, span: span))
            } else if block.type == "thinking" {
                let text = block.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !text.isEmpty else { continue }
                let rawKey = "\(message.messageId):thinking:\(index)"
                let uniqueKey: String
                if seenProcessKeys.insert(rawKey).inserted {
                    uniqueKey = rawKey
                } else {
                    uniqueKey = "\(rawKey):dup:\(processItems.count)"
                    seenProcessKeys.insert(uniqueKey)
                }
                processItems.append(.thinking(id: uniqueKey, text: block.text ?? text))
            } else if commentaryCoords.contains(packBlockCoord(msgIndex, index)) {
                let text = block.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !text.isEmpty else { continue }
                let rawKey = "\(message.messageId):commentary:\(index)"
                let uniqueKey: String
                if seenProcessKeys.insert(rawKey).inserted {
                    uniqueKey = rawKey
                } else {
                    uniqueKey = "\(rawKey):dup:\(processItems.count)"
                    seenProcessKeys.insert(uniqueKey)
                }
                processItems.append(.commentary(id: uniqueKey, text: block.text ?? text))
            } else {
                currentProseBlocks.append(block)
            }
        }
        if !currentProseBlocks.isEmpty {
            let uniqueId = seenProseIds.insert(message.messageId).inserted
                ? message.messageId
                : "\(message.messageId):prose:\(proseMessages.count)"
            if currentProseBlocks.count == message.content.count && message.toolSummary == nil && uniqueId == message.messageId {
                proseMessages.append(message)
            } else {
                var slice = ChatMessage(
                    messageId: uniqueId,
                    role: message.role, content: currentProseBlocks, timestamp: message.timestamp, isError: message.isError
                )
                slice.clientMessageId = message.clientMessageId
                slice.clientMessageIds = message.clientMessageIds
                proseMessages.append(slice)
            }
        }
    }
    var segments: [AssistantCardSegment] = []
    if !processItems.isEmpty {
        segments.append(.process(id: "trace", items: processItems))
    }
    if !proseMessages.isEmpty {
        segments.append(.prose(id: "body", messages: proseMessages))
    }
    return segments
}

func assistantCardEndsWithProcessItem(_ messages: [ChatMessage]) -> Bool {
    let commentaryCoords = precomputeCommentaryCoords(messages, startIndex: 0, endIndex: messages.count, showToolOutput: true)
    for msgIndex in messages.indices.reversed() {
        let msg = messages[msgIndex]
        for blockIndex in msg.content.indices.reversed() {
            let block = msg.content[blockIndex]
            let isTool = msg.role == "tool" || ["tool_call", "toolCall"].contains(block.type)
            let isFolded = block.type == "process_summary" && block.foldedProcess != nil
            let isThinking = !isTool && !isFolded && block.type == "thinking" &&
                block.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            let isCommentary = commentaryCoords.contains(packBlockCoord(msgIndex, blockIndex))
            if isTool || isFolded || isThinking || isCommentary { return true }
            let isProse = block.artifact != nil || block.type == "render" ||
                block.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            if isProse { return false }
        }
        if msg.toolSummary != nil { return true }
    }
    return false
}

enum ChatActivityHeaderKind: Equatable {
    case runningTool
    case thinkingLive
    case failed
    case completedThinking
    case completedTools
}

struct ChatActivityHeaderSpec: Equatable {
    let kind: ChatActivityHeaderKind
    let symbol: String
    let primary: String
    let secondary: String?
    let isError: Bool
    let isActive: Bool
}

func computeChatActivityHeader(
    items: [ChatProcessItem],
    processTailLive: Bool,
    descriptorFor: (ChatCardTool) -> ChatToolDescriptor,
    isRunning: (ChatCardTool) -> Bool,
    isFailed: (ChatCardTool) -> Bool
) -> ChatActivityHeaderSpec {
    let tools: [ChatCardTool] = items.compactMap {
        if case .tool(let call) = $0 { return call }
        return nil
    }
    let foldedSpans: [SessionFoldedProcessSpan] = items.compactMap {
        if case .folded(_, let span) = $0 { return span }
        return nil
    }
    let descriptors = tools.map(descriptorFor)
    let toolCount = tools.count + foldedSpans.reduce(0) { $0 + $1.toolCount }
    let breakdown = summarizeChatToolBreakdown(descriptors, foldedSpans: foldedSpans)
    let runningTool = tools.last(where: isRunning)
    let anyFailed = tools.contains(where: isFailed) || foldedSpans.contains(where: \.failed)
    let latestCommentary: String? = items.reversed().compactMap { item -> String? in
        guard case .commentary(_, let text) = item else { return nil }
        return singleLineClipped(copyableMessageText(text), limit: 44)
    }.first
    let lastIsTool: Bool = {
        guard let last = items.last else { return false }
        if case .tool = last { return true }
        return false
    }()
    let trailingNonToolActive = processTailLive && !lastIsTool

    if let runningTool {
        let desc = descriptorFor(runningTool)
        let stepLabel = L10n.tr("第 {0} 步", max(1, toolCount))
        let secondary = (latestCommentary?.isEmpty == false) ? "\(stepLabel) · \(latestCommentary!)" : stepLabel
        return ChatActivityHeaderSpec(
            kind: .runningTool,
            symbol: desc.category.symbolName,
            primary: desc.singleLineTitle,
            secondary: secondary,
            isError: false,
            isActive: true
        )
    }
    if trailingNonToolActive {
        let stepLabel = toolCount > 0 ? L10n.tr("第 {0} 步", toolCount) : nil
        let secondary: String?
        if let stepLabel, let latestCommentary, !latestCommentary.isEmpty {
            secondary = "\(stepLabel) · \(latestCommentary)"
        } else if let latestCommentary, !latestCommentary.isEmpty {
            secondary = latestCommentary
        } else {
            secondary = stepLabel
        }
        return ChatActivityHeaderSpec(
            kind: .thinkingLive,
            symbol: "sparkles",
            primary: L10n.tr("思考中…"),
            secondary: secondary,
            isError: false,
            isActive: true
        )
    }
    if anyFailed {
        return ChatActivityHeaderSpec(
            kind: .failed,
            symbol: "exclamationmark.circle",
            primary: L10n.tr("{0} 步操作，执行失败", max(1, toolCount)),
            secondary: breakdown.isEmpty ? nil : breakdown,
            isError: true,
            isActive: false
        )
    }
    if toolCount == 0 {
        return ChatActivityHeaderSpec(
            kind: .completedThinking,
            symbol: "sparkles",
            primary: L10n.tr("思考过程"),
            secondary: nil,
            isError: false,
            isActive: false
        )
    }
    return ChatActivityHeaderSpec(
        kind: .completedTools,
        symbol: "wrench.and.screwdriver",
        primary: L10n.tr("已完成 {0} 步操作", toolCount),
        secondary: breakdown.isEmpty ? nil : breakdown,
        isError: false,
        isActive: false
    )
}

func assistantCardReplyCopyText(_ messages: [ChatMessage], precomputedSegments: [AssistantCardSegment]? = nil) -> String {
    let segments = precomputedSegments ?? assistantCardSegments(messages)
    let proseText = segments.compactMap { segment -> [ChatMessage]? in
        if case .prose(_, let msgs) = segment { return msgs }
        return nil
    }.flatMap { $0 }.flatMap { $0.content.compactMap(\.replyCopyText) }.joined(separator: "\n\n")
    if !proseText.isEmpty { return proseText }
    return segments.compactMap { segment -> [ChatProcessItem]? in
        if case .process(_, let items) = segment { return items }
        return nil
    }.flatMap { $0 }.compactMap { item -> String? in
        guard case .commentary(_, let text) = item else { return nil }
        let cleaned = copyableMessageText(text).trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? nil : cleaned
    }.joined(separator: "\n\n")
}

enum ChatToolCategory: Equatable {
    case read, edit, write, search, list, command, web, subagent, other

    var symbolName: String {
        switch self {
        case .read: return "doc.text"
        case .edit, .write: return "pencil.line"
        case .search: return "magnifyingglass"
        case .list: return "folder"
        case .command: return "terminal"
        case .web: return "globe"
        case .subagent: return "person.2"
        case .other: return "wrench.and.screwdriver"
        }
    }
}

struct ChatToolDescriptor: Equatable {
    let category: ChatToolCategory
    let baseName: String
    let verb: String
    let target: String?

    var singleLineTitle: String {
        if let target, !target.isEmpty {
            return category == .other ? "\(verb) \(target)" : "\(verb) \(target)"
        }
        return baseName.isEmpty ? L10n.tr("工具") : baseName
    }
}

private let prioritizedToolInputKeys = [
    "path", "file_path", "TargetFile", "AbsolutePath", "filename", "file",
    "command", "cmd", "CommandLine", "content_pattern", "pattern", "query", "Query",
    "DirectoryPath", "SearchDirectory", "SearchPath", "url", "description", "role",
]

private func cleanBaseToolName(_ raw: String) -> String {
    var name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if let colon = name.lastIndex(of: ":") {
        name = String(name[name.index(after: colon)...])
    }
    if name.hasPrefix("mcp__"), let range = name.range(of: "__", options: .backwards) {
        let suffix = String(name[range.upperBound...])
        if !suffix.isEmpty { name = suffix }
    }
    return name
}

private func extractPrimaryToolTarget(arguments: RemoteJSONValue?, inputText: String?) -> String? {
    if case .object(let dict) = arguments {
        for key in prioritizedToolInputKeys {
            if case .string(let val)? = dict[key] {
                let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
        }
        for key in dict.keys.sorted() {
            if case .string(let val)? = dict[key] {
                let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
        }
    }
    guard let raw = inputText?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
    if raw.first == "{", let data = raw.data(using: .utf8),
       let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        for key in prioritizedToolInputKeys {
            if let val = (json[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !val.isEmpty {
                return val
            }
        }
        for key in json.keys.sorted() {
            if let val = (json[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !val.isEmpty {
                return val
            }
        }
    }
    return raw.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
}

private func concisePathTarget(_ raw: String?) -> String? {
    guard let value = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
    let normalized = value.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard !normalized.isEmpty else { return value }
    let last = normalized.split(separator: "/").last.map(String.init) ?? normalized
    return last.isEmpty ? normalized : last
}

func singleLineClipped(_ raw: String?, limit: Int = 48) -> String? {
    guard let value = raw?.components(separatedBy: .newlines).map({ $0.trimmingCharacters(in: .whitespaces) }).first(where: { !$0.isEmpty }) else {
        return nil
    }
    if value.count <= limit { return value }
    return String(value.prefix(limit - 1)) + "…"
}

func describeChatTool(rawName: String?, arguments: RemoteJSONValue? = nil, inputText: String? = nil) -> ChatToolDescriptor {
    let base = cleanBaseToolName(rawName ?? "")
    let lower = base.lowercased()
    let extracted = extractPrimaryToolTarget(arguments: arguments, inputText: inputText)
    switch lower {
    case "read", "read_file", "view_file", "read_image", "load_file", "cat", "head", "tail":
        return ChatToolDescriptor(category: .read, baseName: base, verb: L10n.tr("读取"), target: concisePathTarget(extracted) ?? singleLineClipped(extracted))
    case "edit", "edit_file", "replace_file_content", "multi_replace_file_content", "apply_patch", "filechange", "patch":
        return ChatToolDescriptor(category: .edit, baseName: base, verb: L10n.tr("编辑"), target: concisePathTarget(extracted) ?? singleLineClipped(extracted))
    case "write", "write_file", "write_to_file":
        return ChatToolDescriptor(category: .write, baseName: base, verb: L10n.tr("写入"), target: concisePathTarget(extracted) ?? singleLineClipped(extracted))
    case "search", "search_files", "grep", "grep_search", "find", "find_by_name", "glob":
        return ChatToolDescriptor(category: .search, baseName: base, verb: L10n.tr("搜索"), target: singleLineClipped(extracted, limit: 44))
    case "list_dir", "list_directory", "ls":
        return ChatToolDescriptor(category: .list, baseName: base, verb: L10n.tr("浏览目录"), target: concisePathTarget(extracted) ?? singleLineClipped(extracted, limit: 36))
    case "bash", "exec", "commandexecution", "run_command", "execute_bash", "shell", "terminal":
        return ChatToolDescriptor(category: .command, baseName: base, verb: L10n.tr("执行"), target: singleLineClipped(extracted, limit: 52))
    case "web_search", "google_search", "browse", "fetch", "webfetch", "websearch":
        return ChatToolDescriptor(category: .web, baseName: base, verb: L10n.tr("检索"), target: singleLineClipped(extracted, limit: 44))
    case "collabagenttoolcall", "subagent", "invoke_subagent", "task", "agent":
        return ChatToolDescriptor(category: .subagent, baseName: base, verb: L10n.tr("子任务"), target: singleLineClipped(extracted, limit: 44))
    default:
        let fallbackVerb = base.isEmpty ? L10n.tr("工具") : base
        return ChatToolDescriptor(category: .other, baseName: fallbackVerb, verb: fallbackVerb, target: singleLineClipped(extracted, limit: 40))
    }
}

func summarizeChatToolBreakdown(_ descriptors: [ChatToolDescriptor], foldedSpans: [SessionFoldedProcessSpan] = []) -> String {
    var reads = 0, edits = 0, writes = 0, searches = 0, commands = 0, others = 0
    for d in descriptors {
        switch d.category {
        case .read, .list: reads += 1
        case .edit: edits += 1
        case .write: writes += 1
        case .search, .web: searches += 1
        case .command: commands += 1
        case .subagent, .other: others += 1
        }
    }
    for span in foldedSpans {
        for item in span.breakdown {
            switch item.category {
            case "read", "list": reads += item.count
            case "edit": edits += item.count
            case "write": writes += item.count
            case "search", "web": searches += item.count
            case "command": commands += item.count
            default: others += item.count
            }
        }
    }
    var parts: [String] = []
    if reads > 0 { parts.append(L10n.tr("读 {0} 文件", reads)) }
    if searches > 0 { parts.append(L10n.tr("搜 {0} 处", searches)) }
    if edits > 0 { parts.append(L10n.tr("改 {0} 文件", edits)) }
    if writes > 0 { parts.append(L10n.tr("写 {0} 文件", writes)) }
    if commands > 0 { parts.append(L10n.tr("跑 {0} 命令", commands)) }
    if others > 0 { parts.append(L10n.tr("调 {0} 项", others)) }
    return parts.joined(separator: " · ")
}

func preferredToolDetailPart(_ summary: ToolSummary) -> String? {
    let available = summary.contents.filter {
        $0.availability != "absent" && $0.readCapability != "none" && ["readable", "pending"].contains($0.availability)
    }
    for candidate in ["output", "result", "arguments"] {
        if available.contains(where: { $0.part == candidate }) { return candidate }
    }
    return available.first?.part
}

func assistantCardWorkspaceDirectoryGroups(prose: [ChatMessage], streamingMessageIds: Set<String>, cwd: String) -> [WorkspaceDirectoryGroup] {
    guard !prose.contains(where: { streamingMessageIds.contains($0.messageId) }) else { return [] }
    let markdownTexts = prose.filter { $0.role == "assistant" }.flatMap(\.content).compactMap { block -> String? in
        guard !["thinking", "tool_call", "toolCall", "artifact", "render"].contains(block.type) else { return nil }
        return block.text
    }
    return extractMessageWorkspaceDirectoryGroups(markdownTexts: markdownTexts, cwd: cwd)
}

/// 宿主在运行中的回合里不会下发只含工具调用的 live 消息，而是放进工具清单（与 Android materializeToolPayload 一致）。
/// 这里把还没出现在消息里的工具还原成助手消息，并和 live 消息按 order 排序，使工具卡片落在对应的回复气泡里。
func materializeLiveTools(_ messages: [ChatMessage], tools: [ToolSummary], liveOrders: [String: Int64]) -> [ChatMessage] {
    guard !tools.isEmpty else { return messages }
    let represented = Set(messages.flatMap { message in
        message.content.flatMap { [$0.toolCallId, $0.summary?.tool?.toolCallId].compactMap { $0 } } + [message.toolSummary?.tool?.toolCallId].compactMap { $0 }
    })
    let synthetic = tools.compactMap { tool -> (order: Int64, message: ChatMessage)? in
        guard let id = tool.tool?.toolCallId, !represented.contains(id) else { return nil }
        let content = ChatContent(type: "tool_call", text: nil, toolName: tool.toolName, artifact: nil, summary: tool, toolCallId: id)
        return (tool.order, ChatMessage(messageId: "tool-live:\(id)", role: "assistant", content: [content], timestamp: 0, isError: nil))
    }
    guard !synthetic.isEmpty else { return messages }
    let settled = messages.filter { liveOrders[$0.messageId] == nil }
    let live = messages.compactMap { message in liveOrders[message.messageId].map { (order: $0, message: message) } }
    return settled + (live + synthetic).enumerated()
        .sorted { ($0.element.order, $0.offset) < ($1.element.order, $1.offset) }
        .map(\.element.message)
}

// Fenced blocks are kept verbatim, including unfinished streamed blocks. Inline
// formatting is rendered by AttributedString; code has its own scroll/copy UI.
func markdownBlocks(_ text: String) -> [MarkdownBlock] {
    var result: [MarkdownBlock] = []
    var lines: [String] = []
    var fence: String?
    var language = ""
    func flush() {
        guard !lines.isEmpty else { return }
        result.append(MarkdownBlock(id: result.count, kind: fence == nil ? .text : .code(language), text: lines.joined(separator: "\n")))
        lines = []
    }
    for line in text.components(separatedBy: "\n") {
        let candidate = line.trimmingCharacters(in: .whitespaces)
        if let current = fence {
            if candidate.hasPrefix(current), candidate.dropFirst(current.count).allSatisfy({ $0 == current.first! }) {
                flush(); fence = nil; language = ""
            } else { lines.append(line) }
        } else if candidate.hasPrefix("```") || candidate.hasPrefix("~~~") {
            flush()
            let marker = candidate.first!
            let prefix = candidate.prefix(while: { $0 == marker })
            fence = String(prefix)
            language = String(candidate.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
        } else { lines.append(line) }
    }
    flush()
    return result
}

struct MarkdownTextSection: Identifiable, Equatable {
    enum Kind: Equatable { case paragraph, line, table }
    let id: Int
    let kind: Kind
    let text: String
    var rows: [[String]] = []
    var inlineRows: [[AttributedString]] = []
    var mathRows: [[String?]] = []
}

func markdownTextSections(_ text: String) -> [MarkdownTextSection] {
    let lines = text.components(separatedBy: "\n")
    var sections: [MarkdownTextSection] = [], paragraph: [String] = []
    func flush() {
        if !paragraph.isEmpty {
            sections.append(MarkdownTextSection(id: sections.count, kind: .paragraph, text: paragraph.joined(separator: "\n")))
            paragraph = []
        }
    }
    func cells(_ line: String) -> [String] {
        var values: [String] = [], current = "", escaped = false, code = false
        for c in line.trimmingCharacters(in: .whitespaces) {
            if escaped { current.append(c); escaped = false }
            else if c == "\\" { current.append(c); escaped = true }
            else if c == "`" { code.toggle(); current.append(c) }
            else if c == "|" && !code { values.append(current.trimmingCharacters(in: .whitespaces)); current = "" }
            else { current.append(c) }
        }
        values.append(current.trimmingCharacters(in: .whitespaces))
        if values.first == "" { values.removeFirst() }; if values.last == "" { values.removeLast() }
        return values
    }
    var index = 0
    while index < lines.count {
        let line = lines[index], trimmed = line.trimmingCharacters(in: .whitespaces)
        if index + 1 < lines.count && line.contains("|") {
            let separators = cells(lines[index + 1])
            if !separators.isEmpty && separators.allSatisfy({ $0.range(of: "^:?-{3,}:?$", options: .regularExpression) != nil }) {
                flush()
                var rows = [cells(line)]; index += 2
                while index < lines.count, lines[index].contains("|"), !lines[index].trimmingCharacters(in: .whitespaces).isEmpty { rows.append(cells(lines[index])); index += 1 }
                sections.append(MarkdownTextSection(id: sections.count, kind: .table, text: separators.joined(separator: "|"), rows: rows))
                continue
            }
        }
        if trimmed.isEmpty { flush() }
        else if index + 1 < lines.count, lines[index + 1].trimmingCharacters(in: .whitespaces).range(of: "^(={3,}|-{3,})$", options: .regularExpression) != nil {
            flush(); sections.append(MarkdownTextSection(id: sections.count, kind: .line, text: (lines[index + 1].contains("=") ? "# " : "## ") + line)); index += 1
        } else if trimmed.hasPrefix("#") || trimmed.hasPrefix("> ") || trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("![") || trimmed.lowercased().hasPrefix("<img ") || ["---", "***", "___"].contains(trimmed) || trimmed.range(of: "^\\d+[.)] ", options: .regularExpression) != nil {
            flush(); sections.append(MarkdownTextSection(id: sections.count, kind: .line, text: line))
        } else { paragraph.append(line) }
        index += 1
    }
    flush()
    return sections
}


struct InteractionDraftValue: Codable, Equatable {
    var input = ""
    var choices: Set<String> = []
    var answers: [String: Set<String>] = [:]
    var other: [String: String] = [:]
    var notes: [String: String] = [:]
    var questionPage: Int? = nil
    func response(for request: InteractionRequest) -> [String: Any] {
        var result: [String: Any] = ["kind": request.kind]
        switch request.kind {
        case "confirm": result["value"] = true
        case "select": result["value"] = choices.first ?? ""
        case "multi-select": result["values"] = (request.options ?? []).map(\.value).filter { choices.contains($0) }
        case "input": result["value"] = input
        case "questionnaire":
            result["answers"] = (request.questions ?? []).map { question -> [String: Any] in
                var answer: [String: Any] = ["id": question.id, "values": question.options.map(\.value).filter { answers[question.id]?.contains($0) == true }]
                if question.allowOther == true, let value = other[question.id], !value.isEmpty { answer["other"] = value }
                if question.allowNotes == true, let value = notes[question.id], !value.isEmpty { answer["notes"] = value }
                return answer
            }
        default: break
        }
        return result
    }
    func savable(for request: InteractionRequest) -> InteractionDraftValue {
        var copy = self
        if request.secret == true { copy.input = "" }
        let secrets = Set((request.questions ?? []).filter { $0.secret == true }.map(\.id))
        copy.answers = copy.answers.filter { !secrets.contains($0.key) }
        copy.other = copy.other.filter { !secrets.contains($0.key) }
        copy.notes = copy.notes.filter { !secrets.contains($0.key) }
        return copy
    }
}

@MainActor
final class InteractionDraftCache: ObservableObject {
    @Published private(set) var values: [String: InteractionDraftValue] = [:]
    private let preferences: UserDefaults?
    private let storageKey = "orbis.interactionDrafts.v1"
    init(preferences: UserDefaults? = .standard) {
        self.preferences = preferences
        if let data = preferences?.data(forKey: storageKey), let stored = try? JSONDecoder().decode([String: InteractionDraftValue].self, from: data) { values = stored }
    }
    func value(for key: String, request: InteractionRequest) -> InteractionDraftValue {
        values[key] ?? InteractionDraftValue(input: request.initialValue ?? "")
    }
    func save(_ value: InteractionDraftValue, for key: String, request: InteractionRequest) {
        if values[key] == nil, values.count >= 128, let oldest = values.keys.sorted().first { values[oldest] = nil }
        values[key] = value
        // Secret values remain in this cache's memory and never enter UserDefaults.
        var stored = preferences?.data(forKey: storageKey).flatMap { try? JSONDecoder().decode([String: InteractionDraftValue].self, from: $0) } ?? [:]
        stored[key] = value.savable(for: request)
        while stored.count > 128, let oldest = stored.keys.filter({ $0 != key }).sorted().first { stored[oldest] = nil }
        if let data = try? JSONEncoder().encode(stored) { preferences?.set(data, forKey: storageKey) }
    }
}

func contextUsagePercent(_ usage: RuntimeContextUsage?) -> Double? {
    guard let usage, let window = usage.contextWindow, window > 0 else { return nil }
    if let percent = usage.percent, percent.isFinite { return min(100, max(0, percent)) }
    return usage.tokens.map { min(100, max(0, Double($0) / Double(window) * 100)) }
}

func queueStateTitle(_ state: String) -> String {
    ["unconfirmed": L10n.tr("未确认"), "accepted": L10n.tr("已排队"), "queued": L10n.tr("排队中"), "submitting": L10n.tr("提交中"), "sending": L10n.tr("正在发送"), "delivered": L10n.tr("已送达"), "applied": L10n.tr("已应用"), "cancelled": L10n.tr("已撤回"), "rejected": L10n.tr("已拒绝"), "not_cancelable": L10n.tr("无法撤回"), "failed": L10n.tr("发送失败"), "expired": L10n.tr("已过期")][state] ?? state
}

func interactionDraftKey(host: HostPairing?, sessionId: String?, request: InteractionRequest) -> String {
    let components: [String] = [
        host?.relay.relayUrl ?? "",
        host?.relay.deviceId ?? "",
        host?.hostId ?? "",
        request.runtimeId,
        sessionId ?? "",
        request.extensionId,
        request.requestId,
    ]
    return components.map { "\($0.utf8.count):\($0)" }.joined()
}

/// One reveal timeline for a streamed message (ADR-0051 M04, ADR-0046 §4). Characters start
/// fading in strictly in rendered order: a new batch queues behind the tail that has not started
/// yet, so the end of one batch and the start of the next never animate at once. When the queue
/// would trail the stream by more than `maxDelay`, the spacing compresses (several adjacent
/// characters may start in the same frame) but the order never changes. Each character fades
/// from blur(6) to sharp over `duration`. Offsets are UTF-16 positions in the rendered text.
struct RevealClock: Equatable {
    struct Segment: Equatable {
        let start: Int
        let end: Int
        let time: TimeInterval
        let interval: TimeInterval
        func startTime(_ offset: Int) -> TimeInterval { time + Double(offset - start) * interval }
        var lastStart: TimeInterval { startTime(end - 1) }
    }
    static let duration: TimeInterval = 0.12
    static let stagger: TimeInterval = 0.03
    /// Everything known must have started revealing within this long of its arrival.
    static let maxDelay: TimeInterval = 0.45
    static let blur: CGFloat = 6

    private(set) var known: Int
    private(set) var segments: [Segment] = []
    /// Everything before this offset has settled.
    private(set) var settledBelow: Int

    init(known: Int) {
        self.known = known
        settledBelow = known
    }

    var end: TimeInterval { segments.last.map { $0.lastStart + Self.duration } ?? 0 }

    func isAnimating(at now: TimeInterval) -> Bool { !segments.isEmpty && now < end }

    mutating func observe(length: Int, at now: TimeInterval) {
        while let first = segments.first, first.lastStart + Self.duration <= now {
            settledBelow = first.end
            segments.removeFirst()
        }
        // Rewritten or shortened text settles at once; it never replays.
        if length < known { self = RevealClock(known: length); return }
        guard length > known else { return }
        let count = length - known
        let deadline = now + Self.maxDelay
        let next = segments.last.map { $0.lastStart + $0.interval } ?? now
        let first = min(max(next, now), deadline)
        let interval = count == 1 ? Self.stagger : min(Self.stagger, max(0, (deadline - first) / Double(count - 1)))
        segments.append(Segment(start: known, end: length, time: first, interval: interval))
        known = length
    }

    /// 0 = not shown yet, 1 = settled. Characters past `known` stay hidden until observed.
    func progress(_ offset: Int, at now: TimeInterval) -> Double {
        if offset < settledBelow { return 1 }
        if offset >= known { return 0 }
        guard let segment = segments.last(where: { $0.start <= offset }) else { return 1 }
        return min(max((now - segment.startTime(offset)) / Self.duration, 0), 1)
    }
}

/// One rendered Markdown row and where its text starts within the whole message.
struct MarkdownRow: Identifiable {
    enum Kind {
        case spacer, divider
        case text(AttributedString)
        case heading(Int, AttributedString)
        case quote(AttributedString)
        case task(Bool, AttributedString)
        case bullet(Int, AttributedString)
        case image(String, URL)
        case localImage(String, String)
        case table(MarkdownTextSection)
        case code(String, String)
    }
    let id: String
    let kind: Kind
    let base: Int
    let length: Int
}

private func preparedMarkdownImage(_ value: String) -> (String, URL)? {
    guard let close = value.range(of: "]("), value.hasSuffix(")") else { return nil }
    let alt = String(value[value.index(value.startIndex, offsetBy: 2)..<close.lowerBound])
    let target = String(value[close.upperBound..<value.index(before: value.endIndex)]).trimmingCharacters(in: CharacterSet(charactersIn: "<> "))
    guard let url = URL(string: target), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return nil }
    return (alt, url)
}


/// Parsed once on a worker. Rendering reads immutable spans, including table cells.
final class PreparedMarkdownDocument: @unchecked Sendable {
    let rows: [MarkdownRow]
    let length: Int
    let mathHTML: [String: String]
    let mathCost: Int
    init(_ text: String) {
        let math = MathMarkupEngine.shared.protect(text)
        if math?.bypass == true {
            self.rows = [MarkdownRow(id: "math-source-fallback", kind: .text(AttributedString(text)), base: 0, length: text.utf16.count)]
            self.length = text.utf16.count; self.mathHTML = [:]; self.mathCost = 0
            return
        }
        var mathHTML: [String: String] = [:]
        var lastHTML: String?
        var tableCost = 0
        var mathFragments = 0
        func inline(_ text: String) -> AttributedString {
            let normalized = normalizeMarkdownLocalLinksForAttributedString(text)
            let value = (try? AttributedString(markdown: normalized, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
            // MATH-01: the scanner caps renderable formulas at 128; match that bound so later Markdown rows are not left as source.
            lastHTML = mathFragments < 128 ? math.flatMap { MathMarkupEngine.shared.html(value, prepared: $0) } : nil
            if lastHTML != nil { mathFragments += 1 }
            return math?.restore(value) ?? value
        }
        var rows: [MarkdownRow] = []
        var offset = 0
        func add(_ id: String, _ kind: MarkdownRow.Kind, _ length: Int) {
            rows.append(MarkdownRow(id: id, kind: kind, base: offset, length: length))
            if let html = lastHTML { mathHTML[id] = html }
            lastHTML = nil
            offset += length
        }
        func count(_ value: AttributedString) -> Int { String(value.characters).utf16.count }
        for block in markdownBlocks(math?.text ?? text) {
            if case .code(let language) = block.kind {
                add("code-\(block.id)", .code(language, block.text), block.text.utf16.count)
                continue
            }
            for section in markdownTextSections(block.text) {
                let id = "text-\(block.id)-\(section.id)"
                if section.kind == .table {
                    var table = section
                    table.inlineRows = section.rows.map { row in
                        var html: [String?] = []
                        let values = row.map { cell in
                            let value = inline(cell)
                            html.append(lastHTML)
                            tableCost += lastHTML?.utf16.count ?? 0
                            return value
                        }
                        table.mathRows.append(html)
                        return values
                    }
                    lastHTML = nil
                    add(id, .table(table), 0); continue
                }
                let line = section.text.trimmingCharacters(in: .whitespaces)
                let indent = section.text.prefix(while: { $0 == " " || $0 == "\t" }).count
                let hashes = line.prefix(while: { $0 == "#" }).count
                if line.isEmpty { add(id, .spacer, 0) }
                else if ["---", "***", "___"].contains(line) { add(id, .divider, 0) }
                else if line.hasPrefix("!["), let image = preparedMarkdownImage(line) { add(id, .image(math?.restore(image.0) ?? image.0, image.1), 0) }
                else if (line.hasPrefix("![") || line.lowercased().hasPrefix("<img ")), let local = preparedMarkdownLocalImageTarget(line) {
                    add(id, .localImage(math?.restore(local.alt) ?? local.alt, local.reference), 0)
                }
                else if line.hasPrefix("> ") {
                    let value = inline(String(line.dropFirst(2))); add(id, .quote(value), count(value))
                } else if (1...6).contains(hashes), line.dropFirst(hashes).hasPrefix(" ") {
                    let value = inline(String(line.dropFirst(hashes + 1))); add(id, .heading(hashes, value), count(value))
                } else if line.hasPrefix("- [ ] ") || line.hasPrefix("- [x] ") || line.hasPrefix("- [X] ") {
                    let value = inline(String(line.dropFirst(6))); add(id, .task(!line.hasPrefix("- [ ] "), value), count(value))
                } else if line.hasPrefix("- ") || line.hasPrefix("* ") {
                    let value = inline(String(line.dropFirst(2))); add(id, .bullet(indent, value), count(value) + 1)
                } else {
                    let value = inline(line); add(id, .text(value), count(value))
                }
            }
        }
        self.rows = rows
        self.length = offset
        self.mathHTML = mathHTML
        self.mathCost = tableCost + mathHTML.values.reduce(0) { $0 + $1.utf16.count }
    }
}

/// NSCache admission/lookup never holds a lock while parsing; its cost is bounded by source size.
final class MarkdownDocumentCache: @unchecked Sendable {
    private let store = NSCache<NSString, PreparedMarkdownDocument>()
    init() { store.countLimit = 256; store.totalCostLimit = 4 * 1024 * 1024 }
    func cached(_ text: String) -> PreparedMarkdownDocument? { store.object(forKey: text as NSString) }
    func insert(_ value: PreparedMarkdownDocument, text: String) { store.setObject(value, forKey: text as NSString, cost: text.utf16.count + value.mathCost) }
}

actor MarkdownParsingWorker {
    private let cache: MarkdownDocumentCache
    private let parse: @Sendable (String) -> PreparedMarkdownDocument
    init(cache: MarkdownDocumentCache, parse: @escaping @Sendable (String) -> PreparedMarkdownDocument = { PreparedMarkdownDocument($0) }) {
        self.cache = cache; self.parse = parse
    }
    func resolve(_ text: String) -> PreparedMarkdownDocument {
        if let found = cache.cached(text) { return found }
        let value = parse(text)
        cache.insert(value, text: text)
        return value
    }
}

enum MarkdownDocuments {
    static let cache = MarkdownDocumentCache()
    static let worker = MarkdownParsingWorker(cache: cache)
    static func cached(_ text: String) -> PreparedMarkdownDocument? { cache.cached(text) }
    static func resolve(_ text: String) async -> PreparedMarkdownDocument { await worker.resolve(text) }
    static func warm(_ text: String) {
        guard !text.isEmpty, cache.cached(text) == nil else { return }
        cache.insert(PreparedMarkdownDocument(text), text: text)
    }
}

struct PreparedMarkdownState {
    let text: String
    let document: PreparedMarkdownDocument
}

/// A stream has one parsing job and one latest input. Continuous updates cannot restart a
/// debounce forever or queue every intermediate document behind a slow parser.
@MainActor
final class MarkdownPreparation: ObservableObject {
    @Published private(set) var prepared: PreparedMarkdownState?
    private var pending: String?
    private var streaming = false
    private var task: Task<Void, Never>?
    private let resolve: @Sendable (String) async -> PreparedMarkdownDocument
    private let interval: UInt64

    init(text: String, interval: UInt64 = 60_000_000,
         resolve: @escaping @Sendable (String) async -> PreparedMarkdownDocument = { await MarkdownDocuments.resolve($0) }) {
        self.resolve = resolve; self.interval = interval
        prepared = MarkdownDocuments.cached(text).map { PreparedMarkdownState(text: text, document: $0) }
    }

    func update(_ text: String, streaming: Bool) {
        self.streaming = streaming
        pending = text
        guard task == nil else { return }
        guard prepared?.text != text else { pending = nil; return }
        task = Task { [weak self] in
            while let self, let input = self.pending {
                self.pending = nil
                let document = await self.resolve(input)
                guard !Task.isCancelled else { return }
                self.prepared = PreparedMarkdownState(text: input, document: document)
                if self.pending == input { self.pending = nil }
                if self.streaming {
                    do { try await Task.sleep(nanoseconds: self.interval) } catch { return }
                }
            }
            self?.task = nil
        }
    }

    func cancel() { task?.cancel(); task = nil; pending = nil }
    func waitForPending() async { await task?.value }
}

/// The UI submits immutable snapshots; one owner coalesces snapshots without dropping events.
actor ChatTranscriptWorker {
    private let prepareToolText: @Sendable (ChatContent, ChatMessage?) -> PreparedChatToolText
    private var identity: String?
    private var previousRows: [ChatRow] = []
    private var changeEntries: [String] = []
    private var changeTurns: [String] = []
    private var publishedMessages: [ChatMessage] = []
    private var messageToken = UUID()
    private var previousInput: ChatPublicationInput?
    private var previousTranscript: ChatTranscript?
    init(prepareToolText: @escaping @Sendable (ChatContent, ChatMessage?) -> PreparedChatToolText = { PreparedChatToolText(content: $0, result: $1) }) {
        self.prepareToolText = prepareToolText
    }
    func resolve(identity: String, messages: [ChatMessage], timings: [String: SessionTurnTiming], showToolOutput: Bool = true) -> ChatTranscript {
        previousInput = nil
        let next = ChatTranscript(messages: messages, turnTimings: timings, previousRows: self.identity == identity ? previousRows : [],
            previous: self.identity == identity ? previousTranscript : nil, showToolOutput: showToolOutput, prepareToolText: prepareToolText)
        warmTailMarkdown(next.rows)
        self.identity = identity; previousRows = next.rows; previousTranscript = next
        return next
    }

    func publish(identity: String, input: ChatPublicationInput) -> ChatPublication {
        let baseMessages = input.showToolOutput ? materializeLiveTools(input.messages, tools: input.tools, liveOrders: input.orders) : input.messages
        let messages = PendingSendOutbox.merge(baseMessages, pending: input.pending)
        let runningTool = input.tools.contains { !["finished", "cancelled"].contains($0.phase) }
        let changed = self.identity != identity || publishedMessages != messages
        if changed {
            publishedMessages = messages; messageToken = UUID()
        }
        let transcript: ChatTranscript
        if !changed, let old = previousInput, let cached = previousTranscript,
           old.showToolOutput == input.showToolOutput,
           old.tools.contains(where: { !["finished", "cancelled"].contains($0.phase) }) == runningTool,
           old.timings == input.timings, old.displayIds == input.displayIds, old.aliases == input.aliases,
           old.pending.map(\.messageId) == input.pending.map(\.messageId) {
            transcript = cached
        } else {
            transcript = ChatTranscript(messages: publishedMessages, turnTimings: input.timings,
                previousRows: self.identity == identity ? previousRows : [], displayIds: input.displayIds, aliases: input.aliases,
                previous: self.identity == identity ? previousTranscript : nil,
                excludedQuestions: Set(input.pending.map(\.messageId)),
                showToolOutput: input.showToolOutput, hasRunningTool: runningTool,
                prepareToolText: prepareToolText)
            warmTailMarkdown(transcript.rows)
        }
        previousInput = input; previousTranscript = transcript
        let messageIds = Set(publishedMessages.map(\.messageId))
        var anchors = messageIds
        for (entry, message) in input.displayIds where messageIds.contains(message) { anchors.insert(entry) }
        for (message, entry) in input.aliases where messageIds.contains(message) { anchors.insert(entry) }
        self.identity = identity; previousRows = transcript.rows
        let entries = anchors.sorted(), turns = input.timings.keys.sorted()
        if changeEntries != entries { changeEntries = entries }
        if changeTurns != turns { changeTurns = turns }
        return ChatPublication(messages: publishedMessages, messageToken: messageToken, messageIds: messageIds, transcript: transcript,
            streaming: input.unfinished.intersection(publishedMessages.lazy.filter { $0.role == "assistant" }.map(\.messageId)),
            changeEntries: changeEntries, changeTurns: changeTurns)
    }

    /// Pre-parses recent assistant Markdown off the main actor so mounted chat rows
    /// settle at their real height immediately instead of expanding after entry.
    private func warmTailMarkdown(_ rows: [ChatRow]) {
        for row in rows.suffix(24) where !row.isUser {
            for message in row.messages {
                for content in message.content where !["thinking", "tool_call", "toolCall", "artifact"].contains(content.type) {
                    if let text = content.text, !text.isEmpty, text.utf16.count <= 32_768 {
                        MarkdownDocuments.warm(text)
                    }
                }
            }
        }
    }
}

struct ChatPublicationInput {
    let messages: [ChatMessage]
    let timings: [String: SessionTurnTiming]
    var tools: [ToolSummary] = []
    var orders: [String: Int64] = [:]
    var pending: [PendingSend] = []
    var unfinished: Set<String> = []
    var displayIds: [String: String] = [:]
    var aliases: [String: String] = [:]
    var requiresPendingMatch = false
    var showToolOutput = true
}

struct ChatPublication {
    let messages: [ChatMessage]
    let messageToken: UUID
    let messageIds: Set<String>
    let transcript: ChatTranscript
    let streaming: Set<String>
    let changeEntries: [String]
    let changeTurns: [String]
}

/// Readiness is captured by the UI owner; title derivation and locale sorting own no UI state.
actor HomeCardWorker {
    private let beforeResolve: (@Sendable () -> Void)?
    private var previous: [HomeRuntimeCard] = []
    private var previousFacts: [HomeRuntimeCard] = []
    private var previousTimes: [Int64] = []
    private let beforeSort: (@Sendable () -> Void)?
    init(beforeResolve: (@Sendable () -> Void)? = nil, beforeSort: (@Sendable () -> Void)? = nil) {
        self.beforeResolve = beforeResolve; self.beforeSort = beforeSort
    }
    func resolve(runtimes: [RuntimeSummary], sessions: [String: SessionSummary],
                 messages: [String: [ChatMessage]], pending: [String: [InteractionRequest]]) -> (cards: [HomeRuntimeCard], fallback: Set<String>, capturedPreviews: [String: String]) {
        beforeResolve?()
        var fallback = Set<String>()
        var capturedPreviews: [String: String] = [:]
        func modifiedAt(_ runtime: RuntimeSummary) -> Int64 {
            runtime.directorySessionId.flatMap { sessions[$0]?.modifiedAt }
                ?? runtime.sessionId.flatMap { sessions[$0]?.modifiedAt }
                ?? 0
        }
        let cards = runtimes.map { runtime in
            let catalogId = runtime.directorySessionId ?? runtime.sessionId
            let session = catalogId.flatMap { sessions[$0] } ?? runtime.sessionId.flatMap { sessions[$0] }
            let hasCachedTitle = !(session?.cachedDisplayName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            let noAuthoritativeMeta = [runtime.sessionName, session?.name, session?.firstMessage].allSatisfy {
                $0?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true
            }
            let runtimeMessages = messages[runtime.runtimeId] ?? []
            if !hasCachedTitle && noAuthoritativeMeta {
                fallback.insert(runtime.runtimeId)
                let targetId = session?.sessionId ?? catalogId
                if let targetId, !targetId.isEmpty {
                    for message in runtimeMessages where message.role == "user" {
                        if let preview = sessionMessagePreview(message.content.filter { $0.type == "text" }.compactMap(\.text).joined(separator: "\n")) {
                            capturedPreviews[targetId] = preview
                            if let wireId = runtime.sessionId, wireId != targetId, sessions[wireId] != nil {
                                capturedPreviews[wireId] = preview
                            }
                            break
                        }
                    }
                }
            }
            return HomeRuntimeCard(runtime: runtime,
                title: sessionTitle(runtime: runtime, session: session, messages: runtimeMessages),
                agentKind: runtime.agentKind ?? session?.agentKind ?? "",
                hasPendingInteraction: !(pending[runtime.runtimeId] ?? []).isEmpty)
        }
        let times = cards.map { modifiedAt($0.runtime) }
        if cards == previousFacts, times == previousTimes { return (previous, fallback, capturedPreviews) }
        previousFacts = cards; previousTimes = times
        beforeSort?()
        let sorted = cards.sorted { lhs, rhs in
            let left = modifiedAt(lhs.runtime)
            let right = modifiedAt(rhs.runtime)
            if left != right { return left > right }
            let order = lhs.title.localizedStandardCompare(rhs.title)
            return order == .orderedSame ? lhs.id < rhs.id : order == .orderedAscending
        }
        if previous != sorted { previous = sorted }
        return (previous, fallback, capturedPreviews)
    }
}


/// These publishers are scoped to a surface; message publications remain on OrbisStore.
@MainActor
final class ScreenPublication: ObservableObject {
    private(set) var revision = 0
    func invalidate() { revision &+= 1; objectWillChange.send() }
}

/// Immutable catalog facts, shared across filters and unchanged assistant chunks.
final class SessionDirectoryCatalog {
    let revision = UUID()
    let sessions: [SessionSummary]
    let titles: [String: String]
    let runtimeBySession: [String: RuntimeSummary]
    init(sessions: [SessionSummary] = [], titles: [String: String] = [:], runtimeBySession: [String: RuntimeSummary] = [:]) {
        self.sessions = sessions; self.titles = titles; self.runtimeBySession = runtimeBySession
    }
}

actor SessionDirectoryCatalogWorker {
    private let beforeRows: (@Sendable () -> Void)?
    private var previous: SessionDirectoryCatalog?
    private var source: [SessionSummary] = []
    private var overrides: [String: Bool] = [:]
    private var runtimeTitles: [String: String] = [:]
    private var sessionIndex: [String: SessionSummary] = [:]
    init(beforeRows: (@Sendable () -> Void)? = nil) { self.beforeRows = beforeRows }

    func resolve(sessions: [SessionSummary], runtimes: [RuntimeSummary], messages: [String: [ChatMessage]],
                 archived: [String: Bool], kimiCodeSupported: Bool = false, kimiCodeDesktopSupported: Bool = false, unifiedCodex: Bool = false) -> SessionDirectoryCatalog {
        let normalized = sessions.map { $0.withInferredAgentKind() }
        let shadowIndex = buildUnifiedCodexShadowIndex(normalized)
        let onlineDirectoryIds = Set(runtimes.compactMap { unifiedCodex ? $0.directorySessionId : $0.sessionId })
        let supersededWireIds = Set(runtimes.compactMap { rt -> String? in
            guard let catalogId = rt.codexCatalogId, let wireId = rt.sessionId, wireId != catalogId else { return nil }
            return wireId
        })
        let sessions = normalized.filter { row in
            guard supportsKimiCode(kind: row.agentKind, id: row.sessionId, web: kimiCodeSupported, desktop: kimiCodeDesktopSupported) else { return false }
            if supersededWireIds.contains(row.sessionId) && row.isUnverifiedRuntimeStub { return false }
            if isPhantomCodexStub(row, shadowIndex: shadowIndex, onlineDirectoryIds: onlineDirectoryIds) { return false }
            if ["codex", "codexDesktop"].contains(row.agentKind ?? "") || row.sessionId.hasPrefix("codex-history:") {
                return row.sessionId.hasPrefix("codex-history:") == unifiedCodex
            }
            return true
        }
        let admittedRuntimes = runtimes.filter { runtime in
            guard let dirId = unifiedCodex ? runtime.directorySessionId : runtime.sessionId else { return false }
            let runtimeKind = runtime.agentKind ?? AgentCatalog.runtimeAgentKind(runtime.runtimeId)
            if ["codex", "codexDesktop"].contains(runtimeKind ?? "") || dirId.hasPrefix("codex-history:") {
                return dirId.hasPrefix("codex-history:") == unifiedCodex
            }
            return true
        }
        let bySession = Dictionary(admittedRuntimes.compactMap { runtime in (unifiedCodex ? runtime.directorySessionId : runtime.sessionId).map { ($0, runtime) } },
                                   uniquingKeysWith: { first, _ in first })
        let sameSessions = source == sessions
        if !sameSessions { sessionIndex = Dictionary(sessions.map { ($0.sessionId, $0) }, uniquingKeysWith: { first, _ in first }) }
        let titles = bySession.mapValues { runtime in
            sessionTitle(runtime: runtime, session: runtime.directorySessionId.flatMap { sessionIndex[$0] }, messages: messages[runtime.runtimeId] ?? [])
        }
        if let previous, sameSessions, overrides == archived, runtimeTitles == titles,
           previous.runtimeBySession == bySession { return previous }
        beforeRows?()
        let visible = sessions.map { session -> SessionSummary in
            guard let value = archived[session.sessionId] else { return session }
            var copy = session; copy.archived = value; return copy
        }
        let allTitles = Dictionary(visible.map { ($0.sessionId, titles[$0.sessionId] ?? sessionTitle(runtime: nil, session: $0)) },
                                   uniquingKeysWith: { first, _ in first })
        source = sessions; overrides = archived; runtimeTitles = titles
        let result = SessionDirectoryCatalog(sessions: visible, titles: allTitles, runtimeBySession: bySession)
        previous = result; return result
    }
}

struct SessionDirectoryFilter: Hashable {
    let hostId: String?
    let catalogRevision: UUID
    let query: String
    let kind: String?
    let archived: Bool
    let provider: String
    let currentProvider: String?
    let language: String
    var queryRevision: UUID? = nil
    var enabledAgentKinds: Set<String>? = nil
    func sameView(as other: Self) -> Bool {
        hostId == other.hostId && query == other.query && kind == other.kind && archived == other.archived &&
            provider == other.provider && currentProvider == other.currentProvider && language == other.language && enabledAgentKinds == other.enabledAgentKinds
    }
}

final class SessionDirectoryProjection {
    let filter: SessionDirectoryFilter
    let directories: [SessionDirectory]
    let options: [SessionProviderOption]
    let provider: String
    let sessions: [SessionSummary]
    let keys: [String]
    let activity: [String: Int64]
    init(filter: SessionDirectoryFilter, directories: [SessionDirectory], options: [SessionProviderOption], provider: String) {
        self.filter = filter; self.directories = directories; self.options = options; self.provider = provider
        sessions = directories.flatMap(\.sessions)
        keys = directories.flatMap { ["directory:" + $0.path] + $0.sessions.map { "session:" + $0.sessionId } }
        var activity: [String: Int64] = [:]
        for directory in directories {
            activity["directory:" + directory.path] = directory.modifiedAt
            for session in directory.sessions { activity["session:" + session.sessionId] = session.modifiedAt }
        }
        self.activity = activity
    }
}

actor SessionDirectoryWorker {
    private let beforeResolve: (@Sendable () -> Void)?
    private var previous: SessionDirectoryProjection?
    init(beforeResolve: (@Sendable () -> Void)? = nil) { self.beforeResolve = beforeResolve }
    func resolve(catalog: SessionDirectoryCatalog, filter: SessionDirectoryFilter, knownProviders: [String] = [], hasUnknown: Bool = false) -> SessionDirectoryProjection {
        if let previous, previous.filter == filter { return previous }
        beforeResolve?()
        let admitted = catalog.sessions.filter { session in
            let effectiveKind = session.agentKind ?? inferredCatalogAgentKind(session.sessionId) ?? "pi"
            return filter.enabledAgentKinds?.contains(effectiveKind) != false
        }
        let options = sessionProviderOptions(admitted, kind: filter.kind ?? "codex", current: filter.currentProvider,
            knownProviders: knownProviders, hasUnknown: hasUnknown)
        let provider = options.contains { $0.key == filter.provider } ? filter.provider : "current"
        let visible = filter.kind == "codex" || filter.kind == "codexDesktop" ? admitted.filter {
            matchesSessionProvider($0, filter: provider, current: filter.currentProvider)
        } : admitted
        let directories = sessionDirectories(visible, query: filter.query, kind: filter.kind, archived: filter.archived,
                                             title: { catalog.titles[$0.sessionId] ?? $0.sessionId })
        let result = SessionDirectoryProjection(filter: filter, directories: directories, options: options, provider: provider)
        previous = result; return result
    }
}


/// CHAT-PATH-01: recognizes a just-typed @ at the editor caret and replaces it with a computer path.
enum ComputerPathMention {
    static func appendingReference(_ path: String, to draft: String) -> String {
        let separator = draft.last?.isWhitespace == false ? " " : ""
        return draft + separator + referenceText(path) + " "
    }

    struct Insertion: Equatable {
        let text: String
        let caretUTF16: Int
    }

    static func triggerRange(previous: String, current: String, caretUTF16: Int, markedText: Bool) -> NSRange? {
        guard !markedText else { return nil }
        let old = previous as NSString
        let new = current as NSString
        var prefix = 0
        while prefix < min(old.length, new.length), old.character(at: prefix) == new.character(at: prefix) {
            prefix += 1
        }
        var oldEnd = old.length
        var newEnd = new.length
        while oldEnd > prefix, newEnd > prefix, old.character(at: oldEnd - 1) == new.character(at: newEnd - 1) {
            oldEnd -= 1
            newEnd -= 1
        }
        guard newEnd - prefix == 1, new.character(at: prefix) == 64, caretUTF16 == prefix + 1 else { return nil }
        return NSRange(location: prefix, length: 1)
    }

    static func insertion(path: String, into text: String, replacing range: NSRange) -> Insertion? {
        let source = text as NSString
        guard range.location >= 0, NSMaxRange(range) <= source.length,
              source.substring(with: range) == "@" else { return nil }
        let prefix = source.substring(to: range.location)
        let suffix = source.substring(from: NSMaxRange(range))
        let mention = referenceText(path)
        let leading = prefix.last.map { $0.isWhitespace ? "" : " " } ?? ""
        let trailing = suffix.first.map { $0.isWhitespace ? "" : " " } ?? " "
        let inserted = leading + mention + trailing
        let result = prefix + inserted + suffix
        return Insertion(text: result, caretUTF16: range.location + (leading + mention + trailing).utf16.count)
    }

    static func referenceText(_ path: String) -> String {
        if path.contains(where: \.isWhitespace) || path.contains("\"") {
            return "@\"" + path.replacingOccurrences(of: "\"", with: "\\\"") + "\""
        }
        return "@" + path
    }
}

/// GEMINI-WEB-MCP-01: vendor-neutral @MCP mention candidate resolver & unquoted @<Handle> insertion for Gemini Web.
enum GeminiWebMcpMention {
    struct Candidate: Identifiable, Equatable {
        let handle: String
        let subtitle: String?
        var id: String { handle }
    }

    static func comparisonKey(_ raw: String) -> String {
        let stripped = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^@+", with: "", options: .regularExpression)
        let separated = stripped.replacingOccurrences(of: "[·•\\-_:]+", with: " ", options: .regularExpression)
        return separated.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
    }

    static func defaultComputerHandle(_ hostName: String?) -> String? {
        let cleaned = (hostName ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^@+", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        let rawBody: String
        if let match = cleaned.range(of: "^Orbis\\s*[·•]\\s*", options: [.regularExpression, .caseInsensitive]) {
            rawBody = String(cleaned[match.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            rawBody = cleaned
        }
        if rawBody.range(of: "^Orbis(?:\\s+|$)", options: [.regularExpression, .caseInsensitive]) != nil {
            let collapsed = rawBody.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return collapsed.isEmpty ? nil : collapsed
        }
        let tokens = rawBody
            .replacingOccurrences(of: "[-_]+", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: " ")
            .map(String.init)
            .filter { !$0.isEmpty }
            .map { token -> String in
                if token.range(of: "^[a-z]+$", options: .regularExpression) != nil, let first = token.first {
                    return String(first).uppercased() + token.dropFirst()
                }
                return token
            }
        return tokens.isEmpty ? nil : "Orbis " + tokens.joined(separator: " ")
    }

    static func extractHandleFromCurrentLabel(_ label: String) -> String? {
        if let parenRange = label.range(of: "@(.+)\\)\\s*$", options: .regularExpression) {
            let matched = String(label[parenRange])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let withoutOuterParen = matched.hasSuffix(")") ? String(matched.dropLast()) : matched
            let inner = withoutOuterParen
                .replacingOccurrences(of: "^@+", with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return inner.isEmpty ? nil : inner
        }
        guard let range = label.range(of: "@([^)]+)", options: .regularExpression) else { return nil }
        let inner = String(label[range]).replacingOccurrences(of: "^@+", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return inner.isEmpty ? nil : inner
    }

    static func candidates(
        currentHostName: String?,
        pairedHostNames: [String],
        commands: [SlashCommand],
        permissionManagement: PermissionManagement?
    ) -> [Candidate] {
        var result: [Candidate] = []
        var seen = Set<String>()
        func add(_ raw: String?, subtitle: String?) {
            guard let raw else { return }
            let cleaned = raw
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: "^@+", with: "", options: .regularExpression)
                .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let key = comparisonKey(cleaned)
            guard !cleaned.isEmpty, !key.isEmpty, key != "current", key != "none", key != "all", !seen.contains(key) else { return }
            seen.insert(key)
            result.append(Candidate(handle: cleaned, subtitle: subtitle))
        }

        let mcpCmdOptions = commands.first(where: { $0.name == "mcp" })?.argument?.options ?? []
        let permOptions = permissionManagement?.settings.first(where: { $0.id == "geminiWeb.mcp" })?.options ?? []
        let allOptions = mcpCmdOptions + permOptions

        if let currentOpt = allOptions.first(where: { $0.value == "current" }),
           let extracted = extractHandleFromCurrentLabel(currentOpt.label) {
            add(extracted, subtitle: L10n.tr("当前电脑 MCP"))
        } else {
            add(defaultComputerHandle(currentHostName), subtitle: L10n.tr("当前电脑 MCP"))
        }

        for option in allOptions where option.value != "current" && option.value != "none" {
            if option.value == "all" {
                if let start = option.label.firstIndex(of: "("), let end = option.label.lastIndex(of: ")"), start < end {
                    let inner = option.label[option.label.index(after: start)..<end]
                    for part in inner.split(whereSeparator: { $0 == "," || $0 == "，" || $0 == ";" }) {
                        add(String(part), subtitle: L10n.tr("网页已发现 MCP"))
                    }
                }
                continue
            }
            for part in option.value.split(whereSeparator: { $0 == "," || $0 == "，" || $0 == ";" }) {
                add(String(part), subtitle: L10n.tr("网页已发现 MCP"))
            }
        }

        for hostName in pairedHostNames {
            add(defaultComputerHandle(hostName), subtitle: L10n.tr("已配对电脑 MCP"))
        }

        return result
    }

    static func insertion(handle: String, into text: String, replacing range: NSRange) -> ComputerPathMention.Insertion? {
        let source = text as NSString
        guard range.location >= 0, NSMaxRange(range) <= source.length,
              source.substring(with: range) == "@" else { return nil }
        let cleanHandle = handle
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^@+", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanHandle.isEmpty else { return nil }
        let prefix = source.substring(to: range.location)
        let suffix = source.substring(from: NSMaxRange(range))
        let mention = "@" + cleanHandle
        let leading = prefix.last.map { $0.isWhitespace ? "" : " " } ?? ""
        let trailing = suffix.first.map { $0.isWhitespace ? "" : " " } ?? " "
        let inserted = leading + mention + trailing
        let result = prefix + inserted + suffix
        return ComputerPathMention.Insertion(text: result, caretUTF16: range.location + inserted.utf16.count)
    }

    static func appendingMention(_ handle: String, to draft: String) -> ComputerPathMention.Insertion {
        let cleanHandle = handle
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^@+", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanHandle.isEmpty else {
            return ComputerPathMention.Insertion(text: draft, caretUTF16: draft.utf16.count)
        }
        let separator = draft.last?.isWhitespace == false ? " " : ""
        let result = draft + separator + "@" + cleanHandle + " "
        return ComputerPathMention.Insertion(text: result, caretUTF16: result.utf16.count)
    }
}
