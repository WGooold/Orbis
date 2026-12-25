import Foundation
import Combine
import CoreFoundation

// Public, bounded Host facts only. Native configuration and credentials stay on the Host.
indirect enum HostJSON: Codable, Equatable {
    case object([String: HostJSON]), array([HostJSON]), string(String), number(Double), bool(Bool), null
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let bool = try? value.decode(Bool.self) { self = .bool(bool) }
        else if let number = try? value.decode(Double.self) { self = .number(number) }
        else if let string = try? value.decode(String.self) { self = .string(string) }
        else if let array = try? value.decode([HostJSON].self) { self = .array(array) }
        else { self = .object(try value.decode([String: HostJSON].self)) }
    }
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .object(let object): try value.encode(object)
        case .array(let array): try value.encode(array)
        case .string(let string): try value.encode(string)
        case .number(let number): try value.encode(number)
        case .bool(let bool): try value.encode(bool)
        case .null: try value.encodeNil()
        }
    }
    subscript(_ key: String) -> HostJSON { if case .object(let object) = self { return object[key] ?? .null }; return .null }
    var array: [HostJSON] { if case .array(let array) = self { return array }; return [] }
    var isArray: Bool { if case .array = self { return true }; return false }
    var string: String? { if case .string(let string) = self { return string }; return nil }
    var bool: Bool? { if case .bool(let bool) = self { return bool }; return nil }
    var number: Double? { if case .number(let number) = self { return number }; return nil }
    var object: [String: HostJSON]? { if case .object(let object) = self { return object }; return nil }
    func decoded<T: Decodable>(_ type: T.Type = T.self) -> T? {
        guard let data = try? JSONEncoder().encode(self) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }
    var integer: Int64? {
        guard let number, number.isFinite, number >= 0, number <= 9_007_199_254_740_991, number.rounded() == number else { return nil }
        return Int64(number)
    }
}

// Public Host backends projection. A missing row means the Host has not advertised OpenCode.
struct OpenCodeAvailability: Equatable {
    let ready: Bool
    let reason: String?
    let launchable: Bool
    var canStart: Bool { ready || launchable }

    init?(backends: HostJSON) {
        guard let row = backends.array.first(where: { $0["kind"].string == "opencode" }),
              let ready = row["ready"].bool else { return nil }
        self.ready = ready
        reason = row["reason"].string
        launchable = row["launchable"].bool == true
    }

    var message: String? {
        guard !canStart else { return nil }
        switch reason {
        case "service_not_found": return L10n.tr("OpenCode 共享服务未运行。请在电脑上启动 OpenCode。")
        case "unsupported_version": return L10n.tr("OpenCode 版本不兼容。请在电脑上使用 Host 支持的版本。")
        case "invalid_endpoint": return L10n.tr("OpenCode 服务注册地址无效。请检查电脑上的 OpenCode 服务配置。")
        case "connection_failed": return L10n.tr("Host 无法连接 OpenCode 共享服务。请检查电脑上的服务状态和认证配置。")
        case "event_stream_unavailable": return L10n.tr("OpenCode 实时连接未就绪。请稍后再试。")
        default: return L10n.tr("OpenCode 当前不可用。请检查电脑上的服务状态。")
        }
    }

    /// Surface OpenCode's unavailable reason only when OpenCode itself is selected in the draft card.
    static func draftNotice(selectedAgent: String, availability: OpenCodeAvailability?) -> String? {
        selectedAgent == "opencode" ? availability?.message : nil
    }
}

struct DraftAgentReconciliation: Equatable {
    let agent: String
    let allowUnavailableOpenCode: Bool
    let shouldPersist: Bool
}

func reconcileDraftAgent(
    current: String,
    allowed: [String],
    choices: [String],
    showsOpenCode: Bool,
    allowUnavailableOpenCode: Bool,
    preferLaunchable: Bool,
    familyOf: (String) -> String
) -> DraftAgentReconciliation {
    if allowed.contains(current) {
        return DraftAgentReconciliation(agent: current, allowUnavailableOpenCode: current == "opencode", shouldPersist: true)
    }
    if !preferLaunchable && allowUnavailableOpenCode && current == "opencode" && showsOpenCode {
        return DraftAgentReconciliation(agent: current, allowUnavailableOpenCode: true, shouldPersist: false)
    }
    if let first = allowed.first {
        return DraftAgentReconciliation(agent: first, allowUnavailableOpenCode: false, shouldPersist: true)
    }
    let family = familyOf(current)
    if !choices.contains(family), let first = choices.first {
        return DraftAgentReconciliation(agent: first, allowUnavailableOpenCode: first == "opencode" && showsOpenCode, shouldPersist: false)
    }
    return DraftAgentReconciliation(agent: current, allowUnavailableOpenCode: current == "opencode" && showsOpenCode, shouldPersist: false)
}

struct HostDomain: Decodable, Equatable {
    let domain: String
    let modelEpoch: String
    let revision: Int64
    let availability: String
    let completeness: String
    let source: Source
    let checkedAt: Int64
    let value: HostJSON
    let projectionComplete: Bool?
    struct Source: Decodable, Equatable {
        let producer: String
        let sourceId: String
        let sourceEpoch: String
        let sourceRevision: Int64
    }
    var valid: Bool {
        !modelEpoch.isEmpty && revision >= 0 && checkedAt >= 0 &&
        ["ready", "unknown", "unavailable"].contains(availability) && ["complete", "partial", "unknown"].contains(completeness) &&
        ["native", "adapter", "host"].contains(source.producer) && !source.sourceId.isEmpty && !source.sourceEpoch.isEmpty && source.sourceRevision >= 0
    }
    func sameFacts(as other: HostDomain) -> Bool {
        revision == other.revision && modelEpoch == other.modelEpoch && value == other.value && availability == other.availability &&
        completeness == other.completeness && source == other.source && projectionComplete == other.projectionComplete
    }
}

