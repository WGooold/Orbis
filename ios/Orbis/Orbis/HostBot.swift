import Foundation

let hostBotFeature = "host.bot.v1"

func readyAdmitsHostBot(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostBotFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostBotFeature)
}

struct BotDispatchItemUi: Equatable, Identifiable {
    let id: String
    let title: String
    let repoPath: String
    let cwd: String
    let branch: String?
    let agentKind: String
    let sessionId: String?
    let runtimeId: String?
    let status: String
    let summary: String?
    let pendingPrompt: String?
    let createdAt: Int64
    let updatedAt: Int64
}

struct HostBotSnapshotUi: Equatable {
    let revision: Int
    let enabled: Bool
    var allowApprovalDelegation: Bool = false
    var autoTidyUp: Bool = true
    var lookAroundEnabled: Bool = false
    var lookAroundIntervalMinutes: Int = 120
    let name: String
    let agentKind: String?
    let availableAgents: [String]
    let spawnMode: String
    let homeDir: String
    let worktreeRoot: String?
    let sessionId: String?
    let runtimeId: String?
    let status: String
    let soul: String
    let memory: String
    let runningCount: Int
    let needsYouCount: Int
    let items: [BotDispatchItemUi]
    var managedRuntimeIds: Set<String> = []
    var managedSessionIds: Set<String> = []
}

struct HostBotActivatedUi: Equatable {
    let agentKind: String
    let sessionId: String?
    let runtimeId: String?
}

private func asInt64Bot(_ v: Any?) -> Int64? {
    if let i = v as? Int64 { return i }
    if let i = v as? Int { return Int64(i) }
    if let n = v as? NSNumber { return n.int64Value }
    return nil
}

func parseHostBotSnapshot(_ raw: [String: Any]) -> HostBotSnapshotUi? {
    guard let revision = asInt64Bot(raw["revision"]).map(Int.init),
          let enabled = raw["enabled"] as? Bool,
          let name = raw["name"] as? String,
          let spawnMode = raw["spawnMode"] as? String,
          let homeDir = raw["homeDir"] as? String,
          let status = raw["status"] as? String else { return nil }
    let sessionId = raw["sessionId"] as? String
    let runtimeId = raw["runtimeId"] as? String
    let items: [BotDispatchItemUi] = (raw["items"] as? [[String: Any]] ?? []).compactMap { row in
        guard let id = row["id"] as? String, let title = row["title"] as? String,
              let repoPath = row["repoPath"] as? String, let cwd = row["cwd"] as? String,
              let agentKind = row["agentKind"] as? String, let st = row["status"] as? String else { return nil }
        return BotDispatchItemUi(
            id: id, title: title, repoPath: repoPath, cwd: cwd, branch: row["branch"] as? String,
            agentKind: agentKind, sessionId: row["sessionId"] as? String, runtimeId: row["runtimeId"] as? String,
            status: st, summary: row["summary"] as? String, pendingPrompt: row["pendingPrompt"] as? String,
            createdAt: asInt64Bot(row["createdAt"]) ?? 0, updatedAt: asInt64Bot(row["updatedAt"]) ?? 0
        )
    }
    var managedRuntimes = Set((raw["managedRuntimeIds"] as? [String] ?? []).filter { !$0.isEmpty })
    if let runtimeId, !runtimeId.isEmpty { managedRuntimes.insert(runtimeId) }
    for item in items {
        if let rid = item.runtimeId, !rid.isEmpty { managedRuntimes.insert(rid) }
    }
    var managedSessions = Set((raw["managedSessionIds"] as? [String] ?? []).filter { !$0.isEmpty })
    if let sessionId, !sessionId.isEmpty { managedSessions.insert(sessionId) }
    for item in items {
        if let sid = item.sessionId, !sid.isEmpty { managedSessions.insert(sid) }
    }
    return HostBotSnapshotUi(
        revision: revision, enabled: enabled, allowApprovalDelegation: raw["allowApprovalDelegation"] as? Bool ?? false, autoTidyUp: raw["autoTidyUp"] as? Bool ?? true, lookAroundEnabled: raw["lookAroundEnabled"] as? Bool ?? false, lookAroundIntervalMinutes: asInt64Bot(raw["lookAroundIntervalMinutes"]).map(Int.init) ?? 120, name: name, agentKind: raw["agentKind"] as? String,
        availableAgents: raw["availableAgents"] as? [String] ?? [], spawnMode: spawnMode, homeDir: homeDir,
        worktreeRoot: raw["worktreeRoot"] as? String, sessionId: sessionId,
        runtimeId: runtimeId, status: status, soul: raw["soul"] as? String ?? "",
        memory: raw["memory"] as? String ?? "",
        runningCount: asInt64Bot(raw["runningCount"]).map(Int.init) ?? 0,
        needsYouCount: asInt64Bot(raw["needsYouCount"]).map(Int.init) ?? 0, items: items,
        managedRuntimeIds: managedRuntimes, managedSessionIds: managedSessions
    )
}

func isBotHomePath(_ path: String?, homeDir: String?) -> Bool {
    let separators = CharacterSet(charactersIn: "/\\")
    let normHome = (homeDir ?? "").trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: separators)
    guard !normHome.isEmpty else { return false }
    let normPath = (path ?? "").trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: separators)
    guard !normPath.isEmpty else { return false }
    return normPath == normHome || normPath.hasPrefix(normHome + "/") || normPath.hasPrefix(normHome + "\\")
}

private func hasAuthoritativeBotIdentity(_ snapshot: HostBotSnapshotUi) -> Bool {
    !(snapshot.runtimeId ?? "").isEmpty || !(snapshot.sessionId ?? "").isEmpty ||
        !snapshot.managedRuntimeIds.isEmpty || !snapshot.managedSessionIds.isEmpty
}

