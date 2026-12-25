import Foundation
import CryptoKit

func catalogDirectoryId(_ path: String) -> String { SHA256.hash(data: Data(path.utf8)).map { String(format: "%02x", $0) }.joined() }

func inferredCatalogAgentKind(_ sessionId: String?) -> String? {
    guard let id = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else { return nil }
    if id.hasPrefix("codex-history:") { return "codex" }
    return id.contains(":") ? AgentCatalog.runtimeAgentKind(id) : nil
}

extension SessionSummary {
    func withInferredAgentKind() -> SessionSummary {
        if let kind = agentKind?.trimmingCharacters(in: .whitespacesAndNewlines), !kind.isEmpty { return self }
        guard let inferred = inferredCatalogAgentKind(sessionId) else { return self }
        var copy = self
        copy.agentKind = inferred
        return copy
    }

    var isRuntimeOnlyPlaceholder: Bool {
        createdAt == 0 && modifiedAt == 0 && messageCount == 0
    }

    var isUnverifiedRuntimeStub: Bool {
        let hasKind = !(agentKind?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        return !hasKind && inferredCatalogAgentKind(sessionId) == nil && isRuntimeOnlyPlaceholder
    }

    var resolvedCatalogTitle: String? {
        if let cached = cachedDisplayName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !cached.isEmpty, cached != sessionId { return cached }
        if name != "", let native = name?.trimmingCharacters(in: .whitespacesAndNewlines),
           !native.isEmpty, native != sessionId { return native }
        return sessionMessagePreview(firstMessage)
    }
}

func buildUnifiedCodexShadowIndex(_ sessions: any Collection<SessionSummary>) -> [String: Set<String?>] {
    var index: [String: Set<String?>] = [:]
    for entry in sessions {
        guard entry.sessionId.hasPrefix("codex-history:"),
              !entry.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
        index[workspaceDirectoryGroupKey(entry.cwd), default: []].insert(entry.resolvedCatalogTitle)
    }
    return index
}

func isPhantomCodexStub(_ entry: SessionSummary, shadowIndex: [String: Set<String?>],
                        onlineDirectoryIds: Set<String> = []) -> Bool {
    guard !shadowIndex.isEmpty, entry.isUnverifiedRuntimeStub, !onlineDirectoryIds.contains(entry.sessionId) else { return false }
    let cwd = entry.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cwd.isEmpty, let titles = shadowIndex[workspaceDirectoryGroupKey(cwd)] else { return false }
    return titles.contains(entry.resolvedCatalogTitle)
}

struct HostCatalogRequest {
    let id: String
    let cursor: String
    let modelEpoch: String
    let revision: Int64
    let snapshotId: String?
    let offset: Int
}

/// All pages belong to one fixed Host catalog version. A partial inventory never deletes sessions.
struct HostCatalogRange {
    let modelEpoch: String
    let revision: Int64
    let snapshotId: String?
    let value: HostJSON
    var sessions: [SessionSummary]
    var nextCursor: String?
    let totalSessions: Int
    var complete: Bool
    var truncated: Bool
    var seenCursors: Set<String> = []
    var error: String?

    init?(domain: HostDomain) {
        let value = domain.value
        guard value.object != nil, value["sessions"].isArray,
              let sessions: [SessionSummary] = value["sessions"].decoded(),
              let total = value["totalSessions"].integer, total <= Int64(Int.max),
              let truncated = value["truncated"].bool,
              sessions.count <= 2_000, Int64(sessions.count) <= total,
              Set(sessions.map(\.sessionId)).count == sessions.count,
              sessions.allSatisfy(Self.validSession),
              value["nextCursor"] == .null || value["nextCursor"].string?.isEmpty == false else { return nil }
        self.modelEpoch = domain.modelEpoch; self.revision = domain.revision
        self.snapshotId = value["snapshotId"].string; self.value = value; self.sessions = sessions
        self.nextCursor = value["nextCursor"].string; self.totalSessions = Int(total)
        self.complete = domain.completeness == "complete"; self.truncated = truncated
        guard nextCursor == nil || snapshotId?.isEmpty == false,
              nextCursor != nil || truncated || sessions.count == totalSessions else { return nil }
    }

    var completeKinds: Set<String> {
        guard nextCursor == nil, !truncated, error == nil else { return [] }
        return Set(value["backends"].array.compactMap { row in
            row["complete"].bool == true ? row["kind"].string : nil
        })
    }