/// FT-G06: exact-baseline edits are expanded before the ordinary atomic projection.
enum StateDeltas {
    enum Failure: Error { case invalid }
    private static func integer(_ value: Any?) -> Int64? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, number.doubleValue >= 0, number.doubleValue <= 9_007_199_254_740_991,
              number.doubleValue.rounded() == number.doubleValue else { return nil }
        return number.int64Value
    }
    static func expand(_ raw: [String: Any], old: HostDomain?, epoch: String) throws -> [String: Any]? {
        guard let delta = raw["delta"] as? [String: Any] else { return raw }
        guard let old, old.modelEpoch == epoch, let revision = integer(raw["revision"]) else { throw Failure.invalid }
        if revision <= old.revision { return nil }
        guard integer(delta["baseRevision"]) == old.revision,
              let source = raw["source"] as? [String: Any], source["producer"] as? String == old.source.producer,
              source["sourceId"] as? String == old.source.sourceId, source["sourceEpoch"] as? String == old.source.sourceEpoch,
              let edits = delta["operations"] as? [[String: Any]], (1...256).contains(edits.count) else { throw Failure.invalid }
        let value = try apply(old.value, edits: edits)
        let data = try JSONEncoder().encode(value)
        guard data.count <= 4 * 1024 * 1024 else { throw Failure.invalid }
        var result = raw; result["delta"] = nil
        result["value"] = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]); return result
    }
    static func apply(_ root: HostJSON, edits: [[String: Any]]) throws -> HostJSON {
        guard (1...256).contains(edits.count) else { throw Failure.invalid }
        var value = root
        for edit in edits {
            guard let path = edit["path"] as? [String], path.count <= 32, let op = edit["op"] as? String else { throw Failure.invalid }
            func decoded(_ object: Any?) throws -> HostJSON {
                guard let object, let data = try? JSONSerialization.data(withJSONObject: object, options: [.fragmentsAllowed]),
                      let value = try? JSONDecoder().decode(HostJSON.self, from: data) else { throw Failure.invalid }; return value
            }
            func change(_ current: HostJSON, _ depth: Int) throws -> HostJSON {
                if depth == path.count {
                    if op == "set" { return try decoded(edit["value"]) }
                    if op == "append" {
                        guard case .string(let text) = current, let suffix = edit["text"] as? String else { throw Failure.invalid }
                        return .string(text + suffix)
                    }
                    guard op == "splice", case .array(var items) = current, let index = edit["index"] as? Int,
                          let count = edit["deleteCount"] as? Int, index >= 0, index <= items.count, count >= 0, count <= items.count - index,
                          case .array(let added) = try decoded(edit["items"]) else { throw Failure.invalid }
                    items.replaceSubrange(index..<(index + count), with: added); return .array(items)
                }
                let key = path[depth]
                switch current {
                case .object(var object):
                    if depth == path.count - 1, op == "remove" {
                        guard object.removeValue(forKey: key) != nil else { throw Failure.invalid }
                    } else if depth == path.count - 1, op == "set" { object[key] = try decoded(edit["value"]) }
                    else { guard let child = object[key] else { throw Failure.invalid }; object[key] = try change(child, depth + 1) }
                    return .object(object)
                case .array(var items):
                    guard let index = Int(key), String(index) == key, items.indices.contains(index) else { throw Failure.invalid }
                    items[index] = try change(items[index], depth + 1); return .array(items)
                default: throw Failure.invalid
                }
            }
            value = try change(value, 0)
        }
        return value
    }

}

struct AgentProvider: Identifiable, Hashable {
    let id: String
    let kind: String
    let name: String
    let enabled: Bool
    let additive: Bool
    let globalDefault: Bool
    var subscriptionSupported = false
    var official = false
    var removable: Bool { kind == "pi" && enabled && additive }
    var confirmation: String {
        if additive { return enabled && globalDefault ? L10n.tr("将移除全局默认供应商，需重新选择模型") : "" }
        return L10n.tr("已有会话需要重新打开。")
    }
}

struct SubscriptionQuota: Decodable {
    struct Window: Decodable, Identifiable {
        let name: String
        let remainingPercent: Double?
        let resetsAt: Int64?
        var id: String { name }
        var title: String { name == "five_hour" ? L10n.tr("5 小时配额") : L10n.tr("周配额") }
        var valid: Bool {
            ["five_hour", "seven_day"].contains(name) &&
            (remainingPercent.map { $0.isFinite && (0...100).contains($0) } ?? true) &&
            (resetsAt.map { $0 >= 0 } ?? true)
        }
    }
    struct Pool: Decodable, Identifiable {
        let id: String
        let label: String
        let windows: [Window]
        var valid: Bool {
            !id.isEmpty && id.count <= 256 && !label.isEmpty && label.count <= 128 && windows.count == 2 &&
            Set(windows.map(\.name)) == ["five_hour", "seven_day"] && windows.allSatisfy(\.valid)
        }
    }
    let checkedAt: Int64
    let windows: [Window]
    let pools: [Pool]?
    var valid: Bool {
        checkedAt >= 0 && windows.count == 2 && Set(windows.map(\.name)) == ["five_hour", "seven_day"] &&
        windows.allSatisfy(\.valid) && (pools.map { $0.count <= 32 && Set($0.map(\.id)).count == $0.count && $0.allSatisfy(\.valid) } ?? true)
    }
}