func isBotMainRuntime(_ runtime: RuntimeSummary, snapshot: HostBotSnapshotUi?) -> Bool {
    guard let snapshot, snapshot.enabled else { return false }
    if let rid = snapshot.runtimeId, !rid.isEmpty, runtime.runtimeId == rid { return true }
    if let sid = snapshot.sessionId, !sid.isEmpty, runtime.sessionId == sid { return true }
    if !hasAuthoritativeBotIdentity(snapshot),
       (snapshot.agentKind == nil || runtime.agentKind == snapshot.agentKind),
       isBotHomePath(runtime.cwd, homeDir: snapshot.homeDir) { return true }
    return false
}

func isBotOwnedRuntime(_ runtime: RuntimeSummary, snapshot: HostBotSnapshotUi?) -> Bool {
    guard let snapshot else { return false }
    if runtime.runtimeId == snapshot.runtimeId || snapshot.managedRuntimeIds.contains(runtime.runtimeId) { return true }
    if let sid = runtime.sessionId, !sid.isEmpty, (sid == snapshot.sessionId || snapshot.managedSessionIds.contains(sid)) { return true }
    if let dirSid = runtime.directorySessionId, !dirSid.isEmpty, (dirSid == snapshot.sessionId || snapshot.managedSessionIds.contains(dirSid)) { return true }
    if snapshot.items.contains(where: { item in
        item.runtimeId == runtime.runtimeId ||
            (runtime.sessionId != nil && item.sessionId == runtime.sessionId) ||
            (runtime.directorySessionId != nil && item.sessionId == runtime.directorySessionId)
    }) { return true }
    return !hasAuthoritativeBotIdentity(snapshot) &&
        (snapshot.agentKind == nil || runtime.agentKind == snapshot.agentKind) &&
        isBotHomePath(runtime.cwd, homeDir: snapshot.homeDir)
}

func isBotOwnedSession(sessionId: String?, cwd: String?, snapshot: HostBotSnapshotUi?) -> Bool {
    guard let snapshot else { return false }
    if let sessionId, !sessionId.isEmpty {
        if sessionId == snapshot.sessionId || snapshot.managedSessionIds.contains(sessionId) { return true }
        let prefix = "codex-history:"
        if sessionId.hasPrefix(prefix) {
            let tail = String(sessionId.dropFirst(prefix.count))
            if tail == snapshot.sessionId || snapshot.managedSessionIds.contains(tail) { return true }
            if snapshot.items.contains(where: { $0.sessionId == tail }) { return true }
        }
        if snapshot.items.contains(where: { $0.sessionId == sessionId }) { return true }
    }
    return !hasAuthoritativeBotIdentity(snapshot) && isBotHomePath(cwd, homeDir: snapshot.homeDir)
}

func botTabBadgeTone(_ snapshot: HostBotSnapshotUi?) -> String? {
    guard let snapshot, snapshot.enabled else { return nil }
    if snapshot.needsYouCount > 0 || snapshot.status == "needs_you" { return "warning" }
    if snapshot.runningCount > 0 || snapshot.status == "running" { return "running" }
    return nil
}

func parseHostBotActivated(_ raw: [String: Any]?) -> HostBotActivatedUi? {
    guard let raw, let agentKind = raw["agentKind"] as? String else { return nil }
    return HostBotActivatedUi(agentKind: agentKind, sessionId: raw["sessionId"] as? String, runtimeId: raw["runtimeId"] as? String)
}
func buildHostBotReadMessage(protocolVersion: Int, requestId: String) -> [String: Any] {
    ["type": "host.bot.read", "protocolVersion": protocolVersion, "requestId": requestId]
}
func buildHostBotOpenMessage(protocolVersion: Int, requestId: String, prompt: String? = nil) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.open", "protocolVersion": protocolVersion, "requestId": requestId]
    if let prompt, !prompt.isEmpty { m["prompt"] = prompt }
    return m
}
func buildHostBotConfigureMessage(
    protocolVersion: Int, requestId: String, expectedRevision: Int,
    agentKind: String? = nil, soul: String? = nil, memory: String? = nil,
    allowApprovalDelegation: Bool? = nil,
    autoTidyUp: Bool? = nil,
    lookAroundEnabled: Bool? = nil,
    lookAroundIntervalMinutes: Int? = nil
) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.configure", "protocolVersion": protocolVersion, "requestId": requestId, "expectedRevision": expectedRevision]
    if let agentKind { m["agentKind"] = agentKind }
    if let soul { m["soul"] = soul }
    if let memory { m["memory"] = memory }
    if let allowApprovalDelegation { m["allowApprovalDelegation"] = allowApprovalDelegation }
    if let autoTidyUp { m["autoTidyUp"] = autoTidyUp }
    if let lookAroundEnabled { m["lookAroundEnabled"] = lookAroundEnabled }
    if let lookAroundIntervalMinutes { m["lookAroundIntervalMinutes"] = lookAroundIntervalMinutes }
    return m
}
func buildHostBotResetMessage(protocolVersion: Int, requestId: String) -> [String: Any] {
    ["type": "host.bot.reset", "protocolVersion": protocolVersion, "requestId": requestId]
}
func buildHostBotDismissMessage(protocolVersion: Int, requestId: String, itemId: String? = nil, clearCompleted: Bool? = nil) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.item.dismiss", "protocolVersion": protocolVersion, "requestId": requestId]
    if let itemId, !itemId.isEmpty { m["itemId"] = itemId }
    if let clearCompleted { m["clearCompleted"] = clearCompleted }
    return m
}
