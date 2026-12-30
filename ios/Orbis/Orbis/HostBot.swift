import Foundation
import Observation

let hostBotFeature = "host.bot.v2"
let hostBotDispatchPoolFeature = "host.bot.dispatch-pool.v1"
let hostBotConnectorsFeature = "host.bot.connectors.v1"
let hostBotSchedulesFeature = "host.bot.schedules.v1"

enum OrbisAppMode: String, CaseIterable, Equatable, Sendable {
    case bot
    case classic

    static let storageKey = "orbis.appMode"
    static let defaultMode: OrbisAppMode = .classic
}

/// PERF-12: avoids `@AppStorage` on mounted SwiftUI views so unrelated `UserDefaults` writes never trigger view rebuilds.
@Observable final class OrbisAppModePreference {
    static let shared = OrbisAppModePreference()
    @ObservationIgnored private var defaults: UserDefaults = .standard
    private(set) var mode: OrbisAppMode

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.mode = OrbisAppMode(rawValue: defaults.string(forKey: OrbisAppMode.storageKey) ?? "") ?? OrbisAppMode.defaultMode
    }

    func select(_ next: OrbisAppMode) {
        guard mode != next else { return }
        mode = next
        defaults.set(next.rawValue, forKey: OrbisAppMode.storageKey)
    }

    func reload() {
        let loaded = OrbisAppMode(rawValue: defaults.string(forKey: OrbisAppMode.storageKey) ?? "") ?? OrbisAppMode.defaultMode
        if mode != loaded { mode = loaded }
    }
}

func resolveEffectiveBotMode(
    storedMode: String?,
    supportsHostBot: Bool,
    botSnapshot: HostBotSnapshotUi?,
    capabilitiesKnown: Bool = true,
    lastConfirmedBotAvailability: Bool? = nil
) -> Bool {
    let mode = OrbisAppMode(rawValue: storedMode ?? "") ?? OrbisAppMode.defaultMode
    guard mode == .bot else { return false }
    // A reconnect invalidates permissions, not the visible destination. A positive
    // directory still needs a snapshot before it can undo a confirmed fallback.
    if !capabilitiesKnown { return lastConfirmedBotAvailability ?? (botSnapshot?.enabled != false) }
    guard supportsHostBot else { return false }
    return botSnapshot?.enabled ?? lastConfirmedBotAvailability ?? true
}

/// Launch routing depends only on local persisted state so offline/slow hosts
/// never trap the app behind a full-screen blocker. Only an unconfirmed local
/// pairing inventory (e.g. locked Keychain) holds `.loading`.
enum AppStartupDestination: Equatable { case loading, pairing, classic, bot }

func resolveAppStartupDestination(
    paired: Bool?, mode: OrbisAppMode, capabilitiesKnown: Bool = false, supportsHostBot: Bool = false,
    botSnapshot: HostBotSnapshotUi? = nil, botContentReady: Bool = false
) -> AppStartupDestination {
    guard let paired else { return .loading }
    guard paired else { return .pairing }
    guard mode == .bot else { return .classic }
    if capabilitiesKnown && (!supportsHostBot || botSnapshot?.enabled == false) { return .classic }
    return .bot
}

/// A non-empty local page is useful immediately. An empty projection is authoritative
/// only after the source confirmed it and there is no message still awaiting layout.
func botFirstPageReady(hasRows: Bool, hasUnprojectedContent: Bool, confirmed: Bool, failed: Bool) -> Bool {
    hasRows || failed || (confirmed && !hasUnprojectedContent)
}

enum BotChatPresentationPhase: Equatable {
    case activeChat
    case disconnected
    case loading
    case error
    case coldEmpty
}

/// Prevents the Bot page from flashing the default welcome/cold shell while
/// connecting, fetching the initial snapshot, waking an existing session, or
/// binding the active Bot runtime to ChatView. Surfaces `.disconnected` directly
/// when the host is offline or unreachable instead of spinning indefinitely.
func resolveBotChatPresentationPhase(
    hasReadyChat: Bool,
    hasActiveRuntime: Bool,
    connected: Bool,
    supportsHostBot: Bool,
    botSnapshot: HostBotSnapshotUi?,
    botBusy: Bool,
    botError: String?,
    disconnected: Bool = false
) -> BotChatPresentationPhase {
    if hasReadyChat { return .activeChat }
    if disconnected && !connected { return .disconnected }
    if hasActiveRuntime { return .loading }
    if botBusy { return .loading }
    if let err = botError, !err.isEmpty { return .error }
    guard connected, supportsHostBot, let botSnapshot, botSnapshot.enabled else { return .loading }
    if botSnapshot.sessionId?.isEmpty == false || botSnapshot.runtimeId?.isEmpty == false { return .loading }
    return .coldEmpty
}

func readyAdmitsHostBot(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostBotFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostBotFeature)
}

func readyAdmitsHostBotDispatchPool(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostBotDispatchPoolFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostBotDispatchPoolFeature)
}

func readyAdmitsHostBotConnectors(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostBotConnectorsFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostBotConnectorsFeature)
}

struct BotConnectorSummaryUi: Equatable, Identifiable {
    let id: String
    let kind: String
    let label: String
    let enabled: Bool
    let status: String
    let lastError: String?
    let updatedAt: Int64
    let config: [String: AnyHashable]
    let whoCanAsk: [String]
    let ownerIds: [String]
    let allowedChatIds: [String]
    let nonOwnerDecisionMode: String
    let howToAsk: String?
    let configuredSecretKeys: [String]
    let hasSecret: Bool

    var emailCredentialKey: String { config["authMethod"] as? String == "xoauth2" ? "oauthAccessToken" : "password" }
    var emailPreset: String? { config["preset"] as? String }
    var emailAddress: String? { config["address"] as? String }
    var allowDirectSend: Bool { config["allowDirectSend"] as? Bool ?? false }
    var account: String? {
        ["address", "appId", "botId", "clientId", "botUserId", "hookTokenId"]
            .compactMap { config[$0] as? String }.first { !$0.isEmpty }
    }
    var access: [String: Any] {
        ["ownerIds": ownerIds, "whoCanAsk": whoCanAsk, "allowedChatIds": allowedChatIds,
         "nonOwnerDecisionMode": nonOwnerDecisionMode]
    }
}

// Both editor actions validate the same draft before projecting a test or upsert message.
struct BotConnectorDraft {
    let existing: BotConnectorSummaryUi?
    let kind: String
    let draftRevision: Int
    let label: String
    let enabled: Bool
    let values: [String: String]
    let flags: [String: Bool]
    let secrets: [String: String]