func subscriptionQuotaResetCountdown(resetsAt: Int64, now: Date) -> String {
    let remainingSeconds = max(0, Double(resetsAt) / 1_000 - now.timeIntervalSince1970)
    guard remainingSeconds > 0 else { return L10n.tr("即将重置") }

    let totalMinutes = Int64(ceil(remainingSeconds / 60))
    let days = totalMinutes / (24 * 60)
    let hours = totalMinutes % (24 * 60) / 60
    let minutes = totalMinutes % 60
    let duration: String
    if days > 0 {
        duration = [L10n.tr("{0}天", days), hours > 0 ? L10n.tr("{0}小时", hours) : nil]
            .compactMap { $0 }.joined(separator: " ")
    } else if hours > 0 {
        duration = [L10n.tr("{0}小时", hours), minutes > 0 ? L10n.tr("{0}分钟", minutes) : nil]
            .compactMap { $0 }.joined(separator: " ")
    } else {
        duration = L10n.tr("{0}分钟", max(1, totalMinutes))
    }
    return L10n.tr("重置倒计时 {0}", duration)
}

struct ProviderQuotaSnapshot {
    let providerId: String
    let quota: SubscriptionQuota?
    let error: String?
}

struct HostDiagnostic: Decodable, Identifiable {
    let recordId: String
    let hostId: String?
    let category: String
    let severity: String
    let message: String
    let at: Int64
    var id: String { recordId }
}

struct HostDiagnosticPage: Decodable {
    let records: [HostDiagnostic]
    let nextCursor: String?
    let truncated: Bool
}

/// One authenticated connection owns its request IDs and model epoch. Domains merge independently;
/// partial/missing/unavailable publications never masquerade as an empty, current inventory.
@MainActor
final class HostState: ObservableObject {
    private var directoryReconcile = ReadReconcileSchedule()

    func reconcile(now: Date = Date()) {
        guard connected, directoryReconcile.claim(now) else { return }
        refresh()
    }
    nonisolated static let domainNames = ["identity", "backends", "catalog", "providers", "workspaces", "files", "operations", "diagnostics", "connections", "management"]
    nonisolated static let homeDomains: Set<String> = ["identity", "backends", "catalog", "providers"]
    private let modelWorker: HostModelPreparationWorker
    private var modelRevision = 0
    init(modelWorker: HostModelPreparationWorker = HostModelPreparationWorker()) { self.modelWorker = modelWorker }
    private var interests = ModelInterests()
    @Published private(set) var domains: [String: HostDomain] = [:]
    @Published private(set) var missing: [String: String] = [:]
    @Published private(set) var pendingDomains: Set<String> = []
    @Published private(set) var modelError: String?
    @Published private(set) var truncated = false
    @Published private(set) var connected = false
    @Published private(set) var hostKey: String?
    @Published private(set) var providerKind = "codex"
    @Published private(set) var providerNotice: String?
    @Published private(set) var providerError: String?
    @Published private(set) var changingProvider = false
    @Published private(set) var quota: SubscriptionQuota?
    @Published private(set) var quotaProviderId: String?
    @Published private(set) var queryingQuota = false
    @Published private(set) var quotaError: String?
    @Published private(set) var quotaKind: String?
    @Published private(set) var subscriptionQuotas: [String: ProviderQuotaSnapshot] = [:]
    @Published private(set) var diagnosticPage: HostDiagnosticPage?
    @Published private(set) var diagnosticsLoading = false
    @Published private(set) var diagnosticsError: String?
    var send: (([String: Any]) -> Bool)?
    var didChangeProviders: (() -> Void)?
    var didProject: (([String: HostDomain], Set<String>) -> Void)?
    var didChangeCatalog: (([SessionSummary], Set<String>, CatalogQuery?) async -> Void)?
    @Published private(set) var catalogRange: HostCatalogRange?
    private var catalogRequest: HostCatalogRequest?
    private var catalogTimeout: Task<Void, Never>?
    var supportsCatalogScope = false
    private var catalogVisible = false
    private var catalogPageWanted = false
    private var catalogRecovered = false
    private var viewQuery = CatalogQuery()
    @Published private(set) var catalogQuery: CatalogQueryResult?
    private(set) var catalogQueryRevision = UUID()
    // Query decoding is synchronous; consume drains these rows into the async,
    // generation-fenced store publication before the authenticated read completes.
    private var catalogQueryRows: [SessionSummary]?
    var didChangeCatalogQuery: (() -> Void)?
    private lazy var queryReads = CatalogViewReads(send: { [weak self] in self?.send?($0) ?? false }, publish: { [weak self] result, rows in
        guard let self else { return }
        self.catalogQuery = result; self.catalogQueryRevision = UUID()
        if !result.loading && result.error == nil && (!rows.isEmpty || result.range.totalSessions == 0) {
            self.catalogQueryRows = rows
        }
        self.didChangeCatalogQuery?()
    })

    func setCatalogQuery(_ query: CatalogQuery) {
        viewQuery = query
        queryReads.setView(catalogVisible ? query : nil)
    }
    func negotiateCatalogReadFormat() { queryReads.connect() }

    func archiveChanged() {
        catalogRequest = nil; catalogTimeout?.cancel()
        queryReads.invalidate()
    }

    /// The same source version can have a different feature projection on a new handshake.
    func invalidateBackendProjection() {
        cancelRequests()
        for name in ["catalog", "backends", "providers", "management", "operations"] { domains[name] = nil; missing[name] = nil }
        catalogRange = nil; catalogQuery = nil; catalogQueryRows = nil
        queryReads.disconnect(resetProjection: true)
    }

    func setCatalogVisible(_ visible: Bool) {
        if visible && !catalogVisible { catalogRecovered = false }
        catalogVisible = visible
        queryReads.setView(visible ? viewQuery : nil)
        if !visible { catalogPageWanted = false; catalogTimeout?.cancel(); catalogRequest = nil }
    }

    func loadNextCatalogPage() {
        guard catalogVisible else { return }
        if queryReads.supported { queryReads.needMore(); return }
        catalogPageWanted = true
        requestCatalogPage()
    }