    func matches(_ request: HostCatalogRequest) -> Bool {
        modelEpoch == request.modelEpoch && revision == request.revision && snapshotId == request.snapshotId &&
        nextCursor == request.cursor && sessions.count == request.offset
    }

    func appending(_ page: HostJSON, request: HostCatalogRequest) -> HostCatalogRange? {
        guard matches(request), page["sessions"].isArray, let entries: [SessionSummary] = page["sessions"].decoded(),
              entries.count <= 200, entries.allSatisfy(Self.validSession),
              let complete = page["complete"].bool, let truncated = page["truncated"].bool,
              page["nextCursor"] == .null || page["nextCursor"].string?.isEmpty == false else { return nil }
        let combined = sessions + entries, next = page["nextCursor"].string
        guard combined.count <= totalSessions, Set(combined.map(\.sessionId)).count == combined.count,
              next == nil || (!entries.isEmpty && next != request.cursor && !seenCursors.contains(next!)),
              next != nil || truncated || combined.count == totalSessions else { return nil }
        var result = self
        result.sessions = combined; result.nextCursor = next; result.complete = complete; result.truncated = truncated
        result.seenCursors.insert(request.cursor)
        return result
    }

    private static func validSession(_ session: SessionSummary) -> Bool {
        !session.sessionId.isEmpty && session.createdAt >= 0 && session.modifiedAt >= 0 && session.messageCount >= 0 &&
        session.messageCount <= 100_000 && AgentCatalog.wireAgentKindSet.contains(session.agentKind ?? "")
    }
}


enum HostModelPreparationError: Error { case invalid, baseline }
struct PreparedHostModel {
    let accepted: [String: HostDomain]
    let absent: [String: String]
    let resolved: Set<String>
    let truncated: Bool
    let catalog: HostCatalogRange?
}

/// Decode/validate atomically off the UI actor, including equal-version facts
/// comparisons and catalog row decoding. The owner fences the resulting commit.
actor HostModelPreparationWorker {
    private let beforeWork: (@Sendable () -> Void)?
    init(beforeWork: (@Sendable () -> Void)? = nil) { self.beforeWork = beforeWork }
    private func decode<T: Decodable>(_ raw: [String: Any]) -> T? {
        guard let data = try? JSONSerialization.data(withJSONObject: raw) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
    func snapshot(_ message: [String: Any], domains: [String: HostDomain], subscribedDomains: Set<String>,
                  subscriptionFormat: String?, newEpoch: String) throws -> PreparedHostModel {
        beforeWork?()
        guard let rawDomains = message["domains"] as? [[String: Any]], let rawMissing = message["missing"] as? [[String: Any]],
              let isTruncated = message["truncated"] as? Bool else { throw HostModelPreparationError.invalid }
        var decoded: [String: HostDomain] = [:]
        for source in rawDomains {
            let raw: [String: Any]
            do {
                if source["delta"] != nil && subscriptionFormat != "compact-v2" { throw StateDeltas.Failure.invalid }
                guard let expanded = try StateDeltas.expand(source, old: domains[source["domain"] as? String ?? ""], epoch: newEpoch) else { continue }
                raw = expanded
            } catch { throw HostModelPreparationError.baseline }
            guard let domain: HostDomain = decode(raw), domain.valid, domain.modelEpoch == newEpoch,
                  subscribedDomains.contains(domain.domain), decoded[domain.domain] == nil else { throw HostModelPreparationError.invalid }
            decoded[domain.domain] = domain
        }
        var absent: [String: String] = [:]
        for raw in rawMissing {
            guard let name = raw["domain"] as? String, subscribedDomains.contains(name), decoded[name] == nil, absent[name] == nil,
                  let reason = raw["reason"] as? String, ["no_state", "unknown_domain"].contains(reason) else { throw HostModelPreparationError.invalid }
            absent[name] = reason
        }
        let unchanged = message["unchanged"] as? [String] ?? []
        guard unchanged.allSatisfy({ subscribedDomains.contains($0) && decoded[$0] == nil && absent[$0] == nil && domains[$0]?.modelEpoch == newEpoch }) else { throw HostModelPreparationError.invalid }
        var ranges: [String: HostCatalogRange] = [:]
        for domain in decoded.values where domain.domain == "catalog" && domain.availability == "ready" && domain.value["sessions"] != .null {
            guard let range = HostCatalogRange(domain: domain) else { throw HostModelPreparationError.invalid }
            ranges[domain.domain] = range
        }
        var accepted: [String: HostDomain] = [:]
        for (name, incoming) in decoded {
            if let old = domains[name], old.modelEpoch == newEpoch {
                if incoming.revision < old.revision { continue }
                if incoming.revision == old.revision && (!incoming.sameFacts(as: old) || incoming.checkedAt < old.checkedAt) { continue }
            }
            accepted[name] = incoming
        }
        for name in unchanged { if let value = domains[name] { accepted[name] = value } }
        let catalog = accepted["catalog"].flatMap { domain in ranges["catalog"] ?? HostCatalogRange(domain: domain) }
        return PreparedHostModel(accepted: accepted, absent: absent,
            resolved: Set(decoded.keys).union(absent.keys).union(unchanged), truncated: isTruncated, catalog: catalog)
    }
    func page(_ raw: [String: Any], range: HostCatalogRange, request: HostCatalogRequest) -> Result<HostCatalogRange, CatalogPageError> {
        beforeWork?()
        guard let page: HostJSON = decode(raw) else { return .failure(CatalogPageError(reason: "invalid_page")) }
        if let error = page["error"].string { return .failure(CatalogPageError(reason: error)) }
        guard page["modelEpoch"].string == request.modelEpoch, page["revision"].integer == request.revision,
              page["snapshotId"].string == request.snapshotId, page["offset"].integer == Int64(request.offset),
              page["totalSessions"].integer == Int64(range.totalSessions) else {
            return .failure(CatalogPageError(reason: "snapshot_changed"))
        }
        guard let updated = range.appending(page, request: request) else { return .failure(CatalogPageError(reason: "invalid_page")) }
        return .success(updated)
    }
}
struct CatalogPageError: Error { let reason: String }

struct PreparedSessionCatalog {
    let sessions: [SessionSummary]
    let index: [String: SessionSummary]
    let changed: Bool
}
actor SessionCatalogPreparationWorker {
    private let beforeWork: (@Sendable () -> Void)?
    init(beforeWork: (@Sendable () -> Void)? = nil) { self.beforeWork = beforeWork }
    func merge(current: [SessionSummary], incoming: [SessionSummary], completeKinds: Set<String>,
               retained: Set<String>, onlineDirectoryIds: Set<String> = [], supersededWireIds: Set<String> = [],
               cacheLoaded: Bool, identity: RuntimeSummary? = nil, replacing: Bool = false,
               unifiedCodex: Bool = false, keepOtherCodexView: Bool = false,
               fromLocalCache: Bool = false, previewTitles: [String: String] = [:],
               completeCodexQuery: CatalogQuery? = nil) -> PreparedSessionCatalog {
        beforeWork?()
        func trimmedNonEmpty(_ value: String?) -> String? {
            guard let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
            return text
        }
        func hydrateLocalCache(_ entry: SessionSummary) -> SessionSummary {
            var result = entry
            if trimmedNonEmpty(result.cachedDisplayName) != nil { return result }
            if result.name != "", let native = trimmedNonEmpty(result.name), native != result.sessionId {
                result.cachedDisplayName = native
            } else if let preview = sessionMessagePreview(result.firstMessage) {
                result.cachedDisplayName = preview
            }
            return result
        }
        func retainingSparseTitle(_ incoming: SessionSummary, from old: SessionSummary?) -> SessionSummary {
            var result = incoming
            // Never accept client-local title cache fields from remote payloads.
            result.cachedDisplayName = old?.cachedDisplayName
            if let old {
                if result.name == nil || (result.name != "" && trimmedNonEmpty(result.name) == nil) {
                    result.name = old.name
                }
                if trimmedNonEmpty(result.firstMessage) == nil { result.firstMessage = old.firstMessage }
            }
            if incoming.name == "" && old?.name != "" {
                result.name = ""
                result.cachedDisplayName = sessionMessagePreview(result.firstMessage)
            } else if trimmedNonEmpty(result.cachedDisplayName) == nil {
                if result.name != "", let native = trimmedNonEmpty(result.name), native != result.sessionId {
                    result.cachedDisplayName = native
                } else if let preview = sessionMessagePreview(result.firstMessage) {
                    result.cachedDisplayName = preview
                }
            }
            return result
        }
        func prepare(_ sessions: [SessionSummary]) -> PreparedSessionCatalog {
            PreparedSessionCatalog(sessions: sessions,
                index: Dictionary(sessions.map { ($0.sessionId, $0) }, uniquingKeysWith: { first, _ in first }),
                changed: sessions != current)
        }
        func otherCodexView(_ row: SessionSummary) -> Bool {
            let canonical = row.sessionId.hasPrefix("codex-history:")
            return keepOtherCodexView && !row.isRuntimeOnlyPlaceholder &&
                (canonical || ["codex", "codexDesktop"].contains(row.agentKind ?? "")) && canonical != unifiedCodex
        }
        let normalizedCurrent = current.map { $0.withInferredAgentKind() }
        let normalizedIncoming = incoming.map { $0.withInferredAgentKind() }
        if !previewTitles.isEmpty {
            var sessions = normalizedCurrent
            for idx in sessions.indices {
                let row = sessions[idx]
                guard let preview = trimmedNonEmpty(previewTitles[row.sessionId]),
                      trimmedNonEmpty(row.cachedDisplayName) == nil else { continue }
                if let native = trimmedNonEmpty(row.name), row.name != "", native != row.sessionId { continue }
                var updated = row
                updated.cachedDisplayName = preview
                sessions[idx] = updated
            }
            return prepare(sessions)
        }
        if replacing {
            // Keep rollback data; the directory worker will present only the negotiated view.
            let old = Dictionary(normalizedCurrent.map { ($0.sessionId, $0) }, uniquingKeysWith: { _, last in last })
            let rows = normalizedCurrent.filter(otherCodexView) + normalizedIncoming.map { row in
                fromLocalCache ? hydrateLocalCache(row) : retainingSparseTitle(row, from: old[row.sessionId])
            }
            let indexed = Dictionary(rows.map { ($0.sessionId, $0) }, uniquingKeysWith: { _, new in new })
            let shadowIndex = buildUnifiedCodexShadowIndex(indexed.values)
            let cleaned = indexed.values.filter {
                !isPhantomCodexStub($0, shadowIndex: shadowIndex, onlineDirectoryIds: onlineDirectoryIds)
            }
            return prepare(cleaned.sorted { $0.modifiedAt > $1.modifiedAt })
        }
        if let runtime = identity, let id = runtime.sessionId {
            var sessions = normalizedCurrent
            let index = sessions.firstIndex { $0.sessionId == id }
            let old = index.map { sessions[$0] }
            var incomingEntry = SessionSummary(sessionId: id, name: nil, cwd: runtime.cwd, createdAt: 0, modifiedAt: 0, messageCount: 0, agentKind: runtime.agentKind, hostname: runtime.hostname).withInferredAgentKind()
            if let rawTitle = runtime.sessionName {
                let title = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                incomingEntry.name = rawTitle.isEmpty ? "" : (title.isEmpty ? nil : title)
            }
            var entry = retainingSparseTitle(incomingEntry, from: old)
            if let old {
                if runtime.cwd.isEmpty { entry.cwd = old.cwd }
                entry.createdAt = old.createdAt; entry.modifiedAt = old.modifiedAt; entry.messageCount = old.messageCount
                entry.archived = old.archived; entry.modelProvider = old.modelProvider; entry.codexLaunchModes = old.codexLaunchModes
                if trimmedNonEmpty(runtime.hostname) == nil { entry.hostname = old.hostname }
            }
            let hasDistinctCatalogId = runtime.codexCatalogId != nil && runtime.codexCatalogId != id
            if hasDistinctCatalogId && unifiedCodex {
                if let index, let old {
                    if old.isUnverifiedRuntimeStub || old.isRuntimeOnlyPlaceholder {
                        sessions.remove(at: index)
                    } else {
                        sessions[index] = entry
                    }
                }
            } else if let index {
                sessions[index] = entry
            } else if entry.agentKind != nil &&
                        !(unifiedCodex && ["codex", "codexDesktop"].contains(entry.agentKind ?? "") && !id.hasPrefix("codex-history:")) {
                sessions.append(entry)
            }
            if let catalogId = runtime.codexCatalogId {
                if let catalogIndex = sessions.firstIndex(where: { $0.sessionId == catalogId }) {
                    var catalogIncoming = sessions[catalogIndex]
                    catalogIncoming.name = incomingEntry.name
                    var updatedCatalog = retainingSparseTitle(catalogIncoming, from: sessions[catalogIndex])
                    if trimmedNonEmpty(updatedCatalog.cachedDisplayName) == nil, let migrated = trimmedNonEmpty(entry.cachedDisplayName) {
                        updatedCatalog.cachedDisplayName = migrated
                    }
                    sessions[catalogIndex] = updatedCatalog
                } else {
                    var created = retainingSparseTitle(SessionSummary(sessionId: catalogId, name: incomingEntry.name, cwd: entry.cwd, createdAt: 0, modifiedAt: 0,
                        messageCount: 0, agentKind: "codex", hostname: entry.hostname, codexLaunchModes: []), from: nil)
                    if trimmedNonEmpty(created.cachedDisplayName) == nil, let migrated = trimmedNonEmpty(entry.cachedDisplayName) {
                        created.cachedDisplayName = migrated
                    }
                    sessions.append(created)
                }
            }
            return prepare(sessions)
        }
        let listed = Set(normalizedIncoming.map(\.sessionId))
        let previousById = Dictionary(normalizedCurrent.map { ($0.sessionId, $0) }, uniquingKeysWith: { _, last in last })
        let referenceById = previousById.merging(normalizedIncoming.map { ($0.sessionId, $0) }, uniquingKeysWith: { _, new in new })
        let shadowIndex = buildUnifiedCodexShadowIndex(referenceById.values)
        var merged = Dictionary(normalizedCurrent.filter { row in
            if listed.contains(row.sessionId) { return true }
            if supersededWireIds.contains(row.sessionId) && (row.isUnverifiedRuntimeStub || row.isRuntimeOnlyPlaceholder) {
                return false
            }
            if onlineDirectoryIds.contains(row.sessionId) { return true }
            if isPhantomCodexStub(row, shadowIndex: shadowIndex, onlineDirectoryIds: onlineDirectoryIds) { return false }
            if row.isUnverifiedRuntimeStub && !completeKinds.isEmpty && cacheLoaded { return false }
            let effectiveKind = row.agentKind ?? "pi"
            if unifiedCodex && completeKinds.contains("codex") && row.isRuntimeOnlyPlaceholder &&
                ["codex", "codexDesktop"].contains(effectiveKind) && !row.sessionId.hasPrefix("codex-history:") {
                return false
            }
            // A local transcript is not an active Codex route. Retire only the directory row;
            // an absent ID is not proof of an archive and must not erase the history itself.
            if unifiedCodex && effectiveKind == "codex" && row.sessionId.hasPrefix("codex-history:") && row.archived != true {
                if completeKinds.contains("codex") { return false }
                if let query = completeCodexQuery, query.directory == nil || query.directory == catalogDirectoryId(row.cwd) { return false }
            }
            if otherCodexView(row) || retained.contains(row.sessionId) || !cacheLoaded { return true }
            return !completeKinds.contains(effectiveKind)
        }.map { ($0.sessionId, $0) }, uniquingKeysWith: { _, last in last })
        for item in normalizedIncoming { merged[item.sessionId] = retainingSparseTitle(item, from: previousById[item.sessionId]) }
        let sessions = merged.values.sorted { $0.modifiedAt > $1.modifiedAt }
        return PreparedSessionCatalog(sessions: sessions, index: merged, changed: sessions != current)
    }
    func decode(_ rows: [[String: Any]]) -> [SessionSummary] {
        beforeWork?()
        return rows.compactMap { row in
            guard let data = try? JSONSerialization.data(withJSONObject: row) else { return nil }
            return try? JSONDecoder().decode(SessionSummary.self, from: data)
        }
    }
}

struct CatalogQuery: Codable, Equatable, Hashable {
    var text = ""
    var agentKind: String?
    var archived = false
    var provider = "all"
    var directory: String?
    var wire: [String: Any] { ["text": text, "agentKind": agentKind as Any? ?? NSNull(), "archived": archived, "provider": provider,
        "directory": directory as Any? ?? NSNull()] }
}

struct CatalogQueryResult {
    let query: CatalogQuery
    var range: HostCatalogRange
    let directoryCount: Int
    let providers: [String]
    let unknownProvider: Bool
    let providersTruncated: Bool
    var previewsComplete = false
    var directoryTotals: [String: Int] = [:]
    var loading = false
    var error: String?

    // Opening a directory can finish its active inventory while the host-wide range is still paged.
    func coversActiveCodex(in catalog: HostCatalogRange?) -> Bool {
        guard !loading, error == nil, !range.truncated, range.nextCursor == nil, !query.archived,
              query.text.isEmpty, query.provider == "all", query.agentKind == nil || query.agentKind == "codex",
              let catalog, !catalog.truncated, catalog.modelEpoch == range.modelEpoch,
              catalog.revision == range.revision, catalog.snapshotId == range.snapshotId else { return false }
        return catalog.value["backends"].array.contains {
            $0["kind"].string == "codex" && $0["ready"].bool == true && $0["complete"].bool == true
        }
    }
}

/// A fixed visible query owns all retries. Timer ticks can settle an existing read but never
/// start new pages; closing the view retires its request identity before any late result.
@MainActor
final class CatalogViewReads {
    private struct Read {
        let id: String
        let query: CatalogQuery
        let cursor: String?
        let started: Date
        var retried = false
    }
    private let send: ([String: Any]) -> Bool
    private let publish: (CatalogQueryResult, [SessionSummary]) -> Void
    private let now: () -> Date
    private var capability: (id: String, at: Date)?
    private(set) var supported = false
    private var visible = false
    private var query: CatalogQuery?
    private(set) var result: CatalogQueryResult?
    private var read: Read?
    private var recoveries = 0
    private var timer: Task<Void, Never>?

    init(send: @escaping ([String: Any]) -> Bool, publish: @escaping (CatalogQueryResult, [SessionSummary]) -> Void,
         now: @escaping () -> Date = Date.init) { self.send = send; self.publish = publish; self.now = now }
    func connect() {
        disconnect()
        if result?.error != nil { result = nil }
        let id = connectionRequestId(); capability = (id, now())
        _ = send(["type": "session.catalog.capabilities.request", "protocolVersion": orbisProtocolVersion, "requestId": id])
        timer = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 1_000_000_000) } catch { return }
                self?.tick()
            }
        }
    }
    func disconnect(resetProjection: Bool = false) {
        timer?.cancel(); timer = nil; supported = false; capability = nil; read = nil
        if resetProjection { result = nil; recoveries = 0 }
    }
    func setView(_ value: CatalogQuery?) {
        visible = value != nil
        guard let value else {
            read = nil
            if var old = result, old.loading { old.loading = false; result = old; publish(old, []) }
            return
        }
        if query != value { query = value; result = nil; read = nil; recoveries = 0 }
        if result == nil { needMore() }
    }
    func sourceChanged(epoch: String, revision: Int64) {
        guard let old = result, old.range.modelEpoch != epoch || revision > old.range.revision else { return }
        invalidate()
    }
    // A control-channel archive may overtake even the first query page, before it has a revision.
    func invalidate() {
        result = nil; read = nil
        if visible { needMore() }
    }
    func retryFailed() {
        guard result?.error != nil else { return }
        result = nil; read = nil; recoveries = 0
        if visible { needMore() }
    }
    func needMore() {
        guard visible, supported, let query, read == nil, result?.error == nil,
              result == nil || result?.range.nextCursor != nil else { return }
        let pending = Read(id: connectionRequestId(), query: query, cursor: result?.range.nextCursor, started: now())
        read = pending
        if var result { result.loading = true; self.result = result; publish(result, []) }
        if !send(body(pending)) { fail("send_failed") }
    }
    private func body(_ read: Read) -> [String: Any] {
        ["type": "session.catalog.query", "protocolVersion": orbisProtocolVersion, "requestId": read.id, "format": "v1",
         "query": read.query.wire, "cursor": read.cursor as Any? ?? NSNull(), "limit": 100]
    }
    func tick() {
        let time = now()
        if let capability, time.timeIntervalSince(capability.at) >= 20 { self.capability = nil }
        guard var pending = read else { return }
        if time.timeIntervalSince(pending.started) >= 45 { fail("timeout"); return }
        if !pending.retried, time.timeIntervalSince(pending.started) >= 25 {
            pending.retried = true; read = pending
            if !send(body(pending)) { fail("send_failed") }
        }
    }
    @discardableResult
    func consume(_ message: [String: Any]) -> Bool {
        guard let id = message["requestId"] as? String else { return false }
        if id == capability?.id {
            supported = message["type"] as? String == "session.catalog.capabilities" && message["format"] as? String == "v1"
            capability = nil
            if supported && visible { needMore() }
            return true
        }
        if message["type"] as? String == "session.catalog.page", id != read?.id { return true }
        guard let pending = read, pending.id == id else { return false }
        guard visible, pending.query == query else { read = nil; return true }
        guard message["type"] as? String == "session.catalog.page", message["format"] as? String == "v1",
              let raw = message["page"] as? [String: Any], let page: HostJSON = decode(raw) else {
            fail(message["code"] as? String ?? "invalid_page"); return true
        }
        if let error = page["error"].string {
            if error == "snapshot_changed", recoveries == 0 {
                recoveries += 1; read = nil; result = nil; needMore()
            } else { fail(error) }
            return true
        }
        guard let received = message["query"] as? [String: Any], let receivedQuery: CatalogQuery = decode(received), receivedQuery == pending.query,
              let epoch = page["modelEpoch"].string, let revision = page["revision"].integer,
              let snapshot = page["snapshotId"].string, let offset = page["offset"].integer,
              let total = page["totalSessions"].integer, let complete = page["complete"].bool,
              let truncated = page["truncated"].bool, page["sessions"].array.count <= 100,
              let directories = message["directoryCount"] as? Int, directories >= 0,
              let providers = message["providers"] as? [String] ?? result?.providers, providers.count <= 64,
              let unknown = message["unknownProvider"] as? Bool ?? result?.unknownProvider,
              let limited = message["providersTruncated"] as? Bool ?? result?.providersTruncated,
              let previews = message["previewsComplete"] as? Bool else {
            fail("invalid_page"); return true
        }
        let range: HostCatalogRange?
        if let old = result {
            let request = HostCatalogRequest(id: id, cursor: pending.cursor ?? "", modelEpoch: old.range.modelEpoch,
                revision: old.range.revision, snapshotId: old.range.snapshotId, offset: old.range.sessions.count)
            guard epoch == request.modelEpoch, revision == request.revision, snapshot == request.snapshotId,
                  offset == Int64(request.offset), total == Int64(old.range.totalSessions) else { fail("snapshot_changed"); return true }
            range = old.range.appending(page, request: request)
        } else {
            guard offset == 0 else { fail("invalid_page"); return true }
            range = HostCatalogRange(domain: HostDomain(domain: "catalog", modelEpoch: epoch, revision: revision,
                availability: "ready", completeness: complete ? "complete" : "partial",
                source: .init(producer: "host", sourceId: "catalog", sourceEpoch: epoch, sourceRevision: revision), checkedAt: 0,
                value: page, projectionComplete: true))
        }
        guard let range, range.truncated == truncated else { fail("invalid_page"); return true }
        read = nil
        var totals = result?.directoryTotals ?? [:]
        for row in page["sessions"].array {
            if let cwd = row["cwd"].string, let count = row["directoryTotal"].integer { totals[cwd] = Int(count) }
        }
        let updated = CatalogQueryResult(query: pending.query, range: range, directoryCount: directories,
            providers: providers, unknownProvider: unknown, providersTruncated: limited, previewsComplete: previews, directoryTotals: totals)
        result = updated
        let entries: [SessionSummary] = page["sessions"].decoded() ?? []
        publish(updated, entries)
        return true
    }
    private func fail(_ error: String) {
        guard let pending = read else { return }
        read = nil
        if var old = result { old.loading = false; old.error = error; result = old; publish(old, []); return }
        let raw: HostJSON = .object(["sessions": .array([]), "totalSessions": .number(0), "truncated": .bool(true), "nextCursor": .null])
        guard let range = HostCatalogRange(domain: HostDomain(domain: "catalog", modelEpoch: "unconfirmed", revision: 0,
            availability: "unknown", completeness: "unknown", source: .init(producer: "host", sourceId: "catalog", sourceEpoch: "unconfirmed", sourceRevision: 0),
            checkedAt: 0, value: raw, projectionComplete: false)) else { return }
        let failed = CatalogQueryResult(query: pending.query, range: range, directoryCount: 0, providers: [], unknownProvider: false,
            providersTruncated: false, error: error)
        result = failed; publish(failed, [])
    }
    private func decode<T: Decodable>(_ raw: [String: Any]) -> T? {
        guard let data = try? JSONSerialization.data(withJSONObject: raw) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
}
