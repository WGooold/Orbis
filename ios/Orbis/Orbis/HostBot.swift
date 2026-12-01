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
    return HostBotSnapshotUi(
        revision: revision, enabled: enabled, allowApprovalDelegation: raw["allowApprovalDelegation"] as? Bool ?? false, name: name, agentKind: raw["agentKind"] as? String,
        availableAgents: raw["availableAgents"] as? [String] ?? [], spawnMode: spawnMode, homeDir: homeDir,
        worktreeRoot: raw["worktreeRoot"] as? String, sessionId: raw["sessionId"] as? String,
        runtimeId: raw["runtimeId"] as? String, status: status, soul: raw["soul"] as? String ?? "",
        memory: raw["memory"] as? String ?? "",
        runningCount: asInt64Bot(raw["runningCount"]).map(Int.init) ?? 0,
        needsYouCount: asInt64Bot(raw["needsYouCount"]).map(Int.init) ?? 0, items: items
    )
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
    allowApprovalDelegation: Bool? = nil
) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.configure", "protocolVersion": protocolVersion, "requestId": requestId, "expectedRevision": expectedRevision]
    if let agentKind { m["agentKind"] = agentKind }
    if let soul { m["soul"] = soul }
    if let memory { m["memory"] = memory }
    if let allowApprovalDelegation { m["allowApprovalDelegation"] = allowApprovalDelegation }
    return m
}
func buildHostBotResetMessage(protocolVersion: Int, requestId: String) -> [String: Any] {
    ["type": "host.bot.reset", "protocolVersion": protocolVersion, "requestId": requestId]
}
func buildHostBotDismissMessage(protocolVersion: Int, requestId: String, clearCompleted: Bool = true) -> [String: Any] {
    ["type": "host.bot.item.dismiss", "protocolVersion": protocolVersion, "requestId": requestId, "clearCompleted": clearCompleted]
}