    private var hostId: String?
    private var epoch: String?
    private var retiredEpochs: Set<String> = []
    private var preferDeltaState = true
    private var subscriptionFormat: String?
    private var subscriptionId: String?
    private var subscribedDomains: Set<String> = []
    private var modelTimeout: Task<Void, Never>?
    private var modelReadStarted: Date?
    private var modelReadRetried = false
    private var modelReadBody: [String: Any]?
    private var modelReadWanted: Set<String> = []
    private var providerRequest: (id: String, kind: String, hostKey: String)?
    private var providerTimeout: Task<Void, Never>?
    private var quotaRequest: (id: String, kind: String, providerId: String, hostKey: String)?
    private var quotaTimeout: Task<Void, Never>?
    private var pendingProviderRemovals: [AgentProvider] = []
    private var providerRemovalCount = 0
    private var diagnosticRequest: String?
    private var diagnosticTimeout: Task<Void, Never>?

    func setConnection(_ pairing: HostPairing?, connected: Bool) {
        let key = pairing.map(FileTransfers.pairingKey)
        let changedHost = hostKey != key
        guard changedHost || self.connected != connected else { return }
        cancelRequests(retainQuota: !changedHost)
        queryReads.disconnect()
        self.connected = connected
        hostKey = key; hostId = pairing?.hostId
        // Keep the last facts visible while offline on the same computer, but never actionable.
        if changedHost {
            domains = [:]; missing = [:]; truncated = false
            retiredEpochs = []; interests = ModelInterests()
            catalogRange = nil
            catalogQuery = nil
            diagnosticPage = nil; providerNotice = nil; providerError = nil; diagnosticsError = nil
        }
        epoch = nil
        preferDeltaState = true
        modelError = nil
        if connected { queryReads.connect(); refresh() }
    }

    @discardableResult
    func beginEpoch(_ value: String?) -> Bool {
        guard let value, !value.isEmpty else { return true }
        guard !retiredEpochs.contains(value) else { return false }
        let previous = epoch ?? domains.values.first?.modelEpoch
        if let previous, previous != value {
            retiredEpochs.insert(previous)
            cancelRequests(); domains = [:]; missing = [:]; catalogRange = nil
            epoch = value
            if connected { refresh() }
        } else { epoch = value }
        return true
    }

    func setInterest(_ owner: String, domains: Set<String>) {
        let previous = interests
        interests.set(owner, domains: domains.intersection(Self.domainNames))
        if interests != previous { refresh() }
    }