    private func ids(_ key: String) -> [String] {
        var seen = Set<String>()
        return (values[key] ?? "").components(separatedBy: CharacterSet(charactersIn: ",，\n"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    func buildPayload(error: inout String?) -> [String: Any]? {
        error = nil
        // Retain advanced public options (e.g. TLS / OAuth); never copy secrets from a snapshot.
        var config: [String: Any] = existing?.config.mapValues { $0.base } ?? [:]
        config["kind"] = kind
        var patch: [String: String] = [:]
        func strings(_ keys: String...) {
            for key in keys {
                let text = (values[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                config[key] = text.isEmpty ? nil : text
            }
        }
        func secret(_ key: String) -> Bool {
            let text = (secrets[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { patch[key] = text }
            return !text.isEmpty || existing != nil
        }
        switch kind {
        case "feishu":
            strings("appId", "domain")
            guard config["appId"] != nil else { error = L10n.tr("App ID 不能为空"); return nil }
            guard secret("appSecret") else { error = L10n.tr("App Secret 不能为空"); return nil }
            config["requireGroupMention"] = flags["requireGroupMention"]
        case "wecom":
            strings("botId", "wsUrl", "welcomeText")
            guard config["botId"] != nil else { error = L10n.tr("Bot ID 不能为空"); return nil }
            guard secret("botSecret") else { error = L10n.tr("Bot Secret 不能为空"); return nil }
            config["requireGroupMention"] = flags["requireGroupMention"]
        case "dingtalk":
            strings("clientId", "robotCode")
            guard config["clientId"] != nil else { error = L10n.tr("Client ID 不能为空"); return nil }
            guard secret("clientSecret") else { error = L10n.tr("Client Secret 不能为空"); return nil }
            config["requireGroupMention"] = flags["requireGroupMention"]
        case "email":
            strings("address", "preset", "username", "imapHost", "smtpHost", "mailbox", "draftsMailbox")
            guard let address = config["address"] as? String, (3...256).contains(address.utf16.count),
                  !address.contains(where: { $0.isWhitespace }),
                  address.components(separatedBy: "@").count == 2, !address.hasPrefix("@"), !address.hasSuffix("@") else {
                error = L10n.tr("请填写有效邮箱地址"); return nil
            }
            guard secret(existing?.emailCredentialKey ?? "password") else { error = L10n.tr("请填写授权码或密码"); return nil }
            for key in ["imapPort", "smtpPort", "pollIntervalMinutes"] {
                guard let raw = values[key], !raw.isEmpty else { config[key] = nil; continue }
                guard let number = Int(raw), (1...(key == "pollIntervalMinutes" ? 1440 : 65535)).contains(number) else {
                    error = L10n.tr("请检查端口与轮询间隔"); return nil
                }
                config[key] = number
            }
            let senders = ids("allowedSenders")
            guard senders.count <= 128, senders.allSatisfy({ $0.utf16.count <= 256 }) else {
                error = L10n.tr("发件人白名单超限"); return nil
            }
            config["allowedSenders"] = senders
            config["allowDirectSend"] = flags["allowDirectSend"]
            config["triggerOnUnread"] = flags["triggerOnUnread"]
        case "slack":
            guard secret("appToken"), secret("botToken") else { error = L10n.tr("请填写 App Token 与 Bot Token"); return nil }
            config["requireChannelMention"] = flags["requireChannelMention"]
        case "webhook":
            strings("hookTokenId", "signatureHeader", "eventSummaryHint")
            config["requireSignature"] = flags["requireSignature"]
            if flags["rotateSigningSecret"] != true { _ = secret("signingSecret") }
        default: return nil
        }
        // Zod string limits are UTF-16 code units, not extended grapheme clusters.
        let limits = ["appId": 128, "botId": 128, "clientId": 128, "botOpenId": 128, "robotCode": 128,
                      "hookTokenId": 128, "signatureHeader": 128, "displayName": 128, "mailbox": 128, "draftsMailbox": 128,
                      "username": 256, "imapHost": 256, "smtpHost": 256, "botUserId": 64, "apiBaseUrl": 512,
                      "wsUrl": 512, "eventSummaryHint": 512, "welcomeText": 1024]
        for (key, limit) in limits where ((config[key] as? String)?.utf16.count ?? 0) > limit {
            error = L10n.tr("渠道配置超出限制"); return nil
        }
        if let window = config["replayWindowSeconds"] as? Int, !(10...86400).contains(window) {
            error = L10n.tr("渠道配置超出限制"); return nil
        }
        for (key, value) in patch where value.utf16.count > (key == "oauthAccessToken" ? 4096 : 512) {
            error = L10n.tr("凭证过长"); return nil
        }
        var access: [String: Any] = ["nonOwnerDecisionMode": values["nonOwnerDecisionMode"] ?? "manual"]
        for (key, limit) in [("ownerIds", 32), ("whoCanAsk", 256), ("allowedChatIds", 128)] {
            let entries = ids(key)
            guard entries.count <= limit, entries.allSatisfy({ $0.utf16.count <= 160 }) else {
                error = L10n.tr("权限列表超限，请检查数量与 ID 长度"); return nil
            }
            access[key] = entries
        }
        var payload: [String: Any] = ["expectedRevision": draftRevision, "enabled": enabled, "config": config, "access": access]
        if let existing { payload["connectorId"] = existing.id }
        let name = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard name.utf16.count <= 128 else { error = L10n.tr("渠道名称最多 128 个字符"); return nil }
        if !name.isEmpty { payload["label"] = name }
        if !patch.isEmpty { payload["secrets"] = patch }
        if existing != nil, kind == "webhook", flags["rotateSigningSecret"] == true { payload["rotateSigningSecret"] = true }
        return payload
    }
}

struct BotConnectorTestResultUi: Equatable {
    let ok: Bool
    let detail: String
    let latencyMs: Int?
}

func readyAdmitsHostBotSchedules(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostBotSchedulesFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostBotSchedulesFeature)
}

struct BotPendingActionOptionUi: Equatable, Identifiable {
    let id: String
    let label: String
    let description: String?
    let tone: String?
}

struct BotPendingActionUi: Equatable {
    let requestId: String
    let kind: String
    let title: String
    let prompt: String
    let commandPreview: String?
    let options: [BotPendingActionOptionUi]
    let allowsFreeform: Bool
    let createdAt: Int64
}

struct BotAsyncDecisionOptionUi: Equatable, Identifiable {
    let id: String
    let label: String
    let description: String?
    let recommended: Bool
    let tone: String?
}

struct BotAsyncDecisionUi: Equatable, Identifiable {
    var id: String { decisionId }
    let decisionId: String
    let title: String
    let prompt: String
    let options: [BotAsyncDecisionOptionUi]
    let selectionMode: String
    let allowCustomInput: Bool
    let defaultHint: String?
    let relatedItemId: String?
    let replaceKey: String?
    let createdAt: Int64
    let updatedAt: Int64
    let expiresAt: Int64?

    var isMultiSelect: Bool { selectionMode == "multi" }
}

struct BotDeskSessionUi: Equatable, Identifiable {
    var id: String { runtimeId }
    let runtimeId: String
    let sessionId: String?
    let agentKind: String
    let title: String
    let cwd: String
    let status: String
    let watched: Bool
    let updatedAt: Int64
}

struct BotDeskWorkspaceUi: Equatable, Identifiable {
    var id: String { repoPath }
    let repoPath: String
    let name: String
    let branch: String?
    let dirtyCount: Int?
    let lastActiveAt: Int64
    let agents: [String]
}

struct BotDeskDigestUi: Equatable {
    let generatedAt: Int64
    let gitReady: Bool
    let externalSessions: [BotDeskSessionUi]
    let recentWorkspaces: [BotDeskWorkspaceUi]
}

struct BotSettledRecordUi: Equatable, Identifiable {
    let id: String
    let origin: String
    let title: String
    let summary: String
    let settledAt: Int64
    let worktreeCleaned: Bool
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
    var origin: String = "dispatched"
    var pipelineGroupId: String? = nil
    var round: Int = 1
    var worktreeCleaned: Bool = false
    var activityLog: [String] = []
    var activitySummary: String? = nil
    var changedFilesCount: Int? = nil
    var diffAdditions: Int? = nil
    var diffDeletions: Int? = nil
    var pendingAction: BotPendingActionUi? = nil
    var orchestrator: String? = nil

    var isWatched: Bool { origin == "watched" }
    var isGeminiMcp: Bool { orchestrator == "gemini_mcp" }

    // Delegation is a presentation hint only. Keep all approvals actionable on the board.
    func needsPersonalDecision(delegating: Bool) -> Bool {
        status == "needs_you" && !(delegating && !isWatched && pendingAction?.kind == "approval" &&
            pendingAction?.options.first?.id != "delegate_mcp_always")
    }
}

struct BotCollabArtifactUi: Equatable, Identifiable {
    let id: String
    let nodeId: String
    let kind: String
    let summary: String
    let files: [String]
    let verdict: String?
    let createdAt: Int64
}

struct BotCollabNodeUi: Equatable, Identifiable {
    var id: String { nodeId }
    let nodeId: String
    let itemId: String?
    let title: String
    let role: String
    let agentKind: String
    let status: String
    let layer: Int
    let dependsOn: [String]
    let joinMode: String
    let branch: String?
    let cwd: String?
    let round: Int
    var activityLog: [String] = []
    let activitySummary: String?
    let summary: String?
    let diffAdditions: Int?
    let diffDeletions: Int?
    let verdict: String?
    var workspaceFrom: String? = nil
    var readOnly: Bool = false
    var reworkTargetNodeId: String? = nil
    var reworkMaxRounds: Int? = nil
    var selectedUpstreamId: String? = nil
    let updatedAt: Int64
}

enum BotFormationPreset: String, CaseIterable, Equatable, Identifiable, Sendable {
    case auto = "auto"
    case review = "review"
    case compare = "compare"
    case decompose = "decompose"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .auto: return "自动"
        case .review: return "写 + 审"
        case .compare: return "双模型比稿"
        case .decompose: return "拆解并行"
        }
    }

    var tagPrefix: String? {
        switch self {
        case .auto: return nil
        case .review: return "[协作：写+审]"
        case .compare: return "[协作：双模型比稿]"
        case .decompose: return "[协作：拆解并行]"
        }
    }

    var subtitle: String {
        switch self {
        case .auto: return "总管按复杂度自行判断"
        case .review: return "一人编码，另一模型只读把关"
        case .compare: return "两套模型隔离工作树平行求解择优"
        case .decompose: return "先生成分模块草案确认后再开跑"
        }
    }
}

/// Foreman sessions expose a transcript, not an Agent branch tree. Use the same
/// card text and stable IDs as copy and scroll-to-question (including merged replies).
struct BotHistoryEntry: Identifiable, Equatable {
    let id: String
    let isUser: Bool
    let text: String

    static func entries(in transcript: ChatTranscript, matching query: String) -> [Self] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return transcript.rows.reversed().compactMap { row in
            let text = row.plainText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            // A result deep in a code block must still show why it matched.
            let start: String.Index
            if term.isEmpty { start = text.startIndex }
            else if let match = text.localizedStandardRange(of: term) {
                start = text.index(match.lowerBound, offsetBy: -20, limitedBy: text.startIndex) ?? text.startIndex
            } else { return nil }
            let snippet = text[start...].prefix(180).replacingOccurrences(of: "\n", with: " ")
            return Self(id: row.id, isUser: row.isUser, text: start == text.startIndex ? snippet : "…" + snippet)
        }
    }
}

func applyBotFormationPrefix(_ preset: BotFormationPreset, rawInput: String) -> String {
    guard let prefix = preset.tagPrefix else { return rawInput }
    let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed.hasPrefix("/") || trimmed.hasPrefix("[协作：") {
        return rawInput
    }
    return "\(prefix) \(trimmed)"
}

@MainActor @Observable
final class OrbisBotFormationCoordinator {
    var selected: BotFormationPreset = .auto
    @ObservationIgnored var focusComposer: (() -> Void)?
}

struct BotCollabEdgeUi: Equatable, Identifiable {
    var id: String { "\(fromNodeId)->\(toNodeId):\(kind)" }
    let fromNodeId: String
    let toNodeId: String
    let kind: String
    let label: String?
    let active: Bool
}

extension BotCollabNodeUi {
    // Snapshot projection only: no scheduler controls or placeholder sessions.
    var isDispatchNode: Bool { nodeId.hasPrefix("dispatch:") }

    func originalItem(in members: [BotDispatchItemUi]) -> BotDispatchItemUi? {
        guard status != "queued", let itemId, !itemId.isEmpty else { return nil }
        let matches = members.filter { $0.id == itemId }
        guard matches.count == 1, let item = matches.first, !item.isWatched, item.agentKind == agentKind,
              [item.runtimeId, item.sessionId].contains(where: { !($0 ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return nil }
        return item
    }

    /// Closing a projected node must also cover queued or session-less failed tasks.
    func closeableItem(in members: [BotDispatchItemUi]) -> BotDispatchItemUi? {
        guard let itemId, !itemId.isEmpty else { return nil }
        let matches = members.filter { $0.id == itemId }
        guard matches.count == 1, let item = matches.first, !item.isWatched else { return nil }
        return item
    }
}

extension BotCollabGroupUi {
    /// Dynamic topology groups projected from visible dispatched items share the item-level close protocol,
    /// unlike pre-ADR-0114 static DAG groups.
    var isDispatchGroup: Bool {
        groupId.hasPrefix("dispatch:") || (!nodes.isEmpty && nodes.allSatisfy(\.isDispatchNode))
    }
}

struct BotCollabGroupUi: Equatable, Identifiable {
    var id: String { groupId }
    let groupId: String
    let title: String
    let mode: String
    let status: String
    let repoPath: String
    let maxRounds: Int
    let currentRound: Int
    let winnerNodeId: String?
    let nodes: [BotCollabNodeUi]
    let edges: [BotCollabEdgeUi]
    let sharedArtifacts: [BotCollabArtifactUi]
    let createdAt: Int64
    let updatedAt: Int64
}

struct BotTemplateUi: Equatable, Identifiable {
    let id: String
    let name: String
    let description: String
    let avatarColor: String
    let avatarId: String?
    let defaultSoul: String
}

struct BotEngineOptionUi: Equatable, Hashable, Identifiable {
    let kind: String
    let label: String
    let ready: Bool
    let reason: String?
    var id: String { kind }
}

let defaultBotEngineOptions: [BotEngineOptionUi] = [
    BotEngineOptionUi(kind: "orbis", label: "Orbis Bot", ready: true, reason: nil),
]

func orbisBotEngineDisplayName(_ kind: String) -> String {
    switch kind {
    case "orbis": return "Orbis Bot"
    case "claude": return "Claude Code"
    case "codex": return "Codex"
    case "agy": return "Antigravity"
    case "pi": return "Pi"
    default: return kind.isEmpty ? "Orbis Bot" : kind
    }
}

private func parseBotEngineKind(_ value: Any?) -> String {
    guard let raw = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return "orbis"
    }
    return raw
}

func parseBotEngineOptions(_ raw: [[String: Any]]?) -> [BotEngineOptionUi] {
    guard let raw else { return defaultBotEngineOptions }
    let parsed: [BotEngineOptionUi] = raw.compactMap { row in
        guard let kind = (row["kind"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !kind.isEmpty else { return nil }
        let rawLabel = (row["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = rawLabel?.isEmpty == false ? rawLabel! : orbisBotEngineDisplayName(kind)
        let ready = row["ready"] as? Bool ?? false
        let rawReason = (row["reason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let reason = rawReason?.isEmpty == false ? rawReason : nil
        return BotEngineOptionUi(kind: kind, label: label, ready: ready, reason: reason)
    }
    return parsed.isEmpty ? defaultBotEngineOptions : parsed
}

func orbisBotEngineUnavailableReason(_ snap: HostBotSnapshotUi?) -> String? {
    guard let snap, snap.engineKind != "orbis" else { return nil }
    guard let option = snap.availableEngines.first(where: { $0.kind == snap.engineKind }), !option.ready else {
        return nil
    }
    if let reason = option.reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
        return L10n.tr(reason)
    }
    return L10n.tr("未启用")
}

private func parseDecisionMode(_ value: Any?) -> String? {
    guard let mode = value as? String, ["manual", "smart", "full"].contains(mode) else { return nil }
    return mode
}

struct BotSummaryUi: Equatable, Identifiable {
    let id: String
    let name: String
    let specialty: String?
    let avatarColor: String?
    let avatarId: String?
    let enabled: Bool
    let status: String
    let runtimeId: String
    let sessionId: String?
    var homeDir: String? = nil
    let runningCount: Int
    let needsYouCount: Int
    var asyncDecisionCount: Int = 0
    let isDefault: Bool
    var decisionMode: String? = nil
    var projectDirs: [String] = []
    var engineKind: String = "orbis"
    var modelLabel: String? = nil
    var connectorCount: Int = 0
}

// createdAt is the dispatch (or watch) timestamp, not the start of worker execution.
func botWorkbenchTime(_ createdAt: Int64, watched: Bool = false) -> String? {
    guard createdAt > 0 else { return nil }
    return L10n.tr(watched ? "开始跟踪于 {0}" : "创建于 {0}", sessionTimeTitle(createdAt, absoluteTime: true))
}

// The runtime may have been reassigned since the Bot snapshot was produced.
// A dispatch, node or directory alone never identifies a session.
enum WorkbenchTarget: Equatable {
    case live(RuntimeSummary)
    case saved(String)

    static func resolve(runtimeId: String?, sessionId: String?, runtimes: [RuntimeSummary],
                        secured: Bool, cached: Set<String>) -> Self? {
        let sid = sessionId.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        if let runtimeId, !runtimeId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           let runtime = runtimes.first(where: { $0.runtimeId == runtimeId }),
           sid == nil || runtime.sessionId == sid || runtime.directorySessionId == sid {
            return .live(runtime)
        }
        guard let sid, secured || cached.contains(sid) else { return nil }
        return .saved(sid)
    }
}

/// A display-only partition. Never filter the snapshot used by the canvas or decision dock.
struct BotWorkbench {
    let groups: [BotWorkbenchGroup]
    let items: [BotDispatchItemUi]
    let visibleItems: [BotDispatchItemUi]
    let needsYouCount: Int
    let runningCount: Int
    let watchedCount: Int

    let personalCount: Int
    var hintCount: Int { personalCount > 0 ? personalCount : groups.count + items.count }

    init(items: [BotDispatchItemUi], groups: [BotCollabGroupUi], delegating: Bool = false) {
        var visible = Set<String>()
        let unique = groups.filter { !$0.groupId.isEmpty && visible.insert($0.groupId).inserted }
        var legacyOwners: [String: String] = [:]
        for group in unique {
            for id in group.nodes.compactMap(\.itemId) where !id.isEmpty {
                // Conflicting legacy links are not enough evidence to hide a task.
                if let owner = legacyOwners[id], owner != group.groupId { legacyOwners[id] = "" }
                else { legacyOwners[id] = group.groupId }
            }
        }
        // Keep cancelled owners in the index until all legacy links and older rounds are resolved.
        let cancelled = Set(unique.filter { $0.status == "cancelled" }.map(\.groupId))
        var visibleItems: [BotDispatchItemUi] = []
        var members: [String: [BotDispatchItemUi]] = [:]
        var standalone: [BotDispatchItemUi] = []
        for item in items {
            // A missing explicit group may be outside the snapshot window. Do not reassign it.
            let explicit = item.pipelineGroupId ?? ""
            let owner = explicit.isEmpty ? legacyOwners[item.id] : explicit
            if !item.isWatched, let owner, visible.contains(owner) {
                if cancelled.contains(owner) { continue }
                members[owner, default: []].append(item)
            } else {
                standalone.append(item)
            }
            visibleItems.append(item)
        }
        self.visibleItems = visibleItems
        let cards = unique.filter { !cancelled.contains($0.groupId) }.map { BotWorkbenchGroup(group: $0, members: members[$0.id] ?? []) }
        personalCount = cards.filter { $0.needsPersonalDecision(delegating: delegating) }.count
            + standalone.filter { $0.needsPersonalDecision(delegating: delegating) }.count
        self.groups = cards
        self.items = standalone
        watchedCount = standalone.filter(\.isWatched).count
        let statuses = cards.map(\.status) + standalone.map(\.status)
        needsYouCount = statuses.filter { $0 == "needs_you" || $0 == "draft" }.count
        runningCount = statuses.filter { $0 == "running" }.count
    }
}

struct BotWorkbenchGroup: Identifiable {
    let group: BotCollabGroupUi
    let members: [BotDispatchItemUi]
    var id: String { group.id }
    var status: String {
        if group.status == "draft" { return "draft" }
        if members.contains(where: { $0.status == "needs_you" }) ||
            (group.status == "running" && group.nodes.contains(where: { $0.status == "needs_you" })) {
            return "needs_you"
        }
        return group.status
    }

    func needsPersonalDecision(delegating: Bool) -> Bool {
        if status == "draft" { return true }
        guard status == "needs_you" else { return false }
        let pending = members.filter { $0.status == "needs_you" }
        // A node without a matching item (truncated snapshot) must not lose its signal.
        return pending.isEmpty || pending.contains { $0.needsPersonalDecision(delegating: delegating) } ||
            group.nodes.contains { node in
                node.status == "needs_you" && !pending.contains { $0.id == node.itemId }
            }
    }

    // Only show a sequence for a real dependency, never for two parallel contestants.
    var sequence: [BotCollabNodeUi] {
        guard group.nodes.count == 2 else { return [] }
        let a = group.nodes[0], b = group.nodes[1]
        if a.dependsOn.contains(b.nodeId) { return [b, a] }
        if b.dependsOn.contains(a.nodeId) { return [a, b] }
        return []
    }

    var closeTargets: Set<WorkbenchCloseTarget> {
        guard group.isDispatchGroup else { return [] }
        return Set(members.map(WorkbenchCloseTarget.init))
    }
}

extension HostBotSnapshotUi {
    var workbench: BotWorkbench { BotWorkbench(items: items, groups: collabGroups, delegating: allowApprovalDelegation) }
}

/// A selection captures the original operation, not just an ID. A dispatch and its
/// settled record can coexist, and a refreshed dispatch must never turn into a stop.
struct WorkbenchCloseTarget: Hashable {
    enum Kind: String { case dismiss, unwatch, stop, settled }
    let itemId: String
    let kind: Kind
    let runtimeId: String?
    let sessionId: String?

    init(_ item: BotDispatchItemUi) {
        itemId = item.id
        let active = item.status == "running" || item.status == "needs_you"
        kind = item.isWatched ? .unwatch : active ? .stop : .dismiss
        runtimeId = item.runtimeId
        sessionId = item.sessionId
    }

    init(_ record: BotSettledRecordUi) {
        itemId = record.id
        kind = .settled
        runtimeId = nil
        sessionId = nil
    }

    var payload: [String: String] {
        var fields = ["itemId": itemId, "kind": kind.rawValue]
        if kind == .stop || kind == .unwatch {
            fields["runtimeId"] = runtimeId
            fields["sessionId"] = sessionId
        }
        return fields
    }
}

struct WorkbenchClosePlan: Equatable {
    let hostId: String
    let botId: String
    let targets: Set<WorkbenchCloseTarget>
    var needsConfirmation: Bool { targets.contains { $0.kind == .stop } }

    func message(requestId: String) -> [String: Any] {
        var message = buildHostBotControlMessage(protocolVersion: orbisProtocolVersion, requestId: requestId,
                                                 action: "close_workbench_cards", botId: botId)
        message["targets"] = targets.map(\.payload)
        return message
    }

    func hasRemainingCards(in snapshot: HostBotSnapshotUi) -> Bool {
        let items = Set(snapshot.items.map(\.id))
        let records = Set(snapshot.settledRecords.map(\.id))
        return targets.contains { ($0.kind == .settled ? records : items).contains($0.itemId) }
    }
}

extension HostBotSnapshotUi {
    var workbenchCloseTargets: Set<WorkbenchCloseTarget> {
        workbench.closeTargets(records: settledRecords)
    }
}

extension BotWorkbench {
    // The partition already resolved group membership, including IDs left by old Hosts.
    // Projected dispatch groups share the same item-level close protocol as standalone cards.
    func closeTargets(records: [BotSettledRecordUi]) -> Set<WorkbenchCloseTarget> {
        Set(items.map(WorkbenchCloseTarget.init) +
            groups.flatMap(\.closeTargets) +
            records.map(WorkbenchCloseTarget.init))
    }
}

enum BotWorkspacePage: Hashable { case workbench, chat }

// Notification targets have already passed the root pairing checks. Only route workers by exact IDs.
struct BotWorkspaceOpen: Equatable {
    let hostId: String
    var sessionId: String? = nil
    var runtimeId: String? = nil

    func page(host: String?, snapshot: HostBotSnapshotUi?) -> BotWorkspacePage? {
        guard host == hostId, let snapshot else { return nil }
        let worker = snapshot.items.contains { item in
            (sessionId != nil && item.sessionId == sessionId) || (runtimeId != nil && item.runtimeId == runtimeId)
        }
        return worker ? .workbench : .chat
    }
}

struct HostBotMemoryTopicUi: Equatable, Identifiable {
    var id: String { topic }
    let topic: String
    let content: String
}

struct HostBotMemoryTopicPatch: Equatable {
    let topic: String
    let content: String?
}

struct BotScheduleRunUi: Equatable, Identifiable {
    var id: String { runId }
    let runId: String
    let trigger: String
    let status: String
    let scheduledFor: Int64
    let startedAt: Int64
    let finishedAt: Int64?
    var summary: String? = nil
    var itemId: String? = nil
    var sessionId: String? = nil
    var exitCode: Int? = nil
}

struct BotScheduleUi: Equatable, Identifiable {
    let id: String
    let name: String
    let enabled: Bool
    let triggerKind: String
    let expression: String?
    let onceAt: Int64?
    let timezone: String
    let preset: String
    var hour: Int? = nil
    var minute: Int? = nil
    var dayOfWeek: Int? = nil
    var deleteAfterRun: Bool? = nil
    let actionKind: String
    var prompt: String? = nil
    var command: String? = nil
    var cwd: String? = nil
    var agentKind: String? = nil
    var model: String? = nil
    var thinking: String? = nil
    var worktreeMode: String? = nil
    var readOnly: Bool? = nil
    var timeoutSeconds: Int? = nil
    var notifyOnFailure: Bool? = nil
    var precheckCommand: String? = nil
    var precheckCwd: String? = nil
    var precheckTimeoutSeconds: Int? = nil
    var missedRunGraceMinutes: Int? = nil
    var nextRunAt: Int64? = nil
    var lastRunAt: Int64? = nil
    var lastRunStatus: String? = nil
    var consecutiveFailures: Int = 0
    var autoDisabledReason: String? = nil
    var recentRuns: [BotScheduleRunUi] = []
    var createdAt: Int64 = 0
    var updatedAt: Int64 = 0

    var isAutoDisabled: Bool {
        !enabled && ((autoDisabledReason?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) || consecutiveFailures >= 5)
    }
}

struct BotScheduleUpsertDraft: Equatable {
    var id: String? = nil
    var name: String
    var enabled: Bool? = nil
    var triggerKind: String
    var expression: String? = nil
    var clearExpression: Bool = false
    var onceAt: Int64? = nil
    var clearOnceAt: Bool = false
    var timezone: String? = nil
    var preset: String? = nil
    var hour: Int? = nil
    var minute: Int? = nil
    var dayOfWeek: Int? = nil
    var deleteAfterRun: Bool? = nil
    var actionKind: String
    var prompt: String? = nil
    var clearPrompt: Bool = false
    var command: String? = nil
    var clearCommand: Bool = false
    var cwd: String? = nil
    var clearCwd: Bool = false
    var agentKind: String? = nil
    var clearAgentKind: Bool = false
    var model: String? = nil
    var clearModel: Bool = false
    var thinking: String? = nil
    var clearThinking: Bool = false
    var worktreeMode: String? = nil
    var readOnly: Bool? = nil
    var timeoutSeconds: Int? = nil
    var notifyOnFailure: Bool? = nil
    var precheckCommand: String? = nil
    var clearPrecheckCommand: Bool = false
    var precheckCwd: String? = nil
    var clearPrecheckCwd: Bool = false
    var precheckTimeoutSeconds: Int? = nil
    var missedRunGraceMinutes: Int? = nil

    init(
        id: String? = nil,
        name: String,
        enabled: Bool? = nil,
        triggerKind: String,
        expression: String? = nil,
        clearExpression: Bool = false,
        onceAt: Int64? = nil,
        clearOnceAt: Bool = false,
        timezone: String? = nil,
        preset: String? = nil,
        hour: Int? = nil,
        minute: Int? = nil,
        dayOfWeek: Int? = nil,
        deleteAfterRun: Bool? = nil,
        actionKind: String,
        prompt: String? = nil,
        clearPrompt: Bool = false,
        command: String? = nil,
        clearCommand: Bool = false,
        cwd: String? = nil,
        clearCwd: Bool = false,
        agentKind: String? = nil,
        clearAgentKind: Bool = false,
        model: String? = nil,
        clearModel: Bool = false,
        thinking: String? = nil,
        clearThinking: Bool = false,
        worktreeMode: String? = nil,
        readOnly: Bool? = nil,
        timeoutSeconds: Int? = nil,
        notifyOnFailure: Bool? = nil,
        precheckCommand: String? = nil,
        clearPrecheckCommand: Bool = false,
        precheckCwd: String? = nil,
        clearPrecheckCwd: Bool = false,
        precheckTimeoutSeconds: Int? = nil,
        missedRunGraceMinutes: Int? = nil
    ) {
        self.id = id
        self.name = name
        self.enabled = enabled
        self.triggerKind = triggerKind
        self.expression = expression
        self.clearExpression = clearExpression
        self.onceAt = onceAt
        self.clearOnceAt = clearOnceAt
        self.timezone = timezone
        self.preset = preset
        self.hour = hour
        self.minute = minute
        self.dayOfWeek = dayOfWeek
        self.deleteAfterRun = deleteAfterRun
        self.actionKind = actionKind
        self.prompt = prompt
        self.clearPrompt = clearPrompt
        self.command = command
        self.clearCommand = clearCommand
        self.cwd = cwd
        self.clearCwd = clearCwd
        self.agentKind = agentKind
        self.clearAgentKind = clearAgentKind
        self.model = model
        self.clearModel = clearModel
        self.thinking = thinking
        self.clearThinking = clearThinking
        self.worktreeMode = worktreeMode
        self.readOnly = readOnly
        self.timeoutSeconds = timeoutSeconds
        self.notifyOnFailure = notifyOnFailure
        self.precheckCommand = precheckCommand
        self.clearPrecheckCommand = clearPrecheckCommand
        self.precheckCwd = precheckCwd
        self.clearPrecheckCwd = clearPrecheckCwd
        self.precheckTimeoutSeconds = precheckTimeoutSeconds
        self.missedRunGraceMinutes = missedRunGraceMinutes
    }

    init(from schedule: BotScheduleUi) {
        self.id = schedule.id
        self.name = schedule.name
        self.enabled = schedule.enabled
        self.triggerKind = schedule.triggerKind
        self.expression = schedule.expression
        self.onceAt = schedule.onceAt
        self.timezone = schedule.timezone
        self.preset = schedule.preset
        self.hour = schedule.hour
        self.minute = schedule.minute
        self.dayOfWeek = schedule.dayOfWeek
        self.deleteAfterRun = schedule.deleteAfterRun
        self.actionKind = schedule.actionKind
        self.prompt = schedule.prompt
        self.command = schedule.command
        self.cwd = schedule.cwd
        self.agentKind = schedule.agentKind
        self.model = schedule.model
        self.thinking = schedule.thinking
        self.worktreeMode = schedule.worktreeMode
        self.readOnly = schedule.readOnly
        self.timeoutSeconds = schedule.timeoutSeconds
        self.notifyOnFailure = schedule.notifyOnFailure
        self.precheckCommand = schedule.precheckCommand
        self.precheckCwd = schedule.precheckCwd
        self.precheckTimeoutSeconds = schedule.precheckTimeoutSeconds
        self.missedRunGraceMinutes = schedule.missedRunGraceMinutes
    }

    func toWireDictionary() -> [String: Any] {
        func trimmedNonEmpty(_ value: String?, maxLen: Int) -> String? {
            guard let raw = value?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
            return raw.count > maxLen ? String(raw.prefix(maxLen)) : raw
        }
        var dict: [String: Any] = [
            "name": trimmedNonEmpty(name, maxLen: 128) ?? "Task",
            "triggerKind": triggerKind == "once" ? "once" : "recurring",
            "actionKind": ["foreman", "worker", "command"].contains(actionKind) ? actionKind : "foreman",
        ]
        if let id = trimmedNonEmpty(id, maxLen: 128) { dict["id"] = id }
        if let enabled { dict["enabled"] = enabled }
        if let expr = trimmedNonEmpty(expression, maxLen: 512) {
            dict["expression"] = expr
        } else if clearExpression {
            dict["expression"] = NSNull()
        }
        if let onceAt, onceAt >= 0 {
            dict["onceAt"] = onceAt
        } else if clearOnceAt {
            dict["onceAt"] = NSNull()
        }
        if let tz = trimmedNonEmpty(timezone, maxLen: 64) { dict["timezone"] = tz }
        if let preset = trimmedNonEmpty(preset, maxLen: 32),
           ["hourly", "daily", "weekdays", "weekly", "once", "custom"].contains(preset) {
            dict["preset"] = preset
        }
        if let hour { dict["hour"] = min(23, max(0, hour)) }
        if let minute { dict["minute"] = min(59, max(0, minute)) }
        if let dayOfWeek { dict["dayOfWeek"] = min(6, max(0, dayOfWeek)) }
        if let deleteAfterRun { dict["deleteAfterRun"] = deleteAfterRun }
        if let promptVal = trimmedNonEmpty(prompt, maxLen: 8192) {
            dict["prompt"] = promptVal
        } else if clearPrompt {
            dict["prompt"] = NSNull()
        }
        if let cmdVal = trimmedNonEmpty(command, maxLen: 4096) {
            dict["command"] = cmdVal
        } else if clearCommand {
            dict["command"] = NSNull()
        }
        if let cwdVal = trimmedNonEmpty(cwd, maxLen: 4096) {
            dict["cwd"] = cwdVal
        } else if clearCwd {
            dict["cwd"] = NSNull()
        }
        if let akVal = trimmedNonEmpty(agentKind, maxLen: 64) {
            dict["agentKind"] = akVal
        } else if clearAgentKind {
            dict["agentKind"] = NSNull()
        }
        if let modelVal = trimmedNonEmpty(model, maxLen: 160) {
            dict["model"] = modelVal
        } else if clearModel {
            dict["model"] = NSNull()
        }
        if let thinkingVal = trimmedNonEmpty(thinking, maxLen: 32) {
            dict["thinking"] = thinkingVal
        } else if clearThinking {
            dict["thinking"] = NSNull()
        }
        if let wm = trimmedNonEmpty(worktreeMode, maxLen: 32), ["isolated", "existing"].contains(wm) {
            dict["worktreeMode"] = wm
        }
        if let readOnly { dict["readOnly"] = readOnly }
        if let timeoutSeconds { dict["timeoutSeconds"] = min(3600, max(5, timeoutSeconds)) }
        if let notifyOnFailure { dict["notifyOnFailure"] = notifyOnFailure }
        if let precheckVal = trimmedNonEmpty(precheckCommand, maxLen: 2048) {
            dict["precheckCommand"] = precheckVal
        } else if clearPrecheckCommand {
            dict["precheckCommand"] = NSNull()
        }
        if let precheckCwdVal = trimmedNonEmpty(precheckCwd, maxLen: 4096) {
            dict["precheckCwd"] = precheckCwdVal
        } else if clearPrecheckCwd {
            dict["precheckCwd"] = NSNull()
        }
        if let precheckTimeoutSeconds { dict["precheckTimeoutSeconds"] = min(300, max(5, precheckTimeoutSeconds)) }
        if let missedRunGraceMinutes { dict["missedRunGraceMinutes"] = min(1440, max(5, missedRunGraceMinutes)) }
        return dict
    }
}

func botScheduleTimestampTitle(_ milliseconds: Int64, timezoneId: String? = nil, now: Date = Date()) -> String {
    let date = Date(timeIntervalSince1970: Double(milliseconds) / 1000.0)
    var calendar = Calendar(identifier: .gregorian)
    let tz = timezoneId.flatMap { TimeZone(identifier: $0) } ?? Calendar.current.timeZone
    calendar.timeZone = tz
    let formatter = DateFormatter()
    formatter.locale = L10n.locale
    formatter.calendar = calendar
    formatter.timeZone = tz
    if calendar.isDate(date, inSameDayAs: now) {
        formatter.dateFormat = L10n.tr("今天 HH:mm")
    } else if let yesterday = calendar.date(byAdding: .day, value: -1, to: now),
              calendar.isDate(date, inSameDayAs: yesterday) {
        formatter.dateFormat = L10n.tr("昨天 HH:mm")
    } else if calendar.isDate(date, equalTo: now, toGranularity: .year) {
        formatter.dateFormat = L10n.tr("M月d日") + " HH:mm"
    } else {
        formatter.dateFormat = L10n.tr("yyyy年M月d日") + " HH:mm"
    }
    return formatter.string(from: date).replacingOccurrences(of: "·", with: " ")
}

func formatBotScheduleCadence(_ schedule: BotScheduleUi, now: Date = Date()) -> String {
    let hm = String(format: "%02d:%02d", min(23, max(0, schedule.hour ?? 9)), min(59, max(0, schedule.minute ?? 0)))
    let mm = String(format: "%02d", min(59, max(0, schedule.minute ?? 0)))
    if schedule.triggerKind == "once" || schedule.preset == "once" {
        if let onceAt = schedule.onceAt, onceAt > 0 {
            return L10n.tr("单次 {0}", botScheduleTimestampTitle(onceAt, timezoneId: schedule.timezone, now: now))
        }
        return L10n.tr("单次")
    }
    switch schedule.preset {
    case "hourly":
        return L10n.tr("每小时 :{0}", mm)
    case "daily":
        return L10n.tr("每天 {0}", hm)
    case "weekdays":
        return L10n.tr("工作日 {0}", hm)
    case "weekly":
        switch schedule.dayOfWeek ?? 1 {
        case 0: return L10n.tr("每周日 {0}", hm)
        case 1: return L10n.tr("每周一 {0}", hm)
        case 2: return L10n.tr("每周二 {0}", hm)
        case 3: return L10n.tr("每周三 {0}", hm)
        case 4: return L10n.tr("每周四 {0}", hm)
        case 5: return L10n.tr("每周五 {0}", hm)
        case 6: return L10n.tr("每周六 {0}", hm)
        default: return L10n.tr("每周一 {0}", hm)
        }
    default:
        if let expr = schedule.expression?.trimmingCharacters(in: .whitespacesAndNewlines), !expr.isEmpty {
            return expr.replacingOccurrences(of: "·", with: " ")
        }
        return L10n.tr("自定义 Cron")
    }
}

func formatBotScheduleSummary(_ schedule: BotScheduleUi, now: Date = Date()) -> String {
    var parts: [String] = [formatBotScheduleCadence(schedule, now: now)]
    if !schedule.enabled {
        parts.append(L10n.tr("已暂停"))
        if let lastRunAt = schedule.lastRunAt, lastRunAt > 0 {
            parts.append(L10n.tr("上次运行 {0}", botScheduleTimestampTitle(lastRunAt, timezoneId: schedule.timezone, now: now)))
        }
    } else if let nextRunAt = schedule.nextRunAt, nextRunAt > 0 {
        if schedule.triggerKind != "once" || schedule.onceAt != nextRunAt {
            parts.append(L10n.tr("下次运行 {0}", botScheduleTimestampTitle(nextRunAt, timezoneId: schedule.timezone, now: now)))
        }
    } else if let lastRunAt = schedule.lastRunAt, lastRunAt > 0 {
        parts.append(L10n.tr("上次运行 {0}", botScheduleTimestampTitle(lastRunAt, timezoneId: schedule.timezone, now: now)))
    }
    return parts.joined(separator: "  ")
}

func botScheduleStatusTitle(_ status: String?) -> String? {
    switch status {
    case "running": return L10n.tr("运行中")
    case "succeeded": return L10n.tr("执行成功")
    case "failed": return L10n.tr("执行失败")
    case "skipped_precheck": return L10n.tr("前置跳过")
    case "missed": return L10n.tr("休眠错过")
    default: return nil
    }
}

func botScheduleRunTriggerTitle(_ trigger: String) -> String {
    trigger == "manual" ? L10n.tr("手动触发") : L10n.tr("定时触发")
}

struct HostBotSnapshotUi: Equatable {
    let revision: Int
    let enabled: Bool
    var allowApprovalDelegation: Bool = false
    var autoTidyUp: Bool = true
    var lookAroundEnabled: Bool = false
    var lookAroundIntervalMinutes: Int = 120
    let name: String
    let availableAgents: [String]
    let homeDir: String
    let worktreeRoot: String?
    let sessionId: String?
    let runtimeId: String?
    let status: String
    let soul: String
    let memory: String
    var memoryTopics: [HostBotMemoryTopicUi] = []
    let runningCount: Int
    let needsYouCount: Int
    let items: [BotDispatchItemUi]
    var managedRuntimeIds: Set<String> = []
    var managedSessionIds: Set<String> = []
    var modelLabel: String? = nil
    var modelReady: Bool = true
    var thinkingLevel: String = "medium"
    var deskDigest: BotDeskDigestUi? = nil
    var settledRecords: [BotSettledRecordUi] = []
    var collabGroups: [BotCollabGroupUi] = []
    var asyncDecisions: [BotAsyncDecisionUi] = []
    var schedules: [BotScheduleUi] = []
    var botId: String = "default"
    var specialty: String? = nil
    var avatarColor: String? = nil
    var avatarId: String? = nil
    var isDefault: Bool = true
    var bots: [BotSummaryUi] = []
    var templates: [BotTemplateUi] = []
    var decisionMode: String? = nil
    var projectDirs: [String] = []
    var hasProjectDirs = false
    var knownDirectories: [String] = []
    var modelId: String? = nil
    var availableModels: [BotModelOptionUi] = []
    var codexWorkerPermissionSettings: [PermissionManagement.Setting] = []
    var dispatchPool: BotDispatchPoolSnapshotUi? = nil
    var engineKind: String = "orbis"
    var connectors: [BotConnectorSummaryUi] = []
    var availableEngines: [BotEngineOptionUi] = defaultBotEngineOptions
    var codexWorkerPermissions: [String: String] {
        codexWorkerPermissionSettings.reduce(into: [:]) { $0[$1.id] = $1.currentValue ?? "" }
    }
}

let botModelAutoSentinel = "__auto__"

struct BotDispatchDefaultWorkerUi: Equatable {
    var agentKind: String
    var model: String? = nil
    var thinking: String? = nil
}

struct BotDispatchPoolModelItemUi: Equatable, Identifiable {
    let id: String
    let label: String
    let family: String
    let thinkingLevels: [String]
}

struct BotDispatchPoolConfigUi: Equatable {
    var enabledAgents: [String]? = nil
    var allowedModels: [String: [String]]? = nil
    var defaultWorker: BotDispatchDefaultWorkerUi? = nil
}

struct BotDispatchPoolCatalogAgentUi: Equatable, Identifiable {
    var id: String { agentKind }
    let agentKind: String
    let enabled: Bool
    let nativeReadOnlySandbox: Bool
    let livePermissionChange: Bool
    let liveModelChange: Bool
    let models: [BotDispatchPoolModelItemUi]
}

struct BotDispatchPoolSnapshotUi: Equatable {
    var config: BotDispatchPoolConfigUi
    var agents: [BotDispatchPoolCatalogAgentUi]
}

struct BotModelOptionUi: Equatable, Identifiable {
    let id: String
    let provider: String
    let providerLabel: String
    let modelId: String
    let label: String
}

struct HostBotActivatedUi: Equatable {
    let sessionId: String?
    let runtimeId: String?
}

private func asInt64Bot(_ v: Any?) -> Int64? {
    if let i = v as? Int64 { return i }
    if let i = v as? Int { return Int64(i) }
    if let n = v as? NSNumber { return n.int64Value }
    return nil
}

private func parseBotPendingAction(_ raw: [String: Any]?) -> BotPendingActionUi? {
    guard let raw,
          let requestId = raw["requestId"] as? String,
          let kind = raw["kind"] as? String,
          let title = raw["title"] as? String else { return nil }
    let options: [BotPendingActionOptionUi] = (raw["options"] as? [[String: Any]] ?? []).compactMap { opt in
        guard let id = opt["id"] as? String, let label = opt["label"] as? String else { return nil }
        return BotPendingActionOptionUi(id: id, label: label, description: opt["description"] as? String, tone: opt["tone"] as? String)
    }
    return BotPendingActionUi(
        requestId: requestId,
        kind: kind,
        title: title,
        prompt: raw["prompt"] as? String ?? "",
        commandPreview: raw["commandPreview"] as? String,
        options: options,
        allowsFreeform: raw["allowsFreeform"] as? Bool ?? false,
        createdAt: asInt64Bot(raw["createdAt"]) ?? 0
    )
}

private func parseBotDeskDigest(_ raw: [String: Any]?) -> BotDeskDigestUi? {
    guard let raw else { return nil }
    let sessions: [BotDeskSessionUi] = (raw["externalSessions"] as? [[String: Any]] ?? []).compactMap { s in
        guard let runtimeId = s["runtimeId"] as? String,
              let agentKind = s["agentKind"] as? String,
              let title = s["title"] as? String,
              let cwd = s["cwd"] as? String,
              let status = s["status"] as? String else { return nil }
        return BotDeskSessionUi(
            runtimeId: runtimeId,
            sessionId: s["sessionId"] as? String,
            agentKind: agentKind,
            title: title,
            cwd: cwd,
            status: status,
            watched: s["watched"] as? Bool ?? false,
            updatedAt: asInt64Bot(s["updatedAt"]) ?? 0
        )
    }
    let workspaces: [BotDeskWorkspaceUi] = (raw["recentWorkspaces"] as? [[String: Any]] ?? []).compactMap { w in
        guard let repoPath = w["repoPath"] as? String, let name = w["name"] as? String else { return nil }
        return BotDeskWorkspaceUi(
            repoPath: repoPath,
            name: name,
            branch: w["branch"] as? String,
            dirtyCount: asInt64Bot(w["dirtyCount"]).map(Int.init),
            lastActiveAt: asInt64Bot(w["lastActiveAt"]) ?? 0,
            agents: w["agents"] as? [String] ?? []
        )
    }
    return BotDeskDigestUi(
        generatedAt: asInt64Bot(raw["generatedAt"]) ?? 0,
        gitReady: raw["gitReady"] as? Bool ?? true,
        externalSessions: sessions,
        recentWorkspaces: workspaces
    )
}

func parseHostBotSnapshot(_ raw: [String: Any]) -> HostBotSnapshotUi? {
    guard let revision = asInt64Bot(raw["revision"]).map(Int.init),
          let enabled = raw["enabled"] as? Bool,
          let name = raw["name"] as? String,
          let homeDir = raw["homeDir"] as? String,
          let status = raw["status"] as? String else { return nil }
    let explicitBotId = (raw["botId"] as? String).flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    let rawDirs = raw["projectDirs"] as? [String]
    let dirs = rawDirs?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty } ?? []
    let sessionId = raw["sessionId"] as? String
    let runtimeId = raw["runtimeId"] as? String
    let items: [BotDispatchItemUi] = (raw["items"] as? [[String: Any]] ?? []).compactMap { row in
        guard let id = row["id"] as? String, let title = row["title"] as? String,
              let repoPath = row["repoPath"] as? String, let cwd = row["cwd"] as? String,
              let agentKind = row["agentKind"] as? String, let st = row["status"] as? String else { return nil }
        let origin = (row["origin"] as? String) == "watched" ? "watched" : "dispatched"
        return BotDispatchItemUi(
            id: id, title: title, repoPath: repoPath, cwd: cwd, branch: row["branch"] as? String,
            agentKind: agentKind, sessionId: row["sessionId"] as? String, runtimeId: row["runtimeId"] as? String,
            status: st, summary: row["summary"] as? String, pendingPrompt: row["pendingPrompt"] as? String,
            createdAt: asInt64Bot(row["createdAt"]) ?? 0, updatedAt: asInt64Bot(row["updatedAt"]) ?? 0,
            origin: origin,
            pipelineGroupId: row["pipelineGroupId"] as? String,
            round: asInt64Bot(row["round"]).map(Int.init) ?? 1,
            worktreeCleaned: row["worktreeCleaned"] as? Bool ?? false,
            activityLog: Array((row["activityLog"] as? [String] ?? []).suffix(12)),
            activitySummary: row["activitySummary"] as? String,
            changedFilesCount: asInt64Bot(row["changedFilesCount"]).map(Int.init),
            diffAdditions: asInt64Bot(row["diffAdditions"]).map(Int.init),
            diffDeletions: asInt64Bot(row["diffDeletions"]).map(Int.init),
            pendingAction: parseBotPendingAction(row["pendingAction"] as? [String: Any]),
            orchestrator: (row["orchestrator"] as? String).flatMap { s in
                let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : trimmed
            }
        )
    }
    var managedRuntimes = Set((raw["managedRuntimeIds"] as? [String] ?? []).filter { !$0.isEmpty })
    if let runtimeId, !runtimeId.isEmpty { managedRuntimes.insert(runtimeId) }
    for item in items where !item.isWatched {
        if let rid = item.runtimeId, !rid.isEmpty { managedRuntimes.insert(rid) }
    }
    var managedSessions = Set((raw["managedSessionIds"] as? [String] ?? []).filter { !$0.isEmpty })
    if let sessionId, !sessionId.isEmpty { managedSessions.insert(sessionId) }
    for item in items where !item.isWatched {
        if let sid = item.sessionId, !sid.isEmpty { managedSessions.insert(sid) }
    }
    let settled: [BotSettledRecordUi] = (raw["settledRecords"] as? [[String: Any]] ?? []).compactMap { rec in
        guard let id = rec["id"] as? String, let title = rec["title"] as? String else { return nil }
        return BotSettledRecordUi(
            id: id,
            origin: (rec["origin"] as? String) == "watched" ? "watched" : "dispatched",
            title: title,
            summary: rec["summary"] as? String ?? "",
            settledAt: asInt64Bot(rec["settledAt"]) ?? 0,
            worktreeCleaned: rec["worktreeCleaned"] as? Bool ?? false
        )
    }
    let memoryTopics: [HostBotMemoryTopicUi] = (raw["memoryTopics"] as? [[String: Any]] ?? []).compactMap { row in
        guard let topic = row["topic"] as? String, !topic.isEmpty else { return nil }
        return HostBotMemoryTopicUi(topic: topic, content: row["content"] as? String ?? "")
    }
    return HostBotSnapshotUi(
        revision: revision,
        enabled: enabled,
        allowApprovalDelegation: raw["allowApprovalDelegation"] as? Bool ?? false,
        autoTidyUp: raw["autoTidyUp"] as? Bool ?? true,
        lookAroundEnabled: raw["lookAroundEnabled"] as? Bool ?? false,
        lookAroundIntervalMinutes: asInt64Bot(raw["lookAroundIntervalMinutes"]).map(Int.init) ?? 120,
        name: name,
        availableAgents: raw["availableAgents"] as? [String] ?? [],
        homeDir: homeDir,
        worktreeRoot: raw["worktreeRoot"] as? String,
        sessionId: sessionId,
        runtimeId: runtimeId,
        status: status,
        soul: raw["soul"] as? String ?? "",
        memory: raw["memory"] as? String ?? "",
        memoryTopics: memoryTopics,
        runningCount: asInt64Bot(raw["runningCount"]).map(Int.init) ?? 0,
        needsYouCount: asInt64Bot(raw["needsYouCount"]).map(Int.init) ?? 0,
        items: items,
        managedRuntimeIds: managedRuntimes,
        managedSessionIds: managedSessions,
        modelLabel: raw["modelLabel"] as? String,
        modelReady: raw["modelReady"] as? Bool ?? true,
        thinkingLevel: raw["thinkingLevel"] as? String ?? "medium",
        deskDigest: parseBotDeskDigest(raw["deskDigest"] as? [String: Any]),
        settledRecords: settled,
        collabGroups: parseBotCollabGroups(raw["collabGroups"] as? [[String: Any]]),
        asyncDecisions: parseBotAsyncDecisions(raw["asyncDecisions"] as? [[String: Any]]),
        schedules: parseBotSchedules(raw["schedules"] as? [[String: Any]]),
        botId: explicitBotId ?? "default",
        specialty: raw["specialty"] as? String,
        avatarColor: raw["avatarColor"] as? String,
        avatarId: raw["avatarId"] as? String,
        isDefault: raw["isDefault"] as? Bool ?? ((explicitBotId ?? "default") == "default"),
        bots: parseBotSummaries(raw["bots"] as? [[String: Any]]),
        templates: parseBotTemplates(raw["templates"] as? [[String: Any]]),
        decisionMode: parseDecisionMode(raw["decisionMode"]),
        projectDirs: dirs,
        hasProjectDirs: explicitBotId != nil && rawDirs?.count == dirs.count,
        knownDirectories: (raw["knownDirectories"] as? [String])?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty } ?? [],
        modelId: (raw["modelId"] as? String).flatMap { $0.isEmpty ? nil : $0 },
        availableModels: parseBotModelOptions(raw["availableModels"] as? [[String: Any]]),
        codexWorkerPermissionSettings: (raw["codexWorkerPermissionSettings"] as? [[String: Any]]).flatMap {
            guard let data = try? JSONSerialization.data(withJSONObject: $0) else { return nil }
            return try? JSONDecoder().decode([PermissionManagement.Setting].self, from: data)
        } ?? [],
        dispatchPool: parseBotDispatchPoolSnapshot(raw["dispatchPool"] as? [String: Any]),
        engineKind: parseBotEngineKind(raw["engineKind"]),
        connectors: parseBotConnectors(raw["connectors"] as? [[String: Any]]),
        availableEngines: parseBotEngineOptions(raw["availableEngines"] as? [[String: Any]])
    )
}

private func parseBotDispatchPoolSnapshot(_ raw: [String: Any]?) -> BotDispatchPoolSnapshotUi? {
    guard let raw else { return nil }
    let cfgRaw = raw["config"] as? [String: Any] ?? [:]
    let enabledAgents = (cfgRaw["enabledAgents"] as? [String])?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    var allowedModels: [String: [String]]? = nil
    if let rawMap = cfgRaw["allowedModels"] as? [String: Any] {
        var parsedMap: [String: [String]] = [:]
        for (k, v) in rawMap {
            if let arr = v as? [String] {
                parsedMap[k] = arr.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            }
        }
        if !parsedMap.isEmpty { allowedModels = parsedMap }
    }
    var defaultWorker: BotDispatchDefaultWorkerUi? = nil
    if let dw = cfgRaw["defaultWorker"] as? [String: Any],
       let kind = (dw["agentKind"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
       !kind.isEmpty {
        let model = (dw["model"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let thinking = (dw["thinking"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        defaultWorker = BotDispatchDefaultWorkerUi(
            agentKind: kind,
            model: model?.isEmpty == false ? model : nil,
            thinking: thinking?.isEmpty == false ? thinking : nil
        )
    }
    let agents: [BotDispatchPoolCatalogAgentUi] = (raw["agents"] as? [[String: Any]] ?? []).compactMap { row in
        guard let kind = (row["agentKind"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !kind.isEmpty else { return nil }
        let models: [BotDispatchPoolModelItemUi] = (row["models"] as? [[String: Any]] ?? []).compactMap { m in
            guard let id = (m["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else { return nil }
            let label = ((m["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? id
            let family = ((m["family"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "other"
            let levels = (m["thinkingLevels"] as? [String] ?? []).filter { !$0.isEmpty }
            return BotDispatchPoolModelItemUi(id: id, label: label, family: family, thinkingLevels: levels)
        }
        return BotDispatchPoolCatalogAgentUi(
            agentKind: kind,
            enabled: row["enabled"] as? Bool ?? true,
            nativeReadOnlySandbox: row["nativeReadOnlySandbox"] as? Bool ?? false,
            livePermissionChange: row["livePermissionChange"] as? Bool ?? false,
            liveModelChange: row["liveModelChange"] as? Bool ?? false,
            models: models
        )
    }
    return BotDispatchPoolSnapshotUi(
        config: BotDispatchPoolConfigUi(enabledAgents: enabledAgents, allowedModels: allowedModels, defaultWorker: defaultWorker),
        agents: agents
    )
}

private func parseBotScheduleRuns(_ raw: [[String: Any]]?) -> [BotScheduleRunUi] {
    guard let raw else { return [] }
    return raw.compactMap { row in
        guard let runId = (row["runId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !runId.isEmpty,
              let status = (row["status"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !status.isEmpty else {
            return nil
        }
        let trigger = (row["trigger"] as? String) == "manual" ? "manual" : "scheduled"
        let summary = (row["summary"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return BotScheduleRunUi(
            runId: runId,
            trigger: trigger,
            status: status,
            scheduledFor: asInt64Bot(row["scheduledFor"]) ?? 0,
            startedAt: asInt64Bot(row["startedAt"]) ?? 0,
            finishedAt: asInt64Bot(row["finishedAt"]),
            summary: summary?.isEmpty == false ? summary : nil,
            itemId: (row["itemId"] as? String).flatMap { $0.isEmpty ? nil : $0 },
            sessionId: (row["sessionId"] as? String).flatMap { $0.isEmpty ? nil : $0 },
            exitCode: asInt64Bot(row["exitCode"]).map(Int.init)
        )
    }
}

private func parseBotSchedules(_ raw: [[String: Any]]?) -> [BotScheduleUi] {
    guard let raw else { return [] }
    return raw.compactMap { row in
        guard let id = (row["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty,
              let name = (row["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else {
            return nil
        }
        let triggerKind = (row["triggerKind"] as? String) == "once" ? "once" : "recurring"
        let rawPreset = (row["preset"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let preset = (rawPreset?.isEmpty == false ? rawPreset! : nil) ?? (triggerKind == "once" ? "once" : "custom")
        let rawTz = (row["timezone"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let timezone = (rawTz?.isEmpty == false ? rawTz! : nil) ?? TimeZone.current.identifier
        let rawAction = (row["actionKind"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "foreman"
        let actionKind = ["foreman", "worker", "command"].contains(rawAction) ? rawAction : "foreman"
        func nonEmpty(_ key: String, trim: Bool = true) -> String? {
            guard let s = row[key] as? String else { return nil }
            let val = trim ? s.trimmingCharacters(in: .whitespacesAndNewlines) : s
            return val.isEmpty ? nil : val
        }
        let worktreeMode = nonEmpty("worktreeMode").flatMap { ["isolated", "existing"].contains($0) ? $0 : nil }
        return BotScheduleUi(
            id: id,
            name: name,
            enabled: row["enabled"] as? Bool ?? true,
            triggerKind: triggerKind,
            expression: nonEmpty("expression"),
            onceAt: asInt64Bot(row["onceAt"]),
            timezone: timezone,
            preset: preset,
            hour: asInt64Bot(row["hour"]).map(Int.init),
            minute: asInt64Bot(row["minute"]).map(Int.init),
            dayOfWeek: asInt64Bot(row["dayOfWeek"]).map(Int.init),
            deleteAfterRun: row["deleteAfterRun"] as? Bool,
            actionKind: actionKind,
            prompt: nonEmpty("prompt"),
            command: nonEmpty("command"),
            cwd: nonEmpty("cwd"),
            agentKind: nonEmpty("agentKind"),
            model: nonEmpty("model"),
            thinking: nonEmpty("thinking"),
            worktreeMode: worktreeMode,
            readOnly: row["readOnly"] as? Bool,
            timeoutSeconds: asInt64Bot(row["timeoutSeconds"]).map(Int.init),
            notifyOnFailure: row["notifyOnFailure"] as? Bool,
            precheckCommand: nonEmpty("precheckCommand"),
            precheckCwd: nonEmpty("precheckCwd"),
            precheckTimeoutSeconds: asInt64Bot(row["precheckTimeoutSeconds"]).map(Int.init),
            missedRunGraceMinutes: asInt64Bot(row["missedRunGraceMinutes"]).map(Int.init),
            nextRunAt: asInt64Bot(row["nextRunAt"]),
            lastRunAt: asInt64Bot(row["lastRunAt"]),
            lastRunStatus: nonEmpty("lastRunStatus"),
            consecutiveFailures: asInt64Bot(row["consecutiveFailures"]).map(Int.init) ?? 0,
            autoDisabledReason: nonEmpty("autoDisabledReason"),
            recentRuns: parseBotScheduleRuns(row["recentRuns"] as? [[String: Any]]),
            createdAt: asInt64Bot(row["createdAt"]) ?? 0,
            updatedAt: asInt64Bot(row["updatedAt"]) ?? 0
        )
    }
}

private func parseBotAsyncDecisions(_ raw: [[String: Any]]?) -> [BotAsyncDecisionUi] {
    guard let raw else { return [] }
    return raw.compactMap { row in
        guard let decisionId = (row["decisionId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !decisionId.isEmpty,
              let title = (row["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
            return nil
        }
        let rawOptions = row["options"] as? [[String: Any]] ?? []
        let options: [BotAsyncDecisionOptionUi] = rawOptions.compactMap { opt in
            guard let id = (opt["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty,
                  let label = (opt["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty else {
                return nil
            }
            let desc = (opt["description"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            return BotAsyncDecisionOptionUi(
                id: id,
                label: label,
                description: desc?.isEmpty == false ? desc : nil,
                recommended: opt["recommended"] as? Bool ?? false,
                tone: opt["tone"] as? String
            )
        }
        guard !options.isEmpty else { return nil }
        let mode = (row["selectionMode"] as? String) == "multi" ? "multi" : "single"
        let hint = (row["defaultHint"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return BotAsyncDecisionUi(
            decisionId: decisionId,
            title: title,
            prompt: (row["prompt"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
            options: options,
            selectionMode: mode,
            allowCustomInput: row["allowCustomInput"] as? Bool ?? true,
            defaultHint: hint?.isEmpty == false ? hint : nil,
            relatedItemId: (row["relatedItemId"] as? String).flatMap { $0.isEmpty ? nil : $0 },
            replaceKey: (row["replaceKey"] as? String).flatMap { $0.isEmpty ? nil : $0 },
            createdAt: asInt64Bot(row["createdAt"]) ?? 0,
            updatedAt: asInt64Bot(row["updatedAt"]) ?? 0,
            expiresAt: asInt64Bot(row["expiresAt"])
        )
    }
}

private func parseBotModelOptions(_ raw: [[String: Any]]?) -> [BotModelOptionUi] {
    guard let raw else { return [] }
    return raw.compactMap { row in
        guard let id = row["id"] as? String, !id.isEmpty,
              let provider = row["provider"] as? String, !provider.isEmpty,
              let modelId = row["modelId"] as? String, !modelId.isEmpty else { return nil }
        let label = (row["label"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? modelId
        let providerLabel = (row["providerLabel"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? provider
        return BotModelOptionUi(id: id, provider: provider, providerLabel: providerLabel, modelId: modelId, label: label)
    }
}

private func parseBotTemplates(_ raw: [[String: Any]]?) -> [BotTemplateUi] {
    guard let raw else { return [] }
    return raw.compactMap { row in
        guard let id = row["id"] as? String, !id.isEmpty,
              let name = row["name"] as? String, !name.isEmpty else { return nil }
        return BotTemplateUi(
            id: id,
            name: name,
            description: row["description"] as? String ?? "",
            avatarColor: row["avatarColor"] as? String ?? "#0F766E",
            avatarId: row["avatarId"] as? String,
            defaultSoul: row["defaultSoul"] as? String ?? ""
        )
    }
}

func parseBotSummaries(_ raw: [[String: Any]]?) -> [BotSummaryUi] {
    guard let raw else { return [] }
    return raw.compactMap { row in
        guard let id = row["id"] as? String, !id.isEmpty,
              let name = row["name"] as? String, !name.isEmpty else { return nil }
        return BotSummaryUi(
            id: id,
            name: name,
            specialty: row["specialty"] as? String,
            avatarColor: row["avatarColor"] as? String,
            avatarId: row["avatarId"] as? String,
            enabled: row["enabled"] as? Bool ?? true,
            status: row["status"] as? String ?? "idle",
            runtimeId: row["runtimeId"] as? String ?? (id == "default" ? "orbis-bot" : "orbis-bot:\(id)"),
            sessionId: row["sessionId"] as? String,
            homeDir: row["homeDir"] as? String,
            runningCount: (row["runningCount"] as? NSNumber)?.intValue ?? 0,
            needsYouCount: (row["needsYouCount"] as? NSNumber)?.intValue ?? 0,
            asyncDecisionCount: (row["asyncDecisionCount"] as? NSNumber)?.intValue ?? 0,
            isDefault: row["isDefault"] as? Bool ?? (id == "default"),
            decisionMode: parseDecisionMode(row["decisionMode"]),
            projectDirs: (row["projectDirs"] as? [String])?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty } ?? [],
            engineKind: parseBotEngineKind(row["engineKind"]),
            modelLabel: (row["modelLabel"] as? String).flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 },
            connectorCount: (row["connectorCount"] as? NSNumber)?.intValue ?? 0
        )
    }
}

func parseBotConnectors(_ raw: [[String: Any]]?) -> [BotConnectorSummaryUi] {
    guard let raw else { return [] }
    return raw.compactMap { row in
        guard let id = row["id"] as? String, !id.isEmpty,
              let kind = row["kind"] as? String, !kind.isEmpty else { return nil }
        let config = row["config"] as? [String: AnyHashable] ?? [:]
        let access = row["access"] as? [String: Any] ?? [:]
        let keys = row["configuredSecretKeys"] as? [String] ?? []
        func nonEmpty(_ v: Any?) -> String? {
            guard let s = v as? String else { return nil }
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        return BotConnectorSummaryUi(
            id: id,
            kind: kind,
            label: nonEmpty(row["label"]) ?? kind,
            enabled: row["enabled"] as? Bool ?? true,
            status: nonEmpty(row["status"]) ?? "disabled",
            lastError: nonEmpty(row["statusMessage"]),
            updatedAt: asInt64Bot(row["updatedAt"]) ?? 0,
            config: config,
            whoCanAsk: access["whoCanAsk"] as? [String] ?? [],
            ownerIds: (access["ownerIds"] as? [String] ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
            allowedChatIds: (access["allowedChatIds"] as? [String] ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
            nonOwnerDecisionMode: nonEmpty(access["nonOwnerDecisionMode"]) ?? "manual",
            howToAsk: nonEmpty(row["howToAsk"]),
            configuredSecretKeys: keys,
            hasSecret: row["hasSecrets"] as? Bool ?? !keys.isEmpty
        )
    }
}

func parseBotConnectorTestResult(_ raw: [String: Any]?) -> BotConnectorTestResultUi? {
    guard let raw else { return nil }
    let ok = raw["ok"] as? Bool ?? false
    let detail = (raw["detail"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let latency = asInt64Bot(raw["latencyMs"]).map(Int.init)
    return BotConnectorTestResultUi(ok: ok, detail: detail, latencyMs: latency)
}

func isBotHomePath(_ path: String?, homeDir: String?) -> Bool {
    let separators = CharacterSet(charactersIn: "/\\")
    let normHome = (homeDir ?? "").trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: separators)
    guard !normHome.isEmpty else { return false }
    let normPath = (path ?? "").trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: separators)
    guard !normPath.isEmpty else { return false }
    if isWindowsWorkspacePath(normHome) && isWindowsWorkspacePath(normPath) {
        let homeKey = workspaceDirectoryGroupKey(normHome)
        let pathKey = workspaceDirectoryGroupKey(normPath)
        let prefix = homeKey.hasSuffix("\\") ? homeKey : homeKey + "\\"
        return pathKey == homeKey || pathKey.hasPrefix(prefix)
    }
    return normPath == normHome || normPath.hasPrefix(normHome + "/") || normPath.hasPrefix(normHome + "\\")
}

private func hasAuthoritativeBotIdentity(_ snapshot: HostBotSnapshotUi) -> Bool {
    !(snapshot.runtimeId ?? "").isEmpty || !(snapshot.sessionId ?? "").isEmpty ||
        !snapshot.managedRuntimeIds.isEmpty || !snapshot.managedSessionIds.isEmpty
}

func isBotSummaryRuntime(_ runtime: RuntimeSummary, bot: BotSummaryUi) -> Bool {
    if runtime.runtimeId == "orbis-bot" || runtime.runtimeId.hasPrefix("orbis-bot:") {
        return runtime.runtimeId == bot.runtimeId
    }
    if !bot.runtimeId.hasPrefix("orbis-bot"), !bot.runtimeId.isEmpty, runtime.runtimeId == bot.runtimeId { return true }
    if let sid = bot.sessionId, !sid.isEmpty, runtime.sessionId == sid { return true }
    if isBotHomePath(runtime.cwd, homeDir: bot.homeDir) { return true }
    return false
}

func canonicalBotRuntimeId(_ botId: String?) -> String {
    let normalized = (botId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return (normalized.isEmpty || normalized == "default") ? "orbis-bot" : "orbis-bot:\(normalized)"
}

func resolveEffectiveBotRuntime(runtimes: [RuntimeSummary], snapshot: HostBotSnapshotUi?) -> RuntimeSummary? {
    guard let snapshot, snapshot.enabled else { return nil }
    if let existing = runtimes.first(where: { isBotMainRuntime($0, snapshot: snapshot) }) {
        return existing
    }
    let resolvedRid = (snapshot.runtimeId?.isEmpty == false) ? snapshot.runtimeId! : canonicalBotRuntimeId(snapshot.botId)
    let resolvedSid = (snapshot.sessionId?.isEmpty == false) ? snapshot.sessionId! : resolvedRid
    return RuntimeSummary(
        runtimeId: resolvedRid,
        name: snapshot.name,
        cwd: snapshot.homeDir,
        status: snapshot.status,
        sessionId: resolvedSid,
        agentKind: "pi",
        botRole: "foreman"
    )
}

func isBotMainRuntime(_ runtime: RuntimeSummary, snapshot: HostBotSnapshotUi?) -> Bool {
    guard let snapshot, snapshot.enabled else { return false }
    let expectedRid = (snapshot.runtimeId?.isEmpty == false) ? snapshot.runtimeId! : canonicalBotRuntimeId(snapshot.botId)
    if runtime.runtimeId == expectedRid { return true }
    if let sid = snapshot.sessionId, !sid.isEmpty, runtime.sessionId == sid { return true }
    return false
}

func isAnyBotMainRuntime(_ runtime: RuntimeSummary, snapshot: HostBotSnapshotUi?) -> Bool {
    if runtime.botRole == "foreman" { return true }
    if runtime.runtimeId == "orbis-bot" || runtime.runtimeId.hasPrefix("orbis-bot:") { return true }
    if isBotMainRuntime(runtime, snapshot: snapshot) { return true }
    if let snapshot, snapshot.bots.contains(where: { bot in
        (!bot.runtimeId.isEmpty && runtime.runtimeId == bot.runtimeId) ||
            (bot.sessionId != nil && !bot.sessionId!.isEmpty && runtime.sessionId == bot.sessionId)
    }) { return true }
    return false
}

private func isExposedExternalMcpWorker(_ runtime: RuntimeSummary, snapshot: HostBotSnapshotUi?) -> Bool {
    guard let snapshot, !snapshot.enabled else { return false }
    let sid = runtime.sessionId
    let dirSid = runtime.directorySessionId
    return snapshot.items.contains { item in
        item.isGeminiMcp && !item.isWatched && (
            item.runtimeId == runtime.runtimeId ||
            (sid != nil && !sid!.isEmpty && item.sessionId == sid) ||
            (dirSid != nil && !dirSid!.isEmpty && item.sessionId == dirSid)
        )
    }
}

private func isExposedExternalMcpSession(_ sessionId: String?, snapshot: HostBotSnapshotUi?) -> Bool {
    guard let snapshot, !snapshot.enabled, let sessionId, !sessionId.isEmpty else { return false }
    let prefix = "codex-history:"
    let tail = sessionId.hasPrefix(prefix) ? String(sessionId.dropFirst(prefix.count)) : nil
    return snapshot.items.contains { item in
        item.isGeminiMcp && !item.isWatched && (
            item.sessionId == sessionId ||
            (tail != nil && item.sessionId == tail)
        )
    }
}

func isBotOwnedRuntime(_ runtime: RuntimeSummary, snapshot: HostBotSnapshotUi?) -> Bool {
    if runtime.botRole == "foreman" { return true }
    if isExposedExternalMcpWorker(runtime, snapshot: snapshot) { return false }
    if runtime.botRole == "worker" { return true }
    if runtime.botRole == "user" { return false }
    if isAnyBotMainRuntime(runtime, snapshot: snapshot) { return true }
    guard let snapshot else { return false }
    if runtime.runtimeId == snapshot.runtimeId || snapshot.managedRuntimeIds.contains(runtime.runtimeId) { return true }
    let sid = runtime.sessionId
    let dirSid = runtime.directorySessionId
    if let sid, !sid.isEmpty, (sid == snapshot.sessionId || snapshot.managedSessionIds.contains(sid)) { return true }
    if let dirSid, !dirSid.isEmpty, (dirSid == snapshot.sessionId || snapshot.managedSessionIds.contains(dirSid)) { return true }
    if snapshot.bots.contains(where: { bot in
        (!bot.runtimeId.isEmpty && runtime.runtimeId == bot.runtimeId) ||
            (sid != nil && !sid!.isEmpty && sid == bot.sessionId) ||
            (dirSid != nil && !dirSid!.isEmpty && dirSid == bot.sessionId)
    }) { return true }
    if snapshot.items.contains(where: { item in
        !item.isWatched && (
            item.runtimeId == runtime.runtimeId ||
            (runtime.sessionId != nil && item.sessionId == runtime.sessionId) ||
            (runtime.directorySessionId != nil && item.sessionId == runtime.directorySessionId)
        )
    }) { return true }
    return false
}

func isBotOwnedSession(sessionId: String?, cwd: String?, snapshot: HostBotSnapshotUi?) -> Bool {
    _ = cwd
    if let sessionId, !sessionId.isEmpty, (sessionId == "orbis-bot" || sessionId.hasPrefix("orbis-bot:")) { return true }
    if isExposedExternalMcpSession(sessionId, snapshot: snapshot) { return false }
    guard let snapshot else { return false }
    if let sessionId, !sessionId.isEmpty {
        if sessionId == snapshot.sessionId || snapshot.managedSessionIds.contains(sessionId) { return true }
        if snapshot.bots.contains(where: { $0.sessionId == sessionId || $0.runtimeId == sessionId }) { return true }
        let prefix = "codex-history:"
        if sessionId.hasPrefix(prefix) {
            let tail = String(sessionId.dropFirst(prefix.count))
            if tail == snapshot.sessionId || snapshot.managedSessionIds.contains(tail) || snapshot.bots.contains(where: { $0.sessionId == tail }) { return true }
            if snapshot.items.contains(where: { !$0.isWatched && $0.sessionId == tail }) { return true }
        }
        if snapshot.items.contains(where: { !$0.isWatched && $0.sessionId == sessionId }) { return true }
    }
    return false
}

func botTabBadgeTone(_ snapshot: HostBotSnapshotUi?) -> String? {
    guard let snapshot, snapshot.enabled else { return nil }
    let board = snapshot.workbench
    if board.personalCount > 0 || (board.needsYouCount == 0 && (snapshot.needsYouCount > 0 || snapshot.status == "needs_you")) { return "warning" }
    if snapshot.runningCount > 0 || snapshot.status == "running" { return "running" }
    return nil
}

func parseHostBotActivated(_ raw: [String: Any]?) -> HostBotActivatedUi? {
    guard let raw else { return nil }
    return HostBotActivatedUi(sessionId: raw["sessionId"] as? String, runtimeId: raw["runtimeId"] as? String)
}

func buildHostBotReadMessage(protocolVersion: Int, requestId: String, botId: String? = nil) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.read", "protocolVersion": protocolVersion, "requestId": requestId]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    return m
}

func buildHostBotCreateMessage(protocolVersion: Int, requestId: String, name: String? = nil, templateId: String? = nil, soul: String? = nil, avatarColor: String? = nil, avatarId: String? = nil, projectDirs: [String]? = nil, engineKind: String? = nil) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.create", "protocolVersion": protocolVersion, "requestId": requestId]
    if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { m["name"] = name.trimmingCharacters(in: .whitespacesAndNewlines) }
    if let templateId, !templateId.isEmpty { m["templateId"] = templateId }
    if let soul, !soul.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { m["soul"] = soul }
    if let avatarColor, !avatarColor.isEmpty { m["avatarColor"] = avatarColor }
    if let avatarId, !avatarId.isEmpty { m["avatarId"] = avatarId }
    if let projectDirs {
        let cleaned = projectDirs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if !cleaned.isEmpty { m["projectDirs"] = cleaned }
    }
    if let engineKind {
        let trimmed = engineKind.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { m["engineKind"] = trimmed }
    }
    return m
}

func buildHostBotDeleteMessage(protocolVersion: Int, requestId: String, botId: String) -> [String: Any] {
    ["type": "host.bot.delete", "protocolVersion": protocolVersion, "requestId": requestId, "botId": botId]
}

func buildHostBotOpenMessage(protocolVersion: Int, requestId: String, prompt: String? = nil, botId: String? = nil) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.open", "protocolVersion": protocolVersion, "requestId": requestId]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    if let prompt, !prompt.isEmpty { m["prompt"] = prompt }
    return m
}

func buildHostBotConfigureMessage(
    protocolVersion: Int, requestId: String, expectedRevision: Int,
    soul: String? = nil, memory: String? = nil,
    memoryTopics: [HostBotMemoryTopicPatch]? = nil,
    decisionMode: String? = nil,
    allowApprovalDelegation: Bool? = nil,
    autoTidyUp: Bool? = nil,
    lookAroundEnabled: Bool? = nil,
    lookAroundIntervalMinutes: Int? = nil,
    modelId: String? = nil,
    thinkingLevel: String? = nil,
    avatarId: String? = nil,
    projectDirs: [String]? = nil,
    botId: String? = nil,
    codexWorkerPermissions: [String: String]? = nil,
    engineKind: String? = nil,
    dispatchPool: BotDispatchPoolConfigUi? = nil
) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.configure", "protocolVersion": protocolVersion, "requestId": requestId, "expectedRevision": expectedRevision]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    if let soul { m["soul"] = soul }
    if let memory { m["memory"] = memory }
    if let memoryTopics, !memoryTopics.isEmpty {
        m["memoryTopics"] = memoryTopics.map { patch -> [String: Any] in
            var row: [String: Any] = ["topic": patch.topic]
            row["content"] = patch.content ?? NSNull()
            return row
        }
    }
    if let codexWorkerPermissions { m["codexWorkerPermissions"] = codexWorkerPermissions.filter { !$0.value.isEmpty } }
    if let mode = parseDecisionMode(decisionMode) { m["decisionMode"] = mode }
    if let allowApprovalDelegation { m["allowApprovalDelegation"] = allowApprovalDelegation }
    if let autoTidyUp { m["autoTidyUp"] = autoTidyUp }
    if let lookAroundEnabled { m["lookAroundEnabled"] = lookAroundEnabled }
    if let lookAroundIntervalMinutes { m["lookAroundIntervalMinutes"] = lookAroundIntervalMinutes }
    if let modelId {
        if modelId == botModelAutoSentinel {
            m["modelId"] = NSNull()
        } else if !modelId.isEmpty {
            m["modelId"] = modelId
        }
    }
    if let thinkingLevel { m["thinkingLevel"] = thinkingLevel }
    if let avatarId, !avatarId.isEmpty { m["avatarId"] = avatarId }
    if let projectDirs {
        m["projectDirs"] = projectDirs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }
    if let engineKind {
        let trimmed = engineKind.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { m["engineKind"] = trimmed }
    }
    if let dispatchPool {
        var poolObj: [String: Any] = [:]
        if let enabledAgents = dispatchPool.enabledAgents {
            poolObj["enabledAgents"] = enabledAgents
        } else {
            poolObj["enabledAgents"] = NSNull()
        }
        if let allowedModels = dispatchPool.allowedModels, !allowedModels.isEmpty {
            poolObj["allowedModels"] = allowedModels
        } else {
            poolObj["allowedModels"] = NSNull()
        }
        if let dw = dispatchPool.defaultWorker, !dw.agentKind.isEmpty {
            var dwObj: [String: Any] = ["agentKind": dw.agentKind]
            if let model = dw.model, !model.isEmpty { dwObj["model"] = model }
            if let thinking = dw.thinking, !thinking.isEmpty { dwObj["thinking"] = thinking }
            poolObj["defaultWorker"] = dwObj
        } else {
            poolObj["defaultWorker"] = NSNull()
        }
        m["dispatchPool"] = poolObj
    }
    return m
}

func buildHostBotResetMessage(protocolVersion: Int, requestId: String, botId: String? = nil) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.reset", "protocolVersion": protocolVersion, "requestId": requestId]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    return m
}

func buildHostBotDismissMessage(protocolVersion: Int, requestId: String, itemId: String? = nil, clearCompleted: Bool? = nil, botId: String? = nil) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.item.dismiss", "protocolVersion": protocolVersion, "requestId": requestId]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    if let itemId, !itemId.isEmpty { m["itemId"] = itemId }
    if let clearCompleted { m["clearCompleted"] = clearCompleted }
    return m
}

func buildHostBotWatchMessage(protocolVersion: Int, requestId: String, runtimeId: String, watch: Bool, botId: String? = nil) -> [String: Any] {
    var m: [String: Any] = ["type": "host.bot.watch", "protocolVersion": protocolVersion, "requestId": requestId, "runtimeId": runtimeId, "watch": watch]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    return m
}

func buildHostBotRespondMessage(
    protocolVersion: Int,
    requestId: String,
    itemId: String,
    actionRequestId: String,
    decision: String,
    optionId: String? = nil,
    note: String? = nil,
    botId: String? = nil
) -> [String: Any] {
    var m: [String: Any] = [
        "type": "host.bot.respond",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "itemId": itemId,
        "actionRequestId": actionRequestId,
        "decision": decision,
    ]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    if let optionId, !optionId.isEmpty { m["optionId"] = optionId }
    if let note, !note.isEmpty { m["note"] = note }
    return m
}

func buildHostBotDecisionRespondMessage(
    protocolVersion: Int,
    requestId: String,
    decisionId: String,
    action: String,
    optionIds: [String]? = nil,
    note: String? = nil,
    botId: String? = nil
) -> [String: Any] {
    var m: [String: Any] = [
        "type": "host.bot.decision.respond",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "decisionId": decisionId,
        "action": action,
    ]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    if let optionIds, !optionIds.isEmpty { m["optionIds"] = optionIds }
    if let note {
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { m["note"] = trimmed }
    }
    return m
}

func buildHostBotControlMessage(
    protocolVersion: Int,
    requestId: String,
    action: String,
    itemId: String? = nil,
    groupId: String? = nil,
    nodeId: String? = nil,
    memoryEntry: String? = nil,
    force: Bool? = nil,
    botId: String? = nil,
    agentKind: String? = nil,
    scheduleId: String? = nil,
    enabled: Bool? = nil,
    schedule: [String: Any]? = nil
) -> [String: Any] {
    var m: [String: Any] = [
        "type": "host.bot.control",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "action": action,
    ]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    if let itemId, !itemId.isEmpty { m["itemId"] = itemId }
    if let groupId, !groupId.isEmpty { m["groupId"] = groupId }
    if let nodeId, !nodeId.isEmpty { m["nodeId"] = nodeId }
    if let agentKind, !agentKind.isEmpty { m["agentKind"] = agentKind }
    if let memoryEntry, !memoryEntry.isEmpty { m["memoryEntry"] = memoryEntry }
    if let force { m["force"] = force }
    if let scheduleId {
        let trimmed = scheduleId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { m["scheduleId"] = trimmed }
    }
    if let enabled { m["enabled"] = enabled }
    if let schedule { m["schedule"] = schedule }
    return m
}

func buildHostBotConnectorUpsertMessage(
    protocolVersion: Int,
    requestId: String,
    expectedRevision: Int,
    botId: String? = nil,
    connector: [String: Any]
) -> [String: Any] {
    var m: [String: Any] = [
        "type": "host.bot.connector.upsert",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "expectedRevision": expectedRevision,
    ]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    for key in ["connectorId", "config", "access", "label", "enabled", "secrets", "rotateSigningSecret"] {
        m[key] = connector[key]
    }
    return m
}

func buildHostBotConnectorRemoveMessage(
    protocolVersion: Int,
    requestId: String,
    expectedRevision: Int,
    connectorId: String,
    botId: String? = nil
) -> [String: Any] {
    var m: [String: Any] = [
        "type": "host.bot.connector.remove",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "connectorId": connectorId,
        "expectedRevision": expectedRevision,
    ]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    return m
}

func buildHostBotConnectorTestMessage(
    protocolVersion: Int,
    requestId: String,
    botId: String? = nil,
    connectorId: String? = nil,
    connector: [String: Any]? = nil
) -> [String: Any] {
    var m: [String: Any] = [
        "type": "host.bot.connector.test",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
    ]
    if let botId, !botId.isEmpty { m["botId"] = botId }
    if let connectorId, !connectorId.isEmpty { m["connectorId"] = connectorId }
    // Tests accept only the identity, public settings and write-only patch, never mutation fields.
    if let connector {
        m["config"] = connector["config"]
        m["secrets"] = connector["secrets"]
    }
    return m
}

func pendingWinnerCandidates(_ group: BotCollabGroupUi) -> [BotCollabNodeUi] {
    let byId = Dictionary(uniqueKeysWithValues: group.nodes.map { ($0.nodeId, $0) })
    for gate in group.nodes where gate.joinMode == "pick_one" && gate.status == "queued" && (gate.selectedUpstreamId ?? "").isEmpty {
        let deps = gate.dependsOn.compactMap { byId[$0] }
        if !deps.isEmpty && deps.allSatisfy({ ["completed", "failed", "skipped"].contains($0.status) }) {
            let completed = deps.filter { $0.status == "completed" }
            if !completed.isEmpty { return completed }
        }
    }
    let pickOneTargets = Set(group.nodes.filter { $0.joinMode == "pick_one" }.flatMap(\.dependsOn))
    let freeContestants = group.nodes.filter { $0.role == "contestant" && !pickOneTargets.contains($0.nodeId) }
    if (group.mode == "race" || freeContestants.count >= 2) && freeContestants.count >= 2 && (group.winnerNodeId ?? "").isEmpty {
        if freeContestants.allSatisfy({ ["completed", "failed", "skipped"].contains($0.status) }) {
            return freeContestants.filter { $0.status == "completed" }
        }
    }
    return []
}

func pendingEscalatedReviewer(_ group: BotCollabGroupUi) -> BotCollabNodeUi? {
    group.nodes.first {
        !$0.isDispatchNode && $0.status == "needs_you" && ($0.role == "reviewer" || ($0.reworkTargetNodeId?.isEmpty == false))
    }
}

func parseBotCollabGroups(_ rawList: [[String: Any]]?) -> [BotCollabGroupUi] {
    (rawList ?? []).compactMap { g in
        guard let groupId = g["groupId"] as? String,
              let title = g["title"] as? String,
              let mode = g["mode"] as? String,
              let status = g["status"] as? String else { return nil }
        let nodes: [BotCollabNodeUi] = (g["nodes"] as? [[String: Any]] ?? []).compactMap { n in
            guard let nodeId = n["nodeId"] as? String,
                  let nTitle = n["title"] as? String,
                  let role = n["role"] as? String,
                  let agentKind = n["agentKind"] as? String,
                  let nStatus = n["status"] as? String else { return nil }
            let reworkObj = n["reworkTarget"] as? [String: Any]
            return BotCollabNodeUi(
                nodeId: nodeId,
                itemId: n["itemId"] as? String,
                title: nTitle,
                role: role,
                agentKind: agentKind,
                status: nStatus,
                layer: asInt64Bot(n["layer"]).map(Int.init) ?? 0,
                dependsOn: n["dependsOn"] as? [String] ?? [],
                joinMode: n["joinMode"] as? String ?? "all",
                branch: n["branch"] as? String,
                cwd: n["cwd"] as? String,
                round: asInt64Bot(n["round"]).map(Int.init) ?? 1,
                activityLog: Array((n["activityLog"] as? [String] ?? []).suffix(12)),
                activitySummary: n["activitySummary"] as? String,
                summary: n["summary"] as? String,
                diffAdditions: asInt64Bot(n["diffAdditions"]).map(Int.init),
                diffDeletions: asInt64Bot(n["diffDeletions"]).map(Int.init),
                verdict: n["verdict"] as? String,
                workspaceFrom: n["workspaceFrom"] as? String,
                readOnly: (n["readOnly"] as? Bool) ?? (role == "reviewer"),
                reworkTargetNodeId: reworkObj?["nodeId"] as? String,
                reworkMaxRounds: asInt64Bot(reworkObj?["maxRounds"]).map(Int.init),
                selectedUpstreamId: n["selectedUpstreamId"] as? String,
                updatedAt: asInt64Bot(n["updatedAt"]) ?? 0
            )
        }
        let edges: [BotCollabEdgeUi] = (g["edges"] as? [[String: Any]] ?? []).compactMap { e in
            guard let fromId = e["fromNodeId"] as? String,
                  let toId = e["toNodeId"] as? String,
                  let kind = e["kind"] as? String else { return nil }
            return BotCollabEdgeUi(
                fromNodeId: fromId,
                toNodeId: toId,
                kind: kind,
                label: e["label"] as? String,
                active: e["active"] as? Bool ?? false
            )
        }
        let artifacts: [BotCollabArtifactUi] = (g["sharedArtifacts"] as? [[String: Any]] ?? []).compactMap { a in
            guard let id = a["id"] as? String,
                  let nodeId = a["nodeId"] as? String,
                  let kind = a["kind"] as? String,
                  let summary = a["summary"] as? String else { return nil }
            return BotCollabArtifactUi(
                id: id,
                nodeId: nodeId,
                kind: kind,
                summary: summary,
                files: a["files"] as? [String] ?? [],
                verdict: a["verdict"] as? String,
                createdAt: asInt64Bot(a["createdAt"]) ?? 0
            )
        }
        return BotCollabGroupUi(
            groupId: groupId,
            title: title,
            mode: mode,
            status: status,
            repoPath: g["repoPath"] as? String ?? "",
            maxRounds: asInt64Bot(g["maxRounds"]).map(Int.init) ?? 3,
            currentRound: asInt64Bot(g["currentRound"]).map(Int.init) ?? 1,
            winnerNodeId: g["winnerNodeId"] as? String,
            nodes: nodes,
            edges: edges,
            sharedArtifacts: artifacts,
            createdAt: asInt64Bot(g["createdAt"]) ?? 0,
            updatedAt: asInt64Bot(g["updatedAt"]) ?? 0
        )
    }
}

struct OrbisBotChatIdentity: Equatable {
    let name: String
    let avatarId: String
}

func resolveBotChatIdentity(
    runtimeId: String?,
    runtime: RuntimeSummary?,
    snapshot snap: HostBotSnapshotUi?,
    forceBot: Bool = false
) -> OrbisBotChatIdentity? {
    let matchedBot = snap?.bots.first(where: { bot in
        (runtime.map { isBotSummaryRuntime($0, bot: bot) } ?? false) ||
            (!(runtimeId ?? "").isEmpty && bot.runtimeId == runtimeId)
    })
    let isBot = forceBot ||
        matchedBot != nil ||
        (runtime.map { isAnyBotMainRuntime($0, snapshot: snap) } ?? false) ||
        (runtimeId == "orbis-bot" || (runtimeId?.hasPrefix("orbis-bot:") == true))
    guard isBot else { return nil }
    let trimmedBotName = matchedBot?.name.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedSnapName = snap?.name.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedName = (trimmedBotName?.isEmpty == false ? trimmedBotName : nil)
        ?? (trimmedSnapName?.isEmpty == false ? trimmedSnapName : nil)
        ?? "Orbis Bot"
    let resolvedAvatar = resolvedBotAvatarId(matchedBot?.avatarId ?? snap?.avatarId)
    return OrbisBotChatIdentity(name: resolvedName, avatarId: resolvedAvatar)
}

func projectOptimisticBotSnapshot(
    current: HostBotSnapshotUi?,
    cachedById: [String: HostBotSnapshotUi],
    targetBotId: String
) -> HostBotSnapshotUi? {
    guard let curSnap = current else { return nil }
    let trimmed = targetBotId.trimmingCharacters(in: .whitespacesAndNewlines)
    let target = trimmed.isEmpty ? "default" : trimmed
    let summary = curSnap.bots.first(where: { $0.id == target })
    let cached = cachedById[target]
    if summary == nil && cached == nil { return nil }

    let defaultRid = target == "default" ? "orbis-bot" : "orbis-bot:\(target)"
    let resolvedRid = (summary?.runtimeId.isEmpty == false ? summary?.runtimeId : nil)
        ?? (cached?.runtimeId?.isEmpty == false ? cached?.runtimeId : nil)
        ?? defaultRid
    let resolvedSid = (summary?.sessionId?.isEmpty == false ? summary?.sessionId : nil)
        ?? (cached?.sessionId?.isEmpty == false ? cached?.sessionId : nil)
        ?? resolvedRid

    return HostBotSnapshotUi(
        revision: cached?.revision ?? 0,
        enabled: summary?.enabled ?? cached?.enabled ?? true,
        allowApprovalDelegation: cached?.allowApprovalDelegation ?? curSnap.allowApprovalDelegation,
        autoTidyUp: cached?.autoTidyUp ?? curSnap.autoTidyUp,
        lookAroundEnabled: cached?.lookAroundEnabled ?? curSnap.lookAroundEnabled,
        lookAroundIntervalMinutes: cached?.lookAroundIntervalMinutes ?? curSnap.lookAroundIntervalMinutes,
        name: (summary?.name.isEmpty == false ? summary?.name : nil) ?? cached?.name ?? curSnap.name,
        availableAgents: cached?.availableAgents.isEmpty == false ? cached!.availableAgents : curSnap.availableAgents,
        homeDir: (summary?.homeDir?.isEmpty == false ? summary?.homeDir : nil) ?? cached?.homeDir ?? curSnap.homeDir,
        worktreeRoot: cached?.worktreeRoot ?? curSnap.worktreeRoot,
        sessionId: resolvedSid,
        runtimeId: resolvedRid,
        status: summary?.status ?? cached?.status ?? "idle",
        soul: cached?.soul ?? "",
        memory: cached?.memory ?? "",
        memoryTopics: cached?.memoryTopics ?? [],
        runningCount: summary?.runningCount ?? cached?.runningCount ?? 0,
        needsYouCount: summary?.needsYouCount ?? cached?.needsYouCount ?? 0,
        items: cached?.items ?? [],
        managedRuntimeIds: curSnap.managedRuntimeIds.union([resolvedRid]),
        managedSessionIds: curSnap.managedSessionIds.union([resolvedSid]),
        modelLabel: cached != nil ? cached?.modelLabel : summary?.modelLabel,
        modelReady: cached?.modelReady ?? true,
        thinkingLevel: cached?.thinkingLevel ?? "medium",
        deskDigest: cached?.deskDigest,
        settledRecords: cached?.settledRecords ?? [],
        collabGroups: cached?.collabGroups ?? [],
        asyncDecisions: cached?.asyncDecisions ?? [],
        schedules: cached?.schedules ?? [],
        botId: target,
        specialty: summary?.specialty ?? cached?.specialty,
        avatarColor: summary?.avatarColor ?? cached?.avatarColor,
        avatarId: summary?.avatarId ?? cached?.avatarId,
        isDefault: summary?.isDefault ?? (target == "default"),
        bots: curSnap.bots,
        templates: curSnap.templates.isEmpty ? (cached?.templates ?? []) : curSnap.templates,
        decisionMode: summary?.decisionMode ?? cached?.decisionMode,
        projectDirs: summary != nil ? summary!.projectDirs : (cached?.projectDirs ?? []),
        knownDirectories: curSnap.knownDirectories.isEmpty ? (cached?.knownDirectories ?? []) : curSnap.knownDirectories,
        modelId: cached?.modelId,
        availableModels: curSnap.availableModels.isEmpty ? (cached?.availableModels ?? []) : curSnap.availableModels,
        codexWorkerPermissionSettings: cached?.codexWorkerPermissionSettings ?? [],
        dispatchPool: cached?.dispatchPool,
        engineKind: cached?.engineKind ?? summary?.engineKind ?? "orbis",
        connectors: cached?.connectors ?? [],
        availableEngines: curSnap.availableEngines.isEmpty ? (cached?.availableEngines ?? defaultBotEngineOptions) : curSnap.availableEngines
    )
}

func botPathBasename(_ path: String) -> String {
    let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/\\"))
    guard !trimmed.isEmpty else { return "project" }
    let parts = trimmed.split(whereSeparator: { $0 == "/" || $0 == "\\" })
    return parts.last.map(String.init) ?? trimmed
}

func formatBotProjectScope(_ dirs: [String]) -> String? {
    let cleaned = dirs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    guard !cleaned.isEmpty else { return nil }
    if cleaned.count == 1 { return botPathBasename(cleaned[0]) }
    if cleaned.count == 2 { return "\(botPathBasename(cleaned[0])) · \(botPathBasename(cleaned[1]))" }
    return L10n.tr("{0} · {1} 等 {2} 个目录", botPathBasename(cleaned[0]), botPathBasename(cleaned[1]), "\(cleaned.count)")
}

/// Freeze the host, Bot and ordered scope while the user reviews the exact folder.
/// A missing scope on a legacy/optimistic snapshot is NOT an empty (all workspaces) scope.
struct BotFolderTarget: Equatable {
    let hostId: String
    let runtimeId: String
    let botId: String
    let name: String
    let revision: Int
    let dirs: [String]
    let currentPath: String
    private let windowsHost: Bool

    init?(hostId: String?, runtimeId: String?, snapshot: HostBotSnapshotUi?, currentPath: String) {
        guard let hostId, !hostId.isEmpty, let snapshot, snapshot.enabled, snapshot.hasProjectDirs,
              !snapshot.botId.isEmpty, snapshot.isDefault == (snapshot.botId == "default"),
              let runtimeId, runtimeId == canonicalBotRuntimeId(snapshot.botId),
              snapshot.runtimeId == nil || snapshot.runtimeId == runtimeId else { return nil }
        windowsHost = Self.windowsAbsolute(snapshot.homeDir) || Self.windowsAbsolute(currentPath)
        self.hostId = hostId
        self.runtimeId = runtimeId
        botId = snapshot.botId
        name = snapshot.name
        revision = snapshot.revision
        dirs = snapshot.projectDirs
        self.currentPath = currentPath
        guard pathKey(currentPath) != nil else { return nil }
    }

    // A leading // alone is ambiguous: on Unix it is an ordinary absolute path.
    private static func windowsAbsolute(_ path: String) -> Bool {
        path.hasPrefix(#"\\"#) || path.range(of: #"^[a-zA-Z]:[\\/]"#, options: .regularExpression) != nil
    }

    // Compare Host paths, not local file URLs. Never rewrite the spelling sent to the Host.
    func pathKey(_ path: String) -> String? {
        guard !path.isEmpty, path.utf16.count <= 4096, !path.contains("\0"),
              path == path.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        let unc = path.hasPrefix(#"\\"#) || (windowsHost && path.hasPrefix("//"))
        let windows = unc || Self.windowsAbsolute(path)
        guard windows || path.hasPrefix("/") else { return nil }
        let value = windows ? path.replacingOccurrences(of: "\\", with: "/").lowercased() : path
        let parts = value.split(separator: "/")
        guard !parts.contains("."), !parts.contains("..") else { return nil }
        if unc && (parts.count < 2 || value.hasPrefix("///") || parts.first == "?") { return nil }
        return (unc ? "unc:" : windows ? "win:" : "/") + parts.joined(separator: "/")
    }

    func disabledReason(_ path: String) -> String? {
        guard let key = pathKey(path) else { return L10n.tr("目录不可读") }
        if dirs.contains(where: { pathKey($0) == key }) { return L10n.tr("已是负责目录") }
        if dirs.count >= 16 { return L10n.tr("负责目录已达 16 个") }
        return nil
    }
}

struct BotFolderSave: Equatable, Identifiable {
    let id = "host-bot:scope:" + UUID().uuidString
    let target: BotFolderTarget
    let path: String
    var feedback: String?
    var pending: Bool { feedback == nil }
    var dirs: [String] { target.dirs + [path] }

    // Windows resolves slash spelling and adds a trailing separator to UNC roots.
    // Compare each position, but keep the Host's original strings in the snapshot.
    func matchesScope(_ actual: [String]) -> Bool {
        let expected = dirs
        return actual.count == expected.count && zip(expected, actual).allSatisfy { lhs, rhs in
            guard let key = target.pathKey(lhs) else { return false }
            return key == target.pathKey(rhs)
        }
    }

    var confirmation: String {
        let note = target.dirs.isEmpty
            ? L10n.tr("当前负责全部工作区。添加后，负责范围将缩小为仅此目录。")
            : L10n.tr("将保留已有负责目录，并加入以下目录。")
        return "\(target.name) (\(target.botId))\n\n\(note)\n\n\(path)"
    }
}