    func refresh(_ requested: [String] = Array(HostState.homeDomains), force: Bool = false) {
        guard connected else { modelError = L10n.tr("请先连接已配对的电脑"); return }
        queryReads.retryFailed()
        let wanted = Set(requested).intersection(Self.domainNames)
        let nextDomains = Self.homeDomains.union(interests.domains).union(wanted)
        let nextFormat: String? = preferDeltaState ? "compact-v2" : nil
        if !force, wanted == modelReadWanted, nextFormat == subscriptionFormat,
           nextDomains == subscribedDomains, pendingDomains.contains("catalog"),
           let started = modelReadStarted, Date().timeIntervalSince(started) < 45 { return }
        directoryReconcile.started(Date())
        subscribedDomains = nextDomains
        let id = UUID().uuidString
        subscriptionId = id; pendingDomains = subscribedDomains; modelError = nil
        // Retain only current view interests, carrying applied versions for the retained domains.
        let format: String? = preferDeltaState ? "compact-v2" : nil
        let known = domains.values.filter { !force && subscriptionFormat == format && subscribedDomains.contains($0.domain) && $0.modelEpoch == epoch }.map {
            ["domain": $0.domain, "modelEpoch": $0.modelEpoch, "revision": $0.revision] as [String: Any]
        }
        modelTimeout?.cancel()
        if subscriptionFormat != format { domains = [:]; missing = [:] }
        subscriptionFormat = format
        var request: [String: Any] = ["type": "agent.state.request", "protocolVersion": orbisProtocolVersion, "requestId": id,
                     "scope": "host", "subscribe": true, "domains": subscribedDomains.sorted(), "known": known]
        if supportsCatalogScope && subscribedDomains.contains("catalog") { request["includeArchived"] = false }
        if let format { request["stateFormat"] = format }
        guard send?(request) == true else {
            subscriptionId = nil; pendingDomains = []; modelError = L10n.tr("状态读取未发送，请重新连接"); return
        }
        modelReadStarted = Date(); modelReadRetried = false; modelReadBody = request; modelReadWanted = wanted
        modelTimeout = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 1_000_000_000) } catch { return }
                guard let self, self.subscriptionId == id, !self.pendingDomains.isEmpty else { return }
                self.advanceModelRead()
            }
        }
    }

    func advanceModelRead(now: Date = Date()) {
        guard !pendingDomains.isEmpty, let started = modelReadStarted, let body = modelReadBody,
              body["requestId"] as? String == subscriptionId else { return }
        let elapsed = now.timeIntervalSince(started)
        if elapsed >= 45 || elapsed >= 20 && !pendingDomains.contains("catalog") {
            pendingDomains = []; modelError = L10n.tr("状态读取超时，请重新读取"); modelTimeout?.cancel(); return
        }
        if elapsed >= 25 && !modelReadRetried {
            modelReadRetried = true
            if send?(body) != true { pendingDomains = []; modelError = L10n.tr("状态读取未发送，请重新连接"); modelTimeout?.cancel() }
        }
    }

    func loadProviders(_ kind: String) {
        guard AgentCatalog.dialProviderGroups.contains(kind), !changingProvider else { return }
        providerKind = kind; providerError = nil; providerNotice = nil
        refresh(["providers"])
    }

    var providersLoading: Bool { pendingDomains.contains("providers") }
    var catalogLoading: Bool { pendingDomains.contains("catalog") }
    var providerSummary: HostJSON? {
        providerSummary(for: providerKind)
    }
    func providerSummary(for kind: String) -> HostJSON? {
        guard let domain = domains["providers"], domain.availability == "ready", missing["providers"] == nil else { return nil }
        return domain.value["providers"].array.first { $0["agentKind"].string == kind }
    }
    var providers: [AgentProvider] {
        providers(for: providerKind)
    }
    func providers(for kind: String) -> [AgentProvider] {
        guard let summary = providerSummary(for: kind) else { return [] }
        return summary["profiles"].array.compactMap { profile in
            guard let id = profile["id"].string, !id.isEmpty, let enabled = profile["enabled"].bool,
                  let globalDefault = profile["globalDefault"].bool else { return nil }
            return AgentProvider(id: id, kind: kind, name: profile["name"].string ?? id, enabled: enabled,
                                 additive: profile["mode"].string == "additive", globalDefault: globalDefault, subscriptionSupported: profile["subscriptionSupported"].bool == true,
                                 official: profile["official"].bool == true || profile["subscriptionSupported"].bool == true)
        }
    }
    var providerCatalogProblem: String? { providerCatalogProblem(for: providerKind) }
    func providerCatalogProblem(for kind: String) -> String? {
        if let problem = problem(for: "providers") { return problem }
        guard let summary = providerSummary(for: kind) else { return L10n.tr("电脑没有报告此 Agent 的供应商配置") }
        if let availability = summary["availability"].string, availability != "ready" { return L10n.tr("电脑尚未核对此 Agent 的供应商配置") }
        if summary["profiles"] == .null { return L10n.tr("尚未读取到供应商清单，请刷新后重试") }
        let profiles = summary["profiles"]
        guard profiles.isArray, profiles.array.count <= 64, Set(profiles.array.compactMap { $0["id"].string }).count == profiles.array.count,
              profiles.array.allSatisfy({ profile in
                  guard let id = profile["id"].string, !id.isEmpty, id.count <= 128,
                        let name = profile["name"].string, name.count <= 256, profile["enabled"].bool != nil,
                        profile["globalDefault"].bool != nil else { return false }
                  return profile["mode"] == .null || ["additive", "exclusive"].contains(profile["mode"].string ?? "")
              }) else { return L10n.tr("供应商清单格式无法识别，请刷新后重试") }
        if summary["profilesTruncated"].bool == true { return L10n.tr("供应商清单不完整，请在电脑端检查配置") }
        return nil
    }
    var canChangeProvider: Bool { canChangeProvider(for: providerKind) }
    func canChangeProvider(for kind: String) -> Bool {
        connected && !providersLoading && !changingProvider && !queryingQuota &&
        providerCatalogProblem(for: kind) == nil &&
        providerSummary(for: kind)?["switching"].bool != true
    }
    func providerAuthenticated(for kind: String) -> Bool? {
        providerSummary(for: kind)?["authenticated"].bool
    }
    func currentProvider(for kind: String) -> AgentProvider? {
        let enabled = providers(for: kind).filter(\.enabled)
        return enabled.first(where: \.globalDefault) ?? (enabled.count == 1 ? enabled.first : nil)
    }
    func providerName(for kind: String) -> String {
        if let current = currentProvider(for: kind) { return current.name }
        if providerCatalogProblem(for: kind) != nil { return L10n.tr("尚未读取") }
        let list = providers(for: kind)
        if list.isEmpty {
            if providerAuthenticated(for: kind) == false { return L10n.tr("未登录") }
            return providerSummary(for: kind) != nil ? L10n.tr("未配置") : L10n.tr("尚未读取")
        }
        let enabled = list.filter(\.enabled)
        return enabled.isEmpty ? L10n.tr("未启用供应商") : enabled.map(\.name).joined(separator: L10n.tr("、"))
    }
    func subscriptionQuota(for kind: String) -> ProviderQuotaSnapshot? {
        currentProvider(for: kind).flatMap { subscriptionQuota(for: $0) }
    }
    func subscriptionQuota(for provider: AgentProvider) -> ProviderQuotaSnapshot? {
        guard provider.enabled, provider.subscriptionSupported,
              let snapshot = subscriptionQuotas[provider.kind], snapshot.providerId == provider.id else { return nil }
        return snapshot
    }
    func isQueryingQuota(for provider: AgentProvider) -> Bool {
        quotaRequest?.kind == provider.kind && quotaRequest?.providerId == provider.id
    }
    var currentProviders: [String: String] {
        guard let domain = domains["providers"], domain.availability == "ready", missing["providers"] == nil else { return [:] }
        var result: [String: String] = [:]
        for row in domain.value["providers"].array {
            if let kind = row["agentKind"].string, let provider = row["modelProvider"].string, !provider.isEmpty { result[kind] = provider }
        }
        return result
    }

    func changeProvider(_ provider: AgentProvider, expectedHostKey: String) {
        guard hostKey == expectedHostKey, canChangeProvider(for: provider.kind), providers(for: provider.kind).contains(provider),
              !provider.enabled || provider.additive else { providerError = L10n.tr("目标电脑或供应商列表已变化，请刷新后重试"); return }
        clearQuota(for: provider.kind); providerKind = provider.kind
        sendProviderChange(provider, expectedHostKey: expectedHostKey)
    }

    func querySubscription(_ provider: AgentProvider, expectedHostKey: String) {
        guard hostKey == expectedHostKey, canChangeProvider(for: provider.kind), providers(for: provider.kind).contains(provider), provider.enabled,
              provider.subscriptionSupported else { return }
        quota = subscriptionQuota(for: provider)?.quota
        quotaError = nil
        subscriptionQuotas[provider.kind] = ProviderQuotaSnapshot(providerId: provider.id, quota: quota, error: nil)
        let id = UUID().uuidString
        quotaRequest = (id, provider.kind, provider.id, expectedHostKey)
        quotaProviderId = provider.id; quotaKind = provider.kind; queryingQuota = true
        guard send?(["type": "provider.subscription", "protocolVersion": orbisProtocolVersion, "requestId": id,
                     "kind": provider.kind, "id": provider.id]) == true else {
            finishQuota(error: L10n.tr("配额查询未发送，请重新连接")); return
        }
        quotaTimeout = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 45_000_000_000) } catch { return }
            guard let self, self.quotaRequest?.id == id else { return }
            self.finishQuota(error: L10n.tr("配额查询超时，请稍后重试"))
        }
    }

    // An authenticated protocol rejection is as final as a provider.subscription.result failure.
    @discardableResult
    func rejectQuotaRequest(_ requestId: String?, detail: String?) -> Bool {
        guard connected, let request = quotaRequest, request.id == requestId, request.hostKey == hostKey else { return false }
        let reason = detail?.trimmingCharacters(in: .whitespacesAndNewlines)
        finishQuota(error: FeedbackText.reason(reason.flatMap { $0.isEmpty ? nil : $0 } ?? L10n.tr("配额查询失败，请重试")))
        return true
    }

    private func finishQuota(error: String? = nil) {
        if let request = quotaRequest {
            subscriptionQuotas[request.kind] = ProviderQuotaSnapshot(providerId: request.providerId, quota: quota, error: error)
        }
        quotaTimeout?.cancel(); quotaRequest = nil; queryingQuota = false; quotaError = error
    }
    private func clearQuota(for kind: String? = nil) {
        if kind == nil || quotaKind == kind {
            quotaRequest = nil; finishQuota(); quota = nil; quotaProviderId = nil; quotaKind = nil
        }
        if let kind { subscriptionQuotas.removeValue(forKey: kind) } else { subscriptionQuotas = [:] }
    }

    private func reconcileQuotaProviders() {
        // Missing or incomplete catalog data is not proof that a configuration was removed.
        for (kind, snapshot) in subscriptionQuotas {
            guard providerCatalogProblem(for: kind) == nil else { continue }
            if !providers(for: kind).contains(where: { $0.id == snapshot.providerId && $0.enabled && $0.subscriptionSupported }) {
                clearQuota(for: kind)
            }
        }
    }

    func removeProviders(_ selected: [AgentProvider], expectedHostKey: String) {
        guard hostKey == expectedHostKey, canChangeProvider, !selected.isEmpty,
              Set(selected.map(\.id)).count == selected.count,
              selected.allSatisfy({ $0.removable && providers.contains($0) }) else {
            providerError = L10n.tr("目标电脑或供应商列表已变化，请刷新后重试"); return
        }
        pendingProviderRemovals = selected
        providerRemovalCount = selected.count
        sendProviderChange(selected[0], expectedHostKey: expectedHostKey)
    }

    private func stopProviderChange(_ error: String) {
        providerTimeout?.cancel(); providerRequest = nil; changingProvider = false
        providerError = (providerRemovalCount > 0 ? L10n.tr("批量移除已停止：") : "") + error
        pendingProviderRemovals = []; providerRemovalCount = 0
    }

    private func sendProviderChange(_ provider: AgentProvider, expectedHostKey: String) {
        guard connected, hostKey == expectedHostKey, providers(for: provider.kind).contains(provider) else {
            stopProviderChange(L10n.tr("目标电脑或供应商列表已变化，请刷新确认结果")); return
        }
        let id = UUID().uuidString
        providerRequest = (id, provider.kind, expectedHostKey)
        changingProvider = true; providerError = nil; providerNotice = nil
        guard send?(["type": "provider.switch", "protocolVersion": orbisProtocolVersion, "requestId": id,
                     "kind": provider.kind, "id": provider.id, "enabled": !provider.enabled]) == true else {
            stopProviderChange(L10n.tr("供应商操作未发送，请重新连接")); return
        }
        providerTimeout?.cancel()
        providerTimeout = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 90_000_000_000) } catch { return }
            guard let self, self.providerRequest?.id == id else { return }
            self.stopProviderChange(L10n.tr("操作超时，请刷新以确认实际状态"))
        }
    }

    func readDiagnostics(cursor: String? = nil) {
        guard connected, !diagnosticsLoading else { return }
        let id = UUID().uuidString
        diagnosticRequest = id; diagnosticsLoading = true; diagnosticsError = nil
        var payload: [String: Any] = ["type": "diagnostics.request", "protocolVersion": orbisProtocolVersion, "requestId": id, "limit": 500]
        if let cursor { payload["cursor"] = cursor }
        guard send?(payload) == true else { finishDiagnostics(error: L10n.tr("记录读取未发送，请重新连接")); return }
        diagnosticTimeout?.cancel()
        diagnosticTimeout = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 20_000_000_000) } catch { return }
            guard let self, self.diagnosticRequest == id else { return }
            self.finishDiagnostics(error: L10n.tr("记录读取超时，请重试"))
        }
    }

    /// Called only after the transport has authenticated/decrypted the payload.
    @discardableResult
    func consume(_ message: [String: Any]) async -> Bool {
        guard connected, let type = message["type"] as? String else { return false }
        if queryReads.consume(message) {
            let rows = catalogQueryRows; catalogQueryRows = nil
            if queryReads.supported { catalogRequest = nil; catalogTimeout?.cancel(); catalogPageWanted = false }
            if let rows, let result = catalogQuery {
                if result.coversActiveCodex(in: catalogRange) {
                    await didChangeCatalog?(result.range.sessions, [], result.query)
                } else if !rows.isEmpty { await didChangeCatalog?(rows, [], nil) }
            }
            return true
        }
        switch type {
        case "provider.subscription.result":
            guard let request = quotaRequest, request.id == message["requestId"] as? String,
                  request.kind == message["kind"] as? String, request.providerId == message["id"] as? String,
                  request.hostKey == hostKey,
                  subscriptionQuotas[request.kind]?.providerId == request.providerId else { return true }
            if let error = message["error"] as? String, !error.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                finishQuota(error: FeedbackText.reason(error)); return true
            }
            guard let raw = message["quota"] as? [String: Any], let result: SubscriptionQuota = decode(raw), result.valid else {
                finishQuota(error: L10n.tr("配额数据格式无法识别，请升级 Host 后重试")); return true
            }
            quota = result; finishQuota(); return true
        case "agent.state.snapshot":
            guard message["scope"] as? String == "host" else { return false }
            await consumeSnapshot(message); return true
        case "agent.state.range.page":
            guard message["scope"] as? String == "host", message["domain"] as? String == "catalog" else { return false }
            await consumeCatalogPage(message); return true
        case "provider.result":
            guard let request = providerRequest, request.id == message["requestId"] as? String,
                  request.kind == message["kind"] as? String, request.hostKey == hostKey else { return true }
            if let error = message["error"] as? String { stopProviderChange(error); return true }
            providerTimeout?.cancel(); providerRequest = nil
            if !pendingProviderRemovals.isEmpty { pendingProviderRemovals.removeFirst() }
            if let next = pendingProviderRemovals.first {
                sendProviderChange(next, expectedHostKey: request.hostKey)
            } else {
                changingProvider = false
                let notice = (message["notice"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                providerNotice = providerRemovalCount > 0 ? L10n.tr("已移除 {0} 个供应商。", providerRemovalCount) + (notice ?? "") : notice
                providerRemovalCount = 0
                refresh(["providers"], force: true); didChangeProviders?()
            }
            return true
        case "provider.changed":
            clearQuota(for: message["kind"] as? String)
            refresh(["providers"], force: true); didChangeProviders?(); return true
        case "diagnostics.page":
            guard diagnosticRequest != nil, diagnosticRequest == message["requestId"] as? String else { return true }
            if let error = message["error"] as? String { finishDiagnostics(error: error); return true }
            guard let raw = message["page"] as? [String: Any], let page: HostDiagnosticPage = decode(raw), page.records.count <= 500,
                  Set(page.records.map(\.recordId)).count == page.records.count,
                  page.records.allSatisfy({ !$0.recordId.isEmpty && $0.at >= 0 && ["info", "warning", "error"].contains($0.severity) && ($0.hostId == nil || $0.hostId == hostId) }) else {
                finishDiagnostics(error: L10n.tr("电脑端记录格式无法识别，请重新读取")); return true
            }
            diagnosticPage = page; finishDiagnostics(); return true
        case "protocol.error":
            let id = message["requestId"] as? String
            if rejectQuotaRequest(id, detail: message["message"] as? String) { return true }
            let error = message["message"] as? String ?? L10n.tr("电脑端无法完成读取")
            if let id, id == diagnosticRequest { finishDiagnostics(error: error); return true }
            if let id, id == providerRequest?.id {
                stopProviderChange(error); return true
            }
            if let id, id == subscriptionId {
                if preferDeltaState, ["invalid_request", "unsupported_request"].contains(message["code"] as? String ?? "") {
                    preferDeltaState = false; refresh(subscribedDomains.sorted()); return true
                }
                modelTimeout?.cancel(); pendingDomains = []; modelError = error; return true
            }
            if let id, id == catalogRequest?.id { rejectCatalog(error); return true }
            return false
        default: return false
        }
    }

    func problem(for name: String) -> String? {
        if !connected { return L10n.tr("电脑已离线，以下为最后读取的状态") }
        if let modelError { return modelError }
        if let reason = missing[name] { return reason == "unknown_domain" ? L10n.tr("此 Host 不支持这个状态领域") : L10n.tr("电脑尚未报告这个状态领域") }
        guard let domain = domains[name] else { return pendingDomains.contains(name) ? L10n.tr("正在读取") : L10n.tr("尚未读取") }
        if domain.availability != "ready" { return domain.availability == "unavailable" ? L10n.tr("电脑端暂不支持") : L10n.tr("电脑尚未核对") }
        if name == "catalog", let range = catalogRange, range.modelEpoch == domain.modelEpoch, range.revision == domain.revision {
            if let error = range.error { return L10n.tr("会话目录分页失败：") + error }
            if range.nextCursor != nil { return L10n.tr("正在读取会话目录（已读取 {0} / {1}）", range.sessions.count, range.totalSessions) }
            if range.truncated || !range.complete { return L10n.tr("会话目录不完整") }
        }
        if domain.completeness != "complete" && domain.projectionComplete != true { return L10n.tr("状态清单不完整") }
        if truncated { return L10n.tr("状态清单被截断，请重新读取") }
        return nil
    }

    private func consumeSnapshot(_ message: [String: Any]) async {
        guard let id = message["requestId"] as? String, id == subscriptionId, message["scope"] as? String == "host",
              message["runtimeId"] == nil, message["sessionId"] == nil, message["agentKind"] == nil else { return }
        if subscriptionFormat != message["stateFormat"] as? String {
            if preferDeltaState { preferDeltaState = false; refresh(subscribedDomains.sorted()) }
            else { rejectModel() }; return
        }
        if let error = message["error"] as? String { modelError = error; pendingDomains = []; modelTimeout?.cancel(); return }
        guard let newEpoch = message["modelEpoch"] as? String, !newEpoch.isEmpty else { rejectModel(); return }
        if retiredEpochs.contains(newEpoch) || epoch.map({ $0 != newEpoch }) == true { return }
        let owner = hostKey, revision = modelRevision
        let prepared: PreparedHostModel
        do {
            prepared = try await modelWorker.snapshot(message, domains: domains, subscribedDomains: subscribedDomains,
                subscriptionFormat: subscriptionFormat, newEpoch: newEpoch)
        } catch {
            guard !Task.isCancelled, connected, owner == hostKey, id == subscriptionId, revision == modelRevision else { return }
            if case HostModelPreparationError.baseline = error { refresh(subscribedDomains.sorted(), force: true) }
            else { rejectModel() }
            return
        }
        guard !Task.isCancelled, connected, owner == hostKey, id == subscriptionId, revision == modelRevision else { return }
        if epoch == nil { domains = domains.filter { $0.value.modelEpoch == newEpoch }; missing = [:] }
        epoch = newEpoch; modelRevision &+= 1
        let unchanged = Set(message["unchanged"] as? [String] ?? [])
        for (name, domain) in prepared.accepted where !unchanged.contains(name) { domains[name] = domain; missing[name] = nil }
        for (name, reason) in prepared.absent { missing[name] = reason }
        pendingDomains.subtract(prepared.resolved)
        truncated = prepared.truncated; modelError = nil
        if prepared.accepted["providers"] != nil { reconcileQuotaProviders() }
        didProject?(prepared.accepted, Set(prepared.absent.keys))
        if let catalog = prepared.accepted["catalog"] { await beginCatalog(catalog, prepared: prepared.catalog) }
        if prepared.accepted["catalog"] != nil { directoryReconcile.confirmed(Date()) }
        if pendingDomains.isEmpty { modelTimeout?.cancel() }
    }

    private func rejectModel() {
        modelError = L10n.tr("电脑端状态格式无法识别，请重新读取"); pendingDomains = []; modelTimeout?.cancel()
    }
    private func finishDiagnostics(error: String? = nil) {
        diagnosticTimeout?.cancel(); diagnosticRequest = nil; diagnosticsLoading = false; diagnosticsError = error
    }
    private func cancelRequests(retainQuota: Bool = false) {
        modelRevision &+= 1
        if retainQuota {
            if quotaRequest != nil { finishQuota(error: L10n.tr("连接已断开，请重新查询配额")) }
        } else { clearQuota() }
        modelTimeout?.cancel(); providerTimeout?.cancel(); diagnosticTimeout?.cancel(); catalogTimeout?.cancel()
        catalogRequest = nil
        if changingProvider { stopProviderChange(L10n.tr("连接已断开，请刷新以确认操作结果")) }
        if diagnosticsLoading { diagnosticsError = L10n.tr("连接已断开，请重新读取") }
        subscriptionId = nil; subscribedDomains = []; pendingDomains = []
        providerRequest = nil; changingProvider = false; diagnosticRequest = nil; diagnosticsLoading = false
    }

    private func beginCatalog(_ domain: HostDomain, prepared: HostCatalogRange?) async {
        queryReads.sourceChanged(epoch: domain.modelEpoch, revision: domain.revision)
        guard domain.availability == "ready" else { catalogRange = nil; catalogRequest = nil; catalogTimeout?.cancel(); return }
        guard let range = prepared else { return }
        if let old = catalogRange, old.error == nil, old.modelEpoch == range.modelEpoch, old.revision == range.revision,
           old.snapshotId == range.snapshotId {
            await publishCatalog(old); requestCatalogPage(); return
        }
        catalogTimeout?.cancel(); catalogRequest = nil; catalogRange = range
        await publishCatalog(range); requestCatalogPage()
    }

    private func publishCatalog(_ range: HostCatalogRange) async {
        await didChangeCatalog?(range.sessions, range.completeKinds, nil)
    }

    func requestCatalogPage() {
        if queryReads.supported { return }
        guard connected, catalogVisible, catalogPageWanted, catalogRequest == nil, let range = catalogRange,
              range.error == nil, let cursor = range.nextCursor else { return }
        let request = HostCatalogRequest(id: UUID().uuidString, cursor: cursor, modelEpoch: range.modelEpoch,
                                         revision: range.revision, snapshotId: range.snapshotId, offset: range.sessions.count)
        catalogRequest = request
        catalogPageWanted = false
        let body: [String: Any] = ["type": "agent.state.range.request", "protocolVersion": orbisProtocolVersion,
                     "requestId": request.id, "scope": "host", "domain": "catalog", "cursor": cursor, "limit": 200]
        guard send?(body) == true else {
            rejectCatalog(L10n.tr("目录分页请求未发送，请重新连接")); return
        }
        catalogTimeout?.cancel()
        catalogTimeout = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 20_000_000_000) } catch { return }
            guard let self, self.catalogVisible, self.catalogRequest?.id == request.id else { return }
            do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
            guard self.catalogVisible, self.catalogRequest?.id == request.id else { return }
            guard self.send?(body) == true else { self.rejectCatalog("send_failed"); return }
            do { try await Task.sleep(nanoseconds: 20_000_000_000) } catch { return }
            guard self.catalogRequest?.id == request.id else { return }
            self.rejectCatalog(L10n.tr("目录分页读取超时，请刷新重试"))
        }
    }

    private func consumeCatalogPage(_ message: [String: Any]) async {
        guard let request = catalogRequest, message["requestId"] as? String == request.id,
              let range = catalogRange, range.matches(request) else { return }
        guard let raw = message["page"] as? [String: Any] else { rejectCatalog("invalid_page"); return }
        let owner = hostKey
        let prepared = await modelWorker.page(raw, range: range, request: request)
        guard !Task.isCancelled, connected, owner == hostKey, catalogRequest?.id == request.id,
              catalogRange?.matches(request) == true else { return }
        guard epoch == request.modelEpoch else { rejectCatalog("snapshot_changed"); return }
        switch prepared {
        case .success(let updated):
            catalogTimeout?.cancel(); catalogRequest = nil; catalogRange = updated
            if catalogVisible { catalogPageWanted = true }
            await publishCatalog(updated); requestCatalogPage()
        case .failure(let error): rejectCatalog(error.reason)
        }
    }

    private func rejectCatalog(_ error: String) {
        catalogTimeout?.cancel(); catalogRequest = nil
        catalogRange?.error = error
        if error == "snapshot_changed", catalogVisible, !catalogRecovered {
            catalogRecovered = true; catalogPageWanted = true
            refresh(["catalog"], force: true)
        }
    }
    private func decode<T: Decodable>(_ raw: [String: Any]) -> T? {
        guard let data = try? JSONSerialization.data(withJSONObject: raw) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
}
