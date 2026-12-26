import Foundation
import SQLite3
import CryptoKit

struct SessionTurnTiming: Codable, Equatable {
    let turnId: String
    let startedAt: Int64
    let durationMs: Int64?
    let turnIndex: Int64?
    let messageId: String?
    var outcome: String? = nil
    var valid: Bool {
        !turnId.isEmpty && turnId.utf16.count <= 256 && startedAt >= 0 && startedAt <= 9_007_199_254_740_991 &&
        durationMs.map { $0 >= 0 && $0 <= 9_007_199_254_740_991 } != false && turnIndex.map { $0 >= 0 } != false
    }
}

enum SessionHistoryRangeStatus: String, Codable {
    case complete, olderAvailable = "older_available", leafNotFound = "leaf_not_found"
    case rangeStartNotFound = "range_start_not_found", missingParent = "missing_parent"
    case cycleDetected = "cycle_detected", limitReached = "limit_reached"
}

struct SessionHistoryPage {
    var graph: CachedSessionGraph
    let entries: [CachedSessionGraph.Entry]
    let display: [String: CachedSessionGraph.Display]
    let turnTimings: [SessionTurnTiming]
    let hasOlder: Bool
    let complete: Bool
    let status: SessionHistoryRangeStatus
    let displayComplete: Bool
    var targetCovered = false
    var coverageGap: SessionCatchupGap?
    var messages: [ChatMessage] { graph.project(entries) }
}

struct SessionHistoryCommit {
    var evictedSessions: [String: [String]] = [:]
    var graph: CachedSessionGraph
    var page: SessionHistoryPage
    let committedEntries: [CachedSessionGraph.Entry]
    let committedDisplay: [String: CachedSessionGraph.Display]
    let turnTimings: [SessionTurnTiming]
    let epochChanged: Bool
    let displayChanged: Bool
}

struct SessionHistoryWork: Equatable {
    var pageReads = 0
    var coverageChecks = 0
    var committedPageHits = 0
}

/// Budget owned by one automatically reserved history window. Retries share the same byte/page
/// allowance; each retry is bounded against the largest legal page before it is sent.
struct SessionHistoryPrefetch: Equatable {
    static let maxEntries = 60
    static let maxResponseBytes = 128 * 1024
    static let maxPages = 4
    static let hardResponseBytes = 64 * 1024

    let scopeId: String
    let targetLeafId: String?
    var beforeEntryId: String? = nil
    var entries = 0
    var responseBytes = 0
    var responsePages = 0
    var paused = false

    var nextMaxEntries: Int { min(30, max(0, Self.maxEntries - entries)) }
    var nextMaxBytes: Int { min(Self.hardResponseBytes, max(0, Self.maxResponseBytes - responseBytes)) }
    var maxAttempts: Int {
        min(4 - responsePages, nextMaxBytes < 8192 ? 0 : max(0, (Self.maxResponseBytes - responseBytes) / nextMaxBytes))
    }
    var canContinue: Bool { !paused && entries < Self.maxEntries && responseBytes < Self.maxResponseBytes &&
        responsePages < Self.maxPages && maxAttempts > 0 }

    func addingCachedEntries(_ count: Int) -> SessionHistoryPrefetch {
        var next = self; next.entries = min(Self.maxEntries, entries + max(0, count)); return next
    }

    func addingResponse(entries count: Int, jsonBytes: Int, attempts: Int) -> SessionHistoryPrefetch {
        var next = self
        next.entries = min(Self.maxEntries, entries + max(0, count))
        next.responseBytes = min(Self.maxResponseBytes, responseBytes + max(0, jsonBytes) + nextMaxBytes * max(0, attempts - 1))
        next.responsePages = min(Self.maxPages, responsePages + max(1, attempts))
        return next
    }

    func spendingFailedAttempts(_ attempts: Int) -> SessionHistoryPrefetch {
        var next = self
        next.paused = true
        let sent = min(max(0, attempts), maxAttempts)
        next.responseBytes = min(Self.maxResponseBytes, responseBytes + nextMaxBytes * sent)
        next.responsePages = min(Self.maxPages, responsePages + sent)
        return next
    }
}

struct SessionHistorySummary: Equatable {
    let sessionId: String
    let epoch: String?
    let leafId: String?
    let entryCount: Int
    let modifiedAt: Int64
}
struct SessionHistoryBranch: Equatable {
    let leafId: String
    let message: ChatMessage?
    let timestamp: String?
}

/// Runtime ownership can change without reconnecting the Host. Invalidation is synchronous;
/// the short commit critical section either precedes that change or rejects the old owner.
final class SessionHistoryWriteLease: @unchecked Sendable {
    private let lock = NSLock()
    private var valid = true
    func invalidate() { lock.lock(); valid = false; lock.unlock() }
    func check() throws { try perform {} }
    func perform<T>(_ body: () throws -> T) throws -> T {
        lock.lock(); defer { lock.unlock() }
        guard valid else { throw SessionHistoryError.invalid(L10n.tr("会话写入归属已经失效")) }
        return try body()
    }
}

/// The UI invalidates a write lease synchronously before changing connection/selection ownership.
/// A transaction checks the same lease at BEGIN and under this lock at COMMIT. Disk work never
/// holds the lock, so cancelling one Host cannot wait behind another Host's history traversal.
private final class SessionHistoryWriteFence: @unchecked Sendable {
    private let lock = NSLock()
    private var generations: [String: UUID] = [:]
    func set(_ generation: UUID, key: String) { lock.lock(); generations[key] = generation; lock.unlock() }
    func invalidate(_ key: String) { lock.lock(); generations[key] = nil; lock.unlock() }
    func perform<T>(_ key: String, generation: UUID, _ body: () throws -> T) throws -> T {
        lock.lock(); defer { lock.unlock() }
        guard generations[key] == generation else { throw SessionHistoryError.invalid(L10n.tr("会话读取归属已经失效")) }
        return try body()
    }
    func check(_ key: String, generation: UUID) throws { try perform(key, generation: generation) {} }
}

// Never take the transaction fence (which covers COMMIT) on selection changes.
private final class OpenedHistory: @unchecked Sendable {
    private let lock = NSLock()
    private var sessions: [String: String] = [:]
    func set(_ session: String?, for key: String) -> Bool {
        lock.withLock {
            guard sessions[key] != session else { return false }
            sessions[key] = session
            return true
        }
    }
    func contains(_ key: String, _ session: String) -> Bool { lock.withLock { sessions[key] == session } }
}

/// SQLite is confined to this actor. Incoming pages update only their rows; reads materialize a
/// bounded parent range and its display/timing rows from one transaction. No full graph is read
/// or rewritten during normal ingestion. The old JSON cache is imported once, off the UI actor.
actor SessionHistoryWorker {
    private let root: URL
    private var database: SessionHistoryDatabase?
    private nonisolated let fence = SessionHistoryWriteFence()
    private let beforeCommit: (@Sendable () -> Void)?
    private let maxBytes: Int64
    private nonisolated let opened = OpenedHistory()
    init(root: URL, maxBytes: Int64 = 256 * 1024 * 1024, beforeCommit: (@Sendable () -> Void)? = nil) {
        self.root = root; self.maxBytes = maxBytes; self.beforeCommit = beforeCommit
    }
    nonisolated func setOpened(host: HostPairing, sessionId: String?) {
        let key = hostKeyPrefix(host)
        guard opened.set(sessionId, for: key), let sessionId else { return }
        Task { await touchOpened(key, sessionId) }
    }
    private func touchOpened(_ key: String, _ session: String) {
        if opened.contains(key, session) { try? db().touch(key: key, session: session) }
    }
    func remove(host: HostPairing, sessionId: String) throws {
        let database = try db()
        try database.writeTransaction { try database.removeSession(key: hostKeyPrefix(host), session: sessionId) }
    }
    nonisolated func setGeneration(_ generation: UUID, host: HostPairing) { fence.set(generation, key: hostKeyPrefix(host)) }
    nonisolated func invalidate(host: HostPairing) {
        setOpened(host: host, sessionId: nil)
        fence.invalidate(hostKeyPrefix(host))
    }
    private func db() throws -> SessionHistoryDatabase {
        if let database { return database }
        let opened = try SessionHistoryDatabase(root: root)
        database = opened; return opened
    }
    func workCounters() throws -> SessionHistoryWork { try db().work }
    func ingest(host: HostPairing, sessionId: String, cacheId: String? = nil, event: Data, wrapped: Bool = false, activate: Bool, generation: UUID,
                lease: SessionHistoryWriteLease? = nil, expectedEpoch: String? = nil, limit: Int = 256) throws -> SessionHistoryCommit {
        let key = hostKeyPrefix(host)
        try fence.check(key, generation: generation)
        try lease?.check()
        let database = try db()
        let storage = cacheId ?? sessionId
        if cacheId == nil { try database.migrateLegacy(host: host, sessionId: sessionId) }
        var result = try database.ingest(key: key, sessionId: storage, event: event, wrapped: wrapped, activate: activate,
            expectedEpoch: expectedEpoch, limit: limit, beforeCommit: {
                self.beforeCommit?()
                try self.fence.perform(key, generation: generation) {
                    if let lease { try lease.perform { try database.commit() } }
                    else { try database.commit() }
                }
            })
        // Maintenance cannot invalidate the acknowledgement of an already committed page.
        result.evictedSessions = (try? database.trim(maxBytes: maxBytes, opened: opened, written: (key, storage))) ?? [:]
        result.graph.sessionId = sessionId
        result.page.graph.sessionId = sessionId
        return result
    }
    func page(host: HostPairing, sessionId: String, cacheId: String? = nil, leafId: String? = nil, beforeEntryId: String? = nil,
              afterEntryId: String? = nil, limit: Int = 30) throws -> SessionHistoryPage {
        let database = try db()
        if cacheId == nil { try database.migrateLegacy(host: host, sessionId: sessionId) }
        var page = try database.readTransaction { try database.page(key: hostKeyPrefix(host), sessionId: cacheId ?? sessionId,
            leafId: leafId, before: beforeEntryId, after: afterEntryId, limit: limit) }
        if !page.entries.isEmpty { try database.touch(key: hostKeyPrefix(host), session: cacheId ?? sessionId) }
        page.graph.sessionId = sessionId
        return page
    }
    func entry(host: HostPairing, sessionId: String, cacheId: String? = nil, entryId: String) throws -> CachedSessionGraph.Entry? {
        let database = try db()
        if cacheId == nil { try database.migrateLegacy(host: host, sessionId: sessionId) }
        return try database.entry(key: hostKeyPrefix(host), sessionId: cacheId ?? sessionId, id: entryId)?.0
    }
    func foldedSpan(host: HostPairing, sessionId: String, cacheId: String? = nil, anchorEntryId: String) throws -> SessionFoldedProcessSpan? {
        let database = try db()
        if cacheId == nil { try database.migrateLegacy(host: host, sessionId: sessionId) }
        return try database.foldedSpan(key: hostKeyPrefix(host), sessionId: cacheId ?? sessionId, anchorId: anchorEntryId)?.0
    }
    func cachedFoldedRange(host: HostPairing, sessionId: String, cacheId: String? = nil, anchorEntryId: String, firstEntryId: String, maxEntries: Int = 500) throws -> ([CachedSessionGraph.Entry], [String: CachedSessionGraph.Display])? {
        let database = try db()
        let key = hostKeyPrefix(host)
        let storage = cacheId ?? sessionId
        if cacheId == nil { try database.migrateLegacy(host: host, sessionId: sessionId) }
        return try database.writeTransaction {
            guard let found = try database.cachedFoldedRange(key: key, sessionId: storage, anchorId: anchorEntryId, firstId: firstEntryId, limit: maxEntries) else {
                return nil
            }
            try database.clearFoldedSpan(key: key, session: storage, anchorId: anchorEntryId)
            return found
        }
    }
    func ingestProcessPage(host: HostPairing, sessionId: String, cacheId: String? = nil, event: [String: Any], generation: UUID,
                           lease: SessionHistoryWriteLease? = nil) throws -> (entries: [CachedSessionGraph.Entry], display: [String: CachedSessionGraph.Display], timings: [SessionTurnTiming], remainingSpan: SessionFoldedProcessSpan?) {
        let key = hostKeyPrefix(host)
        try fence.check(key, generation: generation)
        try lease?.check()
        let database = try db()
        let storage = cacheId ?? sessionId
        if cacheId == nil { try database.migrateLegacy(host: host, sessionId: sessionId) }
        return try database.ingestProcessPage(key: key, sessionId: storage, object: event, beforeCommit: {
            self.beforeCommit?()
            try self.fence.perform(key, generation: generation) {
                if let lease { try lease.perform { try database.commit() } }
                else { try database.commit() }
            }
        })
    }
    /// Only canonical ancestors proven to precede the authoritative display window are
    /// excluded. Unknown IDs, including transient live-message IDs, are preserved.
    func excludedDisplayEntries(host: HostPairing, sessionId: String, entryIds: [String]) throws -> Set<String> {
        guard !entryIds.isEmpty else { return [] }
        let database = try db(); try database.migrateLegacy(host: host, sessionId: sessionId)
        return try database.readTransaction {
            try database.excludedDisplayEntries(key: hostKeyPrefix(host), session: sessionId, entryIds: entryIds)
        }
    }
    func hasHistory(host: HostPairing, sessionId: String) throws -> Bool {
        let database = try db(); try database.migrateLegacy(host: host, sessionId: sessionId)
        return try database.metadata(key: hostKeyPrefix(host), sessionId: sessionId) != nil
    }
    func listCachedSessions(host: HostPairing) throws -> [SessionHistorySummary] {
        let database = try db(); try database.migrateLegacyDirectory(host: host)
        return try database.summaries(key: hostKeyPrefix(host))
    }
    func branches(host: HostPairing, sessionId: String, cacheId: String? = nil, limit: Int = 128) throws -> [SessionHistoryBranch] {
        let database = try db()
        if cacheId == nil { try database.migrateLegacy(host: host, sessionId: sessionId) }
        return try database.branches(key: hostKeyPrefix(host), sessionId: cacheId ?? sessionId, limit: limit)
    }
    func remove(host: HostPairing) throws {
        invalidate(host: host)
        let database = try db(); try database.remove(key: hostKeyPrefix(host))
        try? FileManager.default.removeItem(at: root.appendingPathComponent(historyStorageHash(hostKeyPrefix(host))))
    }
}

private func historyStorageHash(_ value: String) -> String { SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined() }
private enum HistorySQLValue { case text(String), integer(Int64), blob(Data), null }
private struct SessionHistoryMetadata {
    var epoch: String?
    var leaf: String?
    var window: String?
    var displayVersion: Int?
    var sourceSeq: Int64
    var modifiedAt: Int64
}
private final class SessionHistoryDatabase {
    private let root: URL
    private(set) var work = SessionHistoryWork()
    /// Only one bounded page is retained across all Hosts/Sessions. sourceSeq is deliberately
    /// absent: pure live patches still commit it, without invalidating unchanged canonical rows.
    private struct PageKey: Equatable {
        let host: String
        let session: String
        let epoch: String?
        let leaf: String?
        let window: String?
        let displayVersion: Int?
        let limit: Int
    }
    private var committedPage: (key: PageKey, page: SessionHistoryPage)?
    private var excludedCache: (host: String, session: String, epoch: String?, window: String,
                               candidates: Set<String>, excluded: Set<String>)?
    private func invalidateReadCaches() { committedPage = nil; excludedCache = nil }
    private var connection: OpaquePointer?
    private var statementCache: [String: OpaquePointer] = [:]
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    init(root: URL) throws {
        self.root = root
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        guard sqlite3_open_v2(root.appendingPathComponent("history.sqlite3").path, &connection,
            SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else { throw SessionHistoryError.invalid(L10n.tr("历史数据库无法打开")) }
        sqlite3_busy_timeout(connection, 5000)
        try execute("PRAGMA journal_mode=WAL", cacheable: false)
        try execute("PRAGMA synchronous=NORMAL", cacheable: false)
        try execute("PRAGMA foreign_keys=ON", cacheable: false)
        try execute("PRAGMA cache_size=-8192", cacheable: false)
        try execute("PRAGMA temp_store=MEMORY", cacheable: false)
        try execute("CREATE TABLE IF NOT EXISTS sessions(host TEXT NOT NULL,session TEXT NOT NULL,epoch TEXT,leaf TEXT,window_start TEXT,display_version INTEGER,source_seq INTEGER NOT NULL DEFAULT -1,modified_at INTEGER NOT NULL,PRIMARY KEY(host,session))", cacheable: false)
        try execute("CREATE TABLE IF NOT EXISTS entries(host TEXT NOT NULL,session TEXT NOT NULL,id TEXT NOT NULL,parent TEXT,body BLOB NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(host,session,id))", cacheable: false)
        try execute("CREATE TABLE IF NOT EXISTS entry_edges(host TEXT NOT NULL,session TEXT NOT NULL,id TEXT NOT NULL,parent TEXT,seq INTEGER NOT NULL,PRIMARY KEY(host,session,id)) WITHOUT ROWID", cacheable: false)
        try execute("CREATE INDEX IF NOT EXISTS entry_edge_parents ON entry_edges(host,session,parent)", cacheable: false)
        try execute("DROP INDEX IF EXISTS entry_parents", cacheable: false)
        try execute("CREATE TABLE IF NOT EXISTS display(host TEXT NOT NULL,session TEXT NOT NULL,id TEXT NOT NULL,entry_id TEXT,anchor TEXT,body BLOB NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(host,session,id))", cacheable: false)
        try execute("CREATE INDEX IF NOT EXISTS display_entries ON display(host,session,entry_id)", cacheable: false)
        try execute("CREATE TABLE IF NOT EXISTS timings(host TEXT NOT NULL,session TEXT NOT NULL,id TEXT NOT NULL,message_id TEXT,body BLOB NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(host,session,id))", cacheable: false)
        try execute("CREATE INDEX IF NOT EXISTS timing_messages ON timings(host,session,message_id)", cacheable: false)
        try execute("CREATE TABLE IF NOT EXISTS folded_spans(host TEXT NOT NULL,session TEXT NOT NULL,anchor_id TEXT NOT NULL,parent_id TEXT NOT NULL,first_id TEXT NOT NULL,body BLOB NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(host,session,anchor_id))", cacheable: false)
        try execute("CREATE INDEX IF NOT EXISTS folded_span_parents ON folded_spans(host,session,parent_id)", cacheable: false)
        try execute("CREATE TABLE IF NOT EXISTS history_access(host TEXT NOT NULL,session TEXT NOT NULL,PRIMARY KEY(host,session))", cacheable: false)
        try execute("CREATE TABLE IF NOT EXISTS retired_epochs(host TEXT NOT NULL,session TEXT NOT NULL,epoch TEXT NOT NULL,PRIMARY KEY(host,session,epoch))", cacheable: false)
        let currentVersion = (try? query("PRAGMA user_version", cacheable: false) { Int(sqlite3_column_int64($0, 0)) }.first) ?? 0
        if currentVersion < 2 {
            try execute("BEGIN IMMEDIATE", cacheable: false)
            do {
                try execute("INSERT OR REPLACE INTO entry_edges(host,session,id,parent,seq) SELECT host,session,id,parent,seq FROM entries", cacheable: false)
                try execute("PRAGMA user_version=2", cacheable: false)
                try execute("COMMIT", cacheable: false)
            } catch {
                try? execute("ROLLBACK", cacheable: false)
                throw error
            }
        }
    }
    deinit {
        for stmt in statementCache.values { sqlite3_finalize(stmt) }
        statementCache.removeAll()
        sqlite3_close(connection)
    }
    private func error() -> Error { SessionHistoryError.invalid(L10n.tr("历史数据库操作失败：") + String(cString: sqlite3_errmsg(connection))) }
    private func releaseStatement(_ stmt: OpaquePointer, cacheKey: String?, failed: Bool) {
        if !failed, let key = cacheKey, statementCache.count < 64, statementCache[key] == nil {
            sqlite3_reset(stmt)
            sqlite3_clear_bindings(stmt)
            statementCache[key] = stmt
        } else {
            sqlite3_finalize(stmt)
        }
    }
    private func statement(_ sql: String, _ values: [HistorySQLValue], cacheable: Bool = true) throws -> (OpaquePointer, String?) {
        let prepared: OpaquePointer
        let cacheKey: String? = cacheable ? sql : nil
        if cacheable, let existing = statementCache.removeValue(forKey: sql) {
            sqlite3_reset(existing)
            sqlite3_clear_bindings(existing)
            prepared = existing
        } else {
            var raw: OpaquePointer?
            guard sqlite3_prepare_v2(connection, sql, -1, &raw, nil) == SQLITE_OK, let raw else { throw error() }
            prepared = raw
        }
        do {
            for (index, value) in values.enumerated() {
                let position = Int32(index + 1), code: Int32
                switch value {
                case .text(let string): code = sqlite3_bind_text(prepared, position, string, -1, transient)
                case .integer(let integer): code = sqlite3_bind_int64(prepared, position, integer)
                case .blob(let data):
                    code = data.isEmpty
                        ? sqlite3_bind_zeroblob(prepared, position, 0)
                        : data.withUnsafeBytes { sqlite3_bind_blob(prepared, position, $0.baseAddress, Int32(data.count), transient) }
                case .null: code = sqlite3_bind_null(prepared, position)
                }
                guard code == SQLITE_OK else { throw error() }
            }
            return (prepared, cacheKey)
        } catch {
            releaseStatement(prepared, cacheKey: nil, failed: true)
            throw error
        }
    }
    private func text(_ stmt: OpaquePointer, _ index: Int32) -> String? {
        guard sqlite3_column_type(stmt, index) != SQLITE_NULL, let pointer = sqlite3_column_text(stmt, index) else { return nil }
        return String(cString: pointer)
    }
    private func blob(_ stmt: OpaquePointer, _ index: Int32) -> Data {
        let count = Int(sqlite3_column_bytes(stmt, index))
        guard count > 0, let pointer = sqlite3_column_blob(stmt, index) else { return Data() }
        return Data(bytes: pointer, count: count)
    }
    private func execute(_ sql: String, _ values: [HistorySQLValue] = [], cacheable: Bool = true) throws {
        let (prepared, cacheKey) = try statement(sql, values, cacheable: cacheable)
        var failed = false
        defer { releaseStatement(prepared, cacheKey: cacheKey, failed: failed) }
        let code = sqlite3_step(prepared)
        guard code == SQLITE_DONE || code == SQLITE_ROW else {
            failed = true
            throw error()
        }
    }
    private func query<T>(_ sql: String, _ values: [HistorySQLValue] = [], cacheable: Bool = true, row: (OpaquePointer) throws -> T) throws -> [T] {
        let (prepared, cacheKey) = try statement(sql, values, cacheable: cacheable)
        var failed = false
        defer { releaseStatement(prepared, cacheKey: cacheKey, failed: failed) }
        var result: [T] = []
        while true {
            let code = sqlite3_step(prepared)
            if code == SQLITE_DONE { return result }
            guard code == SQLITE_ROW else {
                failed = true
                throw error()
            }
            result.append(try row(prepared))
        }
    }
    func readTransaction<T>(_ body: () throws -> T) throws -> T {
        try transaction("BEGIN DEFERRED", body)
    }
    func writeTransaction<T>(_ body: () throws -> T) throws -> T {
        try transaction("BEGIN IMMEDIATE", body)
    }
    private func transaction<T>(_ begin: String, _ body: () throws -> T) throws -> T {
        try execute(begin)
        do { let value = try body(); try commit(); return value }
        catch { try? execute("ROLLBACK"); throw error }
    }
    func commit() throws { try execute("COMMIT") }
    func metadata(key: String, sessionId: String) throws -> SessionHistoryMetadata? {
        try query("SELECT epoch,leaf,window_start,display_version,source_seq,modified_at FROM sessions WHERE host=? AND session=?", [.text(key), .text(sessionId)]) { row in
            SessionHistoryMetadata(epoch: text(row, 0), leaf: text(row, 1), window: text(row, 2),
                displayVersion: sqlite3_column_type(row, 3) == SQLITE_NULL ? nil : Int(sqlite3_column_int64(row, 3)),
                sourceSeq: sqlite3_column_int64(row, 4), modifiedAt: sqlite3_column_int64(row, 5))
        }.first
    }
    private func saveMetadata(_ value: SessionHistoryMetadata, key: String, sessionId: String) throws {
        try execute("INSERT OR IGNORE INTO history_access VALUES(?,?)", [.text(key), .text(sessionId)])
        try execute("INSERT OR REPLACE INTO sessions VALUES(?,?,?,?,?,?,?,?)", [.text(key), .text(sessionId), value.epoch.map(HistorySQLValue.text) ?? .null,
            value.leaf.map(HistorySQLValue.text) ?? .null, value.window.map(HistorySQLValue.text) ?? .null,
            value.displayVersion.map { .integer(Int64($0)) } ?? .null, .integer(value.sourceSeq), .integer(value.modifiedAt)])
    }
    func entry(key: String, sessionId: String, id: String) throws -> (CachedSessionGraph.Entry, Int64)? {
        try query("SELECT body,seq FROM entries WHERE host=? AND session=? AND id=?", [.text(key), .text(sessionId), .text(id)]) { row in
            (try decoder.decode(CachedSessionGraph.Entry.self, from: blob(row, 0)), sqlite3_column_int64(row, 1))
        }.first
    }
    private func display(key: String, sessionId: String, id: String) throws -> (CachedSessionGraph.Display, Int64)? {
        try query("SELECT body,seq FROM display WHERE host=? AND session=? AND id=?", [.text(key), .text(sessionId), .text(id)]) { row in
            (try decoder.decode(CachedSessionGraph.Display.self, from: blob(row, 0)), sqlite3_column_int64(row, 1))
        }.first
    }
    private func storeEntry(_ value: CachedSessionGraph.Entry, seq: Int64, key: String, session: String) throws {
        let parentVal = value.parentId.map(HistorySQLValue.text) ?? .null
        try execute("INSERT INTO entries VALUES(?,?,?,?,?,?) ON CONFLICT(host,session,id) DO UPDATE SET parent=excluded.parent,body=excluded.body,seq=excluded.seq WHERE excluded.seq>=entries.seq",
            [.text(key), .text(session), .text(value.entryId), parentVal, .blob(try encoder.encode(value)), .integer(seq)])
        try execute("INSERT INTO entry_edges VALUES(?,?,?,?,?) ON CONFLICT(host,session,id) DO UPDATE SET parent=excluded.parent,seq=excluded.seq WHERE excluded.seq>=entry_edges.seq",
            [.text(key), .text(session), .text(value.entryId), parentVal, .integer(seq)])
    }
    private func storeDisplay(_ value: CachedSessionGraph.Display, seq: Int64, key: String, session: String) throws {
        let id = value.entryId ?? value.displayId
        try execute("INSERT INTO display VALUES(?,?,?,?,?,?,?) ON CONFLICT(host,session,id) DO UPDATE SET entry_id=excluded.entry_id,anchor=excluded.anchor,body=excluded.body,seq=excluded.seq WHERE excluded.seq>=display.seq",
            [.text(key), .text(session), .text(id), value.entryId.map(HistorySQLValue.text) ?? .null, value.anchor.map(HistorySQLValue.text) ?? .null, .blob(try encoder.encode(value)), .integer(seq)])
    }
    private func storeTiming(_ value: SessionTurnTiming, seq: Int64, key: String, session: String) throws {
        guard value.valid else { throw SessionHistoryError.invalid(L10n.tr("回合计时格式无效")) }
        try execute("INSERT INTO timings VALUES(?,?,?,?,?,?) ON CONFLICT(host,session,id) DO UPDATE SET message_id=excluded.message_id,body=excluded.body,seq=excluded.seq WHERE excluded.seq>=timings.seq",
            [.text(key), .text(session), .text(value.turnId), value.messageId.map(HistorySQLValue.text) ?? .null, .blob(try encoder.encode(value)), .integer(seq)])
    }
    func foldedSpan(key: String, sessionId: String, anchorId: String) throws -> (SessionFoldedProcessSpan, Int64)? {
        try query("SELECT body,seq FROM folded_spans WHERE host=? AND session=? AND anchor_id=?", [.text(key), .text(sessionId), .text(anchorId)]) { row in
            (try decoder.decode(SessionFoldedProcessSpan.self, from: blob(row, 0)), sqlite3_column_int64(row, 1))
        }.first
    }
    private func storeFoldedSpan(_ value: SessionFoldedProcessSpan, seq: Int64, key: String, session: String) throws {
        try execute("INSERT INTO folded_spans VALUES(?,?,?,?,?,?,?) ON CONFLICT(host,session,anchor_id) DO UPDATE SET parent_id=excluded.parent_id,first_id=excluded.first_id,body=excluded.body,seq=excluded.seq WHERE excluded.seq>=folded_spans.seq",
            [.text(key), .text(session), .text(value.anchorEntryId), .text(value.parentEntryId), .text(value.firstEntryId), .blob(try encoder.encode(value)), .integer(seq)])
    }
    func clearFoldedSpan(key: String, session: String, anchorId: String) throws {
        invalidateReadCaches()
        try execute("DELETE FROM folded_spans WHERE host=? AND session=? AND anchor_id=?", [.text(key), .text(session), .text(anchorId)])
    }
    private func retireExpandedFoldedSpans(key: String, session: String) throws {
        try execute("DELETE FROM folded_spans WHERE host=? AND session=? AND EXISTS (SELECT 1 FROM entry_edges a JOIN entry_edges p ON p.host=a.host AND p.session=a.session AND p.id=a.parent WHERE a.host=folded_spans.host AND a.session=folded_spans.session AND a.id=folded_spans.anchor_id)",
            [.text(key), .text(session)])
    }
    func cachedFoldedRange(key: String, sessionId: String, anchorId: String, firstId: String, limit: Int) throws -> ([CachedSessionGraph.Entry], [String: CachedSessionGraph.Display])? {
        guard limit > 0, let meta = try metadata(key: key, sessionId: sessionId), supportsDisplayProjection(meta.displayVersion),
              let anchor = try entry(key: key, sessionId: sessionId, id: anchorId)?.0,
              var currentId = anchor.parentId else { return nil }
        var reverse: [CachedSessionGraph.Entry] = []
        var visited: Set<String> = []
        var reachedFirst = false
        while reverse.count < min(500, limit) {
            guard visited.insert(currentId).inserted, let stored = try entry(key: key, sessionId: sessionId, id: currentId)?.0 else { return nil }
            reverse.append(stored)
            if stored.entryId == firstId { reachedFirst = true; break }
            guard let nextParent = stored.parentId else { return nil }
            currentId = nextParent
        }
        guard reachedFirst else { return nil }
        let entries = Array(reverse.reversed())
        var displayMap: [String: CachedSessionGraph.Display] = [:]
        for item in entries {
            guard let disp = try display(key: key, sessionId: sessionId, id: item.entryId)?.0 else { return nil }
            displayMap[item.entryId] = disp
        }
        return (entries, displayMap)
    }
    private static let effectiveParentSelect = "COALESCE((SELECT p.id FROM entry_edges p WHERE p.host=e.host AND p.session=e.session AND p.id=e.parent),(SELECT f.parent_id FROM folded_spans f WHERE f.host=e.host AND f.session=e.session AND f.anchor_id=e.id),e.parent)"
    private func isDescendant(key: String, session: String, child: String, ancestor: String) throws -> Bool {
        let ep = Self.effectiveParentSelect
        let rows = try query("WITH RECURSIVE ancestry(id,parent) AS (SELECT e.id,\(ep) FROM entry_edges e WHERE e.host=? AND e.session=? AND e.id=? UNION SELECT e.id,\(ep) FROM ancestry a CROSS JOIN entry_edges e ON e.host=? AND e.session=? AND e.id=a.parent) SELECT 1 FROM ancestry WHERE id=? LIMIT 1",
            [.text(key), .text(session), .text(child), .text(key), .text(session), .text(ancestor)]) { _ in true }
        return !rows.isEmpty
    }
    private func validateCycles(key: String, session: String, changed: [String]) throws {
        // Validate the effective (version-filtered) batch in memory once. Only a component's
        // edge into pre-existing SQLite ancestry needs a recursive query; checking every node
        // in a long appended suffix would turn a 500-row transaction into quadratic work.
        var effective: [String: CachedSessionGraph.Entry] = [:]
        for id in changed { effective[id] = try entry(key: key, sessionId: session, id: id)?.0 }
        var checked: Set<String> = []
        for id in changed where !checked.contains(id) {
            var next: String? = id, visiting: Set<String> = []
            while let value = next, !checked.contains(value), let entry = effective[value] {
                guard visiting.insert(value).inserted else { throw SessionHistoryError.invalid(L10n.tr("历史父节点形成循环")) }
                if let parent = entry.parentId, effective[parent] == nil,
                   try isDescendant(key: key, session: session, child: parent, ancestor: value) { throw SessionHistoryError.invalid(L10n.tr("历史父节点形成循环")) }
                next = entry.parentId
            }
            checked.formUnion(visiting)
        }
    }
    func ingest(key: String, sessionId: String, event: Data, wrapped: Bool, activate: Bool, expectedEpoch: String?, limit: Int,
                beforeCommit: () throws -> Void) throws -> SessionHistoryCommit {
        guard !sessionId.isEmpty, sessionId.utf16.count <= 256,
              let decoded = try JSONSerialization.jsonObject(with: event) as? [String: Any],
              !wrapped || decoded["type"] as? String == "runtime.event",
              let object = wrapped ? decoded["event"] as? [String: Any] : decoded,
              let source = object["source"] as? [String: Any], let epoch = source["epoch"] as? String,
              !epoch.isEmpty, epoch.utf16.count <= 256, source["ready"] as? Bool == true,
              let seq = sessionInteger(source["seq"]) else { throw SessionHistoryError.invalid(L10n.tr("历史来源或范围无效")) }
        // The historical cap applies to the event, not its transport wrapper. Check the
        // original rule on this worker so a large but valid envelope is not rejected.
        let eventBytes = wrapped ? try JSONSerialization.data(withJSONObject: object).count : event.count
        guard eventBytes <= 16 * 1024 * 1024 else { throw SessionHistoryError.invalid(L10n.tr("历史来源或范围无效")) }
        // Parse only this bounded packet. Cached parents are checked against SQLite below.
        let incoming = try CachedSessionGraph(sessionId: sessionId).merging(object, activate: activate)
        let timings = try (object["turnTimings"] as? [[String: Any]] ?? []).map { raw -> SessionTurnTiming in
            let value = try decoder.decode(SessionTurnTiming.self, from: JSONSerialization.data(withJSONObject: raw))
            guard value.valid else { throw SessionHistoryError.invalid(L10n.tr("回合计时格式无效")) }; return value
        }
        guard timings.count <= 500, Set(timings.map(\.turnId)).count == timings.count else { throw SessionHistoryError.invalid(L10n.tr("回合计时重复或超限")) }
        try execute("BEGIN IMMEDIATE")
        do {
            let previous = try metadata(key: key, sessionId: sessionId)
            if let expectedEpoch, previous?.epoch != expectedEpoch { throw SessionHistoryError.invalid(L10n.tr("历史缓存代次已经改变")) }
            let retired = try query("SELECT 1 FROM retired_epochs WHERE host=? AND session=? AND epoch=? LIMIT 1", [.text(key), .text(sessionId), .text(epoch)]) { _ in true }
            guard retired.isEmpty else { throw SessionHistoryError.invalid(L10n.tr("历史来源已被替换")) }
            let changedEpoch = previous?.epoch != nil && previous?.epoch != epoch
            let changedDisplay = !changedEpoch && previous?.displayVersion != nil && incoming.displayVersion != nil &&
                previous?.displayVersion != incoming.displayVersion
            if changedDisplay {
                // Only a current checkpoint may change display semantics; delayed pages stay on their original version.
                guard activate, object["type"] as? String != "session.patch", object["mode"] as? String != "append" else {
                    throw SessionHistoryError.invalid(L10n.tr("历史显示投影版本不兼容"))
                }
                try execute("DELETE FROM display WHERE host=? AND session=?", [.text(key), .text(sessionId)])
            }
            if changedEpoch || changedDisplay || !incoming.entries.isEmpty || !incoming.display.isEmpty || !incoming.foldedSpans.isEmpty || !timings.isEmpty {
                invalidateReadCaches()
            }
            if activate {
                let live = object["live"] as? [String: Any]
                guard live?["complete"] as? Bool == true else { throw SessionHistoryError.invalid(L10n.tr("当前会话清单尚未完整")) }
                if object["type"] as? String == "session.patch" {
                    guard previous?.epoch == epoch, let base = sessionInteger(object["baseSeq"]), previous?.sourceSeq == base,
                          seq > base, sessionInteger(object["seq"]) == seq, object["headCompleteness"] as? String == "complete" else { throw SessionHistoryError.invalid(L10n.tr("会话更新来源不连续")) }
                } else {
                    guard let checkpoint = object["checkpoint"] as? [String: Any], checkpoint["headCompleteness"] as? String == "complete",
                          checkpoint["inventoryComplete"] as? Bool == true,
                          let head = checkpoint["head"] as? [String: Any], let cursor = object["cursor"] as? [String: Any],
                          head["leafId"] as? String == cursor["leafId"] as? String else { throw SessionHistoryError.invalid(L10n.tr("会话检查点尚未完整")) }
                }
            }
            if changedEpoch {
                guard activate else { throw SessionHistoryError.invalid(L10n.tr("历史页不能替换来源")) }
                try execute("INSERT OR IGNORE INTO retired_epochs VALUES(?,?,?)", [.text(key), .text(sessionId), .text(previous!.epoch!)])
                for table in ["entries", "entry_edges", "display", "timings", "folded_spans"] { try execute("DELETE FROM \(table) WHERE host=? AND session=?", [.text(key), .text(sessionId)]) }
            } else if !activate, previous?.epoch != epoch { throw SessionHistoryError.invalid(L10n.tr("历史页来源尚未确认")) }
            if activate, let previous, previous.epoch == epoch, seq < previous.sourceSeq { throw SessionHistoryError.invalid(L10n.tr("历史快照落后于已提交状态")) }
            var meta = changedEpoch || previous == nil ? SessionHistoryMetadata(epoch: epoch, sourceSeq: -1, modifiedAt: 0) : previous!
            for entry in incoming.entries.values { try storeEntry(entry, seq: seq, key: key, session: sessionId) }
            for span in incoming.foldedSpans.values { try storeFoldedSpan(span, seq: seq, key: key, session: sessionId) }
            try retireExpandedFoldedSpans(key: key, session: sessionId)
            try validateCycles(key: key, session: sessionId, changed: Array(incoming.entries.keys))
            if incoming.displayVersion != nil {
                if activate, meta.window != incoming.windowStart { try execute("DELETE FROM display WHERE host=? AND session=? AND entry_id IS NULL", [.text(key), .text(sessionId)]) }
                for value in incoming.display.values where value.entryId != nil || seq >= meta.sourceSeq { try storeDisplay(value, seq: seq, key: key, session: sessionId) }
                meta.displayVersion = incoming.displayVersion
                if activate { meta.window = incoming.windowStart }
            }
            for timing in timings { try storeTiming(timing, seq: seq, key: key, session: sessionId) }
            if activate {
                if let cursor = (object["head"] as? [String: Any]) ?? (object["cursor"] as? [String: Any]) { meta.leaf = cursor["leafId"] as? String }
                if let leaf = meta.leaf, try entry(key: key, sessionId: sessionId, id: leaf) == nil { throw SessionHistoryError.invalid(L10n.tr("会话头节点尚未提交")) }
                meta.sourceSeq = seq
            }
            meta.epoch = epoch; meta.modifiedAt = Int64(Date().timeIntervalSince1970 * 1000)
            try saveMetadata(meta, key: key, sessionId: sessionId)
            let pageLimit = min(500, max(1, limit))
            let pageKey = PageKey(host: key, session: sessionId, epoch: meta.epoch, leaf: meta.leaf,
                window: meta.window, displayVersion: meta.displayVersion, limit: pageLimit)
            let page: SessionHistoryPage
            let cacheHit = committedPage?.key == pageKey
            if let cached = committedPage, cacheHit {
                page = cached.page; work.committedPageHits += 1
            } else {
                page = try self.page(key: key, sessionId: sessionId, leafId: meta.leaf, before: nil, after: nil, limit: pageLimit)
            }
            var graph = page.graph, committed: [CachedSessionGraph.Entry] = [], committedDisplay: [String: CachedSessionGraph.Display] = [:]
            let receivedOrder = (object["entries"] as? [[String: Any]] ?? []).compactMap { $0["entryId"] as? String }
            var emitted: Set<String> = []
            for id in receivedOrder where emitted.insert(id).inserted {
                if let stored = try entry(key: key, sessionId: sessionId, id: id) {
                    graph.entries[id] = stored.0; graph.entryVersions[id] = stored.1; committed.append(stored.0)
                }
            }
            for id in incoming.display.keys {
                if let stored = try display(key: key, sessionId: sessionId, id: id) {
                    graph.display[id] = stored.0; graph.displayVersions[id] = stored.1; committedDisplay[id] = stored.0
                }
            }
            for anchorId in incoming.foldedSpans.keys {
                if let stored = try foldedSpan(key: key, sessionId: sessionId, anchorId: anchorId) {
                    graph.foldedSpans[anchorId] = stored.0; graph.foldedSpanVersions[anchorId] = stored.1
                }
            }
            let committedTimings = try timings.compactMap { value in try timing(key: key, session: sessionId, id: value.turnId)?.0 }
            try beforeCommit()
            committedPage = (pageKey, page)
            return SessionHistoryCommit(graph: graph, page: page, committedEntries: committed, committedDisplay: committedDisplay,
                turnTimings: committedTimings, epochChanged: changedEpoch, displayChanged: changedDisplay)
        } catch { invalidateReadCaches(); try? execute("ROLLBACK"); throw error }
    }
    func ingestProcessPage(key: String, sessionId: String, object: [String: Any], beforeCommit: () throws -> Void) throws -> (entries: [CachedSessionGraph.Entry], display: [String: CachedSessionGraph.Display], timings: [SessionTurnTiming], remainingSpan: SessionFoldedProcessSpan?) {
        guard let anchorEntryId = object["anchorEntryId"] as? String, !anchorEntryId.isEmpty else {
            throw SessionHistoryError.invalid(L10n.tr("步骤锚点无效"))
        }
        let source = object["source"] as? [String: Any]
        let epoch = source?["epoch"] as? String
        let seq = sessionInteger(source?["seq"]) ?? 0
        var remainingSpan: SessionFoldedProcessSpan? = nil
        if let rawRem = object["remainingSpan"] as? [String: Any] {
            let remData = try JSONSerialization.data(withJSONObject: rawRem)
            remainingSpan = try decoder.decode(SessionFoldedProcessSpan.self, from: remData)
        }
        var syntheticObject = object
        if let rawRem = object["remainingSpan"] as? [String: Any] {
            syntheticObject["foldedSpans"] = [rawRem]
        }
        let incoming = try CachedSessionGraph(sessionId: sessionId).merging(syntheticObject, activate: false)
        let timings = try (object["turnTimings"] as? [[String: Any]] ?? []).map { raw -> SessionTurnTiming in
            let value = try decoder.decode(SessionTurnTiming.self, from: JSONSerialization.data(withJSONObject: raw))
            guard value.valid else { throw SessionHistoryError.invalid(L10n.tr("回合计时格式无效")) }
            return value
        }
        try execute("BEGIN IMMEDIATE")
        do {
            let previous = try metadata(key: key, sessionId: sessionId)
            if let epoch, let prevEpoch = previous?.epoch, prevEpoch != epoch {
                throw SessionHistoryError.invalid(L10n.tr("历史缓存代次已经改变"))
            }
            invalidateReadCaches()
            for item in incoming.entries.values { try storeEntry(item, seq: seq, key: key, session: sessionId) }
            if remainingSpan?.anchorEntryId != anchorEntryId {
                try execute("DELETE FROM folded_spans WHERE host=? AND session=? AND anchor_id=?", [.text(key), .text(sessionId), .text(anchorEntryId)])
            }
            if let remainingSpan {
                try storeFoldedSpan(remainingSpan, seq: seq, key: key, session: sessionId)
            }
            try retireExpandedFoldedSpans(key: key, session: sessionId)
            try validateCycles(key: key, session: sessionId, changed: Array(incoming.entries.keys))
            if incoming.displayVersion != nil {
                for value in incoming.display.values where value.entryId != nil {
                    try storeDisplay(value, seq: seq, key: key, session: sessionId)
                }
            }
            for item in timings { try storeTiming(item, seq: seq, key: key, session: sessionId) }
            let receivedOrder = (object["entries"] as? [[String: Any]] ?? []).compactMap { $0["entryId"] as? String }
            var committedEntries: [CachedSessionGraph.Entry] = []
            var seen: Set<String> = []
            for id in receivedOrder where seen.insert(id).inserted {
                if let stored = try entry(key: key, sessionId: sessionId, id: id) { committedEntries.append(stored.0) }
            }
            var committedDisplay: [String: CachedSessionGraph.Display] = [:]
            for id in incoming.display.keys {
                if let stored = try display(key: key, sessionId: sessionId, id: id) { committedDisplay[id] = stored.0 }
            }
            let committedTimings = try timings.compactMap { try timing(key: key, session: sessionId, id: $0.turnId)?.0 }
            let storedRemaining = try remainingSpan.flatMap { try foldedSpan(key: key, sessionId: sessionId, anchorId: $0.anchorEntryId)?.0 }
            try beforeCommit()
            return (committedEntries, committedDisplay, committedTimings, storedRemaining)
        } catch { invalidateReadCaches(); try? execute("ROLLBACK"); throw error }
    }
    private func timing(key: String, session: String, id: String) throws -> (SessionTurnTiming, Int64)? {
        try query("SELECT body,seq FROM timings WHERE host=? AND session=? AND id=?", [.text(key), .text(session), .text(id)]) {
            (try decoder.decode(SessionTurnTiming.self, from: blob($0, 0)), sqlite3_column_int64($0, 1))
        }.first
    }
    func page(key: String, sessionId: String, leafId: String?, before: String?, after: String?, limit: Int) throws -> SessionHistoryPage {
        work.pageReads += 1
        let meta = try metadata(key: key, sessionId: sessionId)
        let leaf = leafId ?? meta?.leaf
        var graph = CachedSessionGraph(sessionId: sessionId, epoch: meta?.epoch, leafId: leaf)
        graph.windowStart = meta?.window; graph.displayVersion = meta?.displayVersion
        func result(_ entries: [CachedSessionGraph.Entry], _ status: SessionHistoryRangeStatus, _ hasOlder: Bool, _ complete: Bool) throws -> SessionHistoryPage {
            var timings: [SessionTurnTiming] = []
            var seenTimingIds: Set<String> = []
            for entry in entries {
                if let stored = try display(key: key, sessionId: sessionId, id: entry.entryId) { graph.display[entry.entryId] = stored.0; graph.displayVersions[entry.entryId] = stored.1 }
                if let span = try foldedSpan(key: key, sessionId: sessionId, anchorId: entry.entryId) {
                    graph.foldedSpans[entry.entryId] = span.0; graph.foldedSpanVersions[entry.entryId] = span.1
                }
            }
            let heads = try query("SELECT id,body,seq FROM display WHERE host=? AND session=? AND entry_id IS NULL AND anchor='head' LIMIT 32", [.text(key), .text(sessionId)]) { row in
                (text(row, 0)!, try decoder.decode(CachedSessionGraph.Display.self, from: blob(row, 1)), sqlite3_column_int64(row, 2))
            }
            for (id, value, seq) in heads { graph.display[id] = value; graph.displayVersions[id] = seq }
            let messageIds = Set(graph.display.values.compactMap { $0.message?.messageId })
            for id in messageIds {
                let matching = try query("SELECT body FROM timings WHERE host=? AND session=? AND message_id=? LIMIT 8", [.text(key), .text(sessionId), .text(id)]) {
                    try decoder.decode(SessionTurnTiming.self, from: blob($0, 0))
                }
                for item in matching where seenTimingIds.insert(item.turnId).inserted { timings.append(item) }
            }
            let foldedTurnIds = Set(graph.foldedSpans.values.flatMap { $0.turnIds ?? [] })
            for tid in foldedTurnIds where !seenTimingIds.contains(tid) {
                if let item = try timing(key: key, session: sessionId, id: tid)?.0, seenTimingIds.insert(item.turnId).inserted {
                    timings.append(item)
                }
            }
            var excluded: Set<String> = []
            if let window = meta?.window {
                if let position = entries.firstIndex(where: { $0.entryId == window }) { excluded = Set(entries.prefix(position).map(\.entryId)) }
                else if let latest = entries.last, try isDescendant(key: key, session: sessionId, child: window, ancestor: latest.entryId) { excluded = Set(entries.map(\.entryId)) }
            }
            // Bounded graphs do not contain every ancestor of windowStart; explicitly omit these
            // older display rows so their projection obeys the same SQLite ancestry proof.
            for id in excluded { graph.display[id] = nil }
            let displayComplete = supportsDisplayProjection(meta?.displayVersion) && entries.allSatisfy { excluded.contains($0.entryId) || graph.display[$0.entryId] != nil }
            var page = SessionHistoryPage(graph: graph, entries: entries, display: graph.display, turnTimings: timings,
                hasOlder: hasOlder, complete: complete, status: status, displayComplete: displayComplete)
            if let leaf {
                let coverage = try coverage(key: key, session: sessionId, leaf: leaf, window: meta?.window)
                page.targetCovered = coverage.0 && supportsDisplayProjection(meta?.displayVersion)
                page.coverageGap = coverage.1
            } else { page.targetCovered = meta != nil }
            return page
        }
        guard limit > 0 else { return try result([], .limitReached, true, false) }
        guard let leaf else { return try result([], meta == nil ? .leafNotFound : .complete, false, meta != nil) }
        guard try entry(key: key, sessionId: sessionId, id: leaf) != nil else { return try result([], .leafNotFound, false, false) }
        var next: String? = leaf
        if let before {
            guard try isDescendant(key: key, session: sessionId, child: leaf, ancestor: before),
                  let boundary = try entry(key: key, sessionId: sessionId, id: before)?.0 else { return try result([], .rangeStartNotFound, false, false) }
            if let rawParent = boundary.parentId, try entry(key: key, sessionId: sessionId, id: rawParent) == nil,
               let bridged = try foldedSpan(key: key, sessionId: sessionId, anchorId: before)?.0.parentEntryId {
                next = bridged
            } else {
                next = boundary.parentId
            }
        }
        var rows: [CachedSessionGraph.Entry] = [], visited: Set<String> = [], status: SessionHistoryRangeStatus = .complete
        var reachedAfter = after == nil
        while var id = next, rows.count < min(500, limit) {
            if id == after { reachedAfter = true; next = nil; break }
            guard visited.insert(id).inserted else { status = .cycleDetected; break }
            var stored = try entry(key: key, sessionId: sessionId, id: id)
            if stored == nil, let prevId = rows.last?.entryId,
               let bridged = try foldedSpan(key: key, sessionId: sessionId, anchorId: prevId)?.0.parentEntryId,
               bridged != id {
                if bridged == after { reachedAfter = true; next = nil; break }
                guard visited.insert(bridged).inserted else { status = .cycleDetected; break }
                id = bridged
                stored = try entry(key: key, sessionId: sessionId, id: bridged)
            }
            guard let found = stored else { status = rows.isEmpty && before == nil ? .leafNotFound : .missingParent; break }
            rows.append(found.0); graph.entries[id] = found.0; graph.entryVersions[id] = found.1; next = found.0.parentId
        }
        if next == after, after != nil { reachedAfter = true; next = nil }
        if status == .complete, next != nil { status = .olderAvailable }
        if after != nil && !reachedAfter && status == .complete { status = .rangeStartNotFound }
        if after != nil && !reachedAfter && status == .olderAvailable { status = .limitReached }
        return try result(rows.reversed(), status, next != nil, status == .complete && reachedAfter)
    }
    private func coverage(key: String, session: String, leaf: String, window: String?) throws -> (Bool, SessionCatchupGap?) {
        work.coverageChecks += 1
        // Recursive sets live inside SQLite's bounded page cache/temp file, not an app-sized
        // graph. UNION terminates even a corrupt cycle and missing parents stay observable.
        // Every recursive step is written `<recursive set> CROSS JOIN entries` so SQLite keeps
        // that order and fetches each parent by primary key; left to the planner it scanned the
        // whole session through entry_parents on every step (quadratic in the session length).
        let ep = Self.effectiveParentSelect
        let cte = "WITH RECURSIVE path(id,parent) AS (SELECT e.id,\(ep) FROM entry_edges e WHERE e.host=? AND e.session=? AND e.id=? UNION SELECT e.id,\(ep) FROM path p CROSS JOIN entry_edges e ON e.host=? AND e.session=? AND e.id=p.parent), excluded(id,parent) AS (SELECT e.id,\(ep) FROM entry_edges e WHERE e.host=? AND e.session=? AND e.id=(SELECT \(ep) FROM entry_edges e WHERE e.host=? AND e.session=? AND e.id=?) UNION SELECT e.id,\(ep) FROM excluded x CROSS JOIN entry_edges e ON e.host=? AND e.session=? AND e.id=x.parent) "
        let bindings: [HistorySQLValue] = [.text(key), .text(session), .text(leaf), .text(key), .text(session), .text(key), .text(session), .text(key), .text(session), window.map(HistorySQLValue.text) ?? .null, .text(key), .text(session)]
        let missing = try query(cte + "SELECT p.parent FROM path p WHERE p.parent IS NOT NULL AND NOT EXISTS(SELECT 1 FROM entry_edges e WHERE e.host=? AND e.session=? AND e.id=p.parent) LIMIT 1", bindings + [.text(key), .text(session)]) { text($0, 0)! }.first
        if let missing {
            return (false, SessionCatchupGap(knownLeafId: try continuousLeaf(key: key, session: session, window: window, requireDisplay: false), targetLeafId: missing))
        }
        let root = try query(cte + "SELECT 1 FROM path WHERE parent IS NULL LIMIT 1", bindings) { _ in true }
        guard !root.isEmpty else {
            return (false, SessionCatchupGap(knownLeafId: try continuousLeaf(key: key, session: session, window: window, requireDisplay: false), targetLeafId: leaf))
        }
        let displayGap = try query(cte + "SELECT p.id,p.parent FROM path p WHERE NOT EXISTS(SELECT 1 FROM display d WHERE d.host=? AND d.session=? AND d.entry_id=p.id) AND NOT EXISTS(SELECT 1 FROM excluded x WHERE x.id=p.id) LIMIT 1", bindings + [.text(key), .text(session)]) { (text($0, 0)!, text($0, 1)) }.first
        if let displayGap {
            return (false, SessionCatchupGap(knownLeafId: try continuousLeaf(key: key, session: session, window: window, requireDisplay: true), targetLeafId: displayGap.0))
        }
        return (true, nil)
    }

    /// Catchup pages run from the root toward their requested target. Reusing nil after the
    /// first bounded page would ask the Host for that same prefix forever. A verified frontier
    /// may lie on a sibling branch: the Host resolves its common ancestor with the fixed target.
    /// Canonical holes use canonical coverage because compaction legitimately omits display
    /// rows before its window; after the chain connects, display holes use stricter coverage.
    private func continuousLeaf(key: String, session: String, window: String?, requireDisplay: Bool) throws -> String? {
        let ep = Self.effectiveParentSelect
        let sql = """
            WITH RECURSIVE excluded(id,parent) AS (
                SELECT e.id,\(ep) FROM entry_edges e WHERE e.host=? AND e.session=? AND e.id=(SELECT \(ep) FROM entry_edges e WHERE e.host=? AND e.session=? AND e.id=?)
                UNION SELECT e.id,\(ep) FROM excluded x CROSS JOIN entry_edges e ON e.host=? AND e.session=? AND e.id=x.parent
            ), available(id,parent,seq) AS (
                SELECT e.id,\(ep),e.seq FROM entry_edges e WHERE e.host=? AND e.session=? AND
                    (?=0 OR EXISTS(SELECT 1 FROM display d WHERE d.host=e.host AND d.session=e.session AND d.entry_id=e.id)
                        OR EXISTS(SELECT 1 FROM excluded x WHERE x.id=e.id))
            ), continuous(id,depth,seq) AS (
                SELECT id,0,seq FROM available WHERE parent IS NULL
                UNION ALL SELECT e.id,c.depth+1,e.seq FROM continuous c CROSS JOIN available e ON e.parent=c.id
            ) SELECT id FROM continuous ORDER BY depth DESC,seq DESC,id LIMIT 1
            """
        return try query(sql, [.text(key), .text(session), .text(key), .text(session), window.map(HistorySQLValue.text) ?? .null,
            .text(key), .text(session), .text(key), .text(session), .integer(requireDisplay ? 1 : 0)]) { text($0, 0)! }.first
    }

    func excludedDisplayEntries(key: String, session: String, entryIds: [String]) throws -> Set<String> {
        let meta = try metadata(key: key, sessionId: session)
        guard let window = meta?.window else { return [] }
        let candidateIds = Set(entryIds)
        if let cached = excludedCache, cached.host == key, cached.session == session,
           cached.epoch == meta?.epoch, cached.window == window, cached.candidates == candidateIds { return cached.excluded }
        // Candidate IDs are already bounded by the caller's loaded window. A temporary table
        // avoids SQLite variable limits and traversing a long ancestor chain once per chunk;
        // only matching candidate IDs cross the database boundary.
        try execute("CREATE TEMP TABLE IF NOT EXISTS display_filter_candidates(id TEXT NOT NULL PRIMARY KEY)")
        try execute("DELETE FROM temp.display_filter_candidates")
        defer { try? execute("DELETE FROM temp.display_filter_candidates") }
        let candidates = Array(candidateIds)
        for start in stride(from: 0, to: candidates.count, by: 256) {
            let batch = candidates[start..<min(start + 256, candidates.count)]
            let values = Array(repeating: "(?)", count: batch.count).joined(separator: ",")
            try execute("INSERT INTO temp.display_filter_candidates(id) VALUES " + values, batch.map(HistorySQLValue.text), cacheable: false)
        }
        let ep = Self.effectiveParentSelect
        let sql = """
            WITH RECURSIVE excluded(id,parent) AS (
                SELECT e.id,\(ep) FROM entry_edges e WHERE e.host=? AND e.session=? AND e.id=(SELECT \(ep) FROM entry_edges e WHERE e.host=? AND e.session=? AND e.id=?)
                UNION SELECT e.id,\(ep) FROM excluded x CROSS JOIN entry_edges e ON e.host=? AND e.session=? AND e.id=x.parent
            ) SELECT x.id FROM excluded x JOIN temp.display_filter_candidates c ON c.id=x.id
            """
        let excluded = Set(try query(sql, [.text(key), .text(session), .text(key), .text(session), .text(window), .text(key), .text(session)]) { text($0, 0)! })
        excludedCache = (key, session, meta?.epoch, window, candidateIds, excluded)
        return excluded
    }

    func summaries(key: String) throws -> [SessionHistorySummary] {
        try query("SELECT s.session,s.epoch,s.leaf,(SELECT count(*) FROM entry_edges e WHERE e.host=s.host AND e.session=s.session),s.modified_at FROM sessions s WHERE s.host=? ORDER BY s.modified_at DESC", [.text(key)]) {
            SessionHistorySummary(sessionId: text($0, 0)!, epoch: text($0, 1), leafId: text($0, 2), entryCount: Int(sqlite3_column_int64($0, 3)), modifiedAt: sqlite3_column_int64($0, 4))
        }
    }
    func branches(key: String, sessionId: String, limit: Int) throws -> [SessionHistoryBranch] {
        try readTransaction {
            let leaves = try query("SELECT e.id,e.body FROM entries e WHERE e.host=? AND e.session=? AND NOT EXISTS(SELECT 1 FROM entry_edges child WHERE child.host=e.host AND child.session=e.session AND child.parent=e.id) AND NOT EXISTS(SELECT 1 FROM folded_spans f WHERE f.host=e.host AND f.session=e.session AND f.parent_id=e.id) ORDER BY e.seq DESC,e.id LIMIT ?",
                [.text(key), .text(sessionId), .integer(Int64(min(500, max(1, limit))))]) { row in
                    (text(row, 0)!, try decoder.decode(CachedSessionGraph.Entry.self, from: blob(row, 1)))
                }
            return try leaves.map { id, entry in SessionHistoryBranch(leafId: id, message: try display(key: key, sessionId: sessionId, id: id)?.0.message, timestamp: entry.value["timestamp"].string) }
        }
    }
    // REPLACE assigns a new rowid, so two visits in the same millisecond stay ordered.
    func touch(key: String, session: String) throws {
        try execute("INSERT OR REPLACE INTO history_access SELECT host,session FROM sessions WHERE host=? AND session=?", [.text(key), .text(session)])
    }
    private static let tables = ["entries", "entry_edges", "display", "timings", "folded_spans", "sessions", "retired_epochs", "history_access"]
    func removeSession(key: String, session: String) throws {
        invalidateReadCaches()
        for table in Self.tables {
            try execute("DELETE FROM \(table) WHERE host=? AND session=?", [.text(key), .text(session)])
        }
    }
    func trim(maxBytes: Int64, opened: OpenedHistory, written: (String, String)) throws -> [String: [String]] {
        // Free SQLite pages are reusable. Avoid scanning payloads (or VACUUM) on every patch.
        func overBudget() throws -> Bool {
            try query("SELECT (page_count-freelist_count)*page_size FROM pragma_page_count,pragma_freelist_count,pragma_page_size", []) {
                sqlite3_column_int64($0, 0) > maxBytes
            }.first == true
        }
        guard try overBudget() else { return [:] }
        return try writeTransaction {
            let oldest = try query("SELECT s.host,s.session FROM sessions s LEFT JOIN history_access a USING(host,session) ORDER BY a.rowid,s.modified_at", []) {
                (text($0, 0)!, text($0, 1)!)
            }
            var evicted: [String: [String]] = [:]
            for (host, session) in oldest where written != (host, session) && !opened.contains(host, session) {
                try removeSession(key: host, session: session)
                evicted[host, default: []].append(session)
                if try !overBudget() { break }
            }
            return evicted
        }
    }
    func remove(key: String) throws {
        invalidateReadCaches()
        try writeTransaction {
            for table in Self.tables { try execute("DELETE FROM \(table) WHERE host=?", [.text(key)]) }
        }
    }
    func migrateLegacyDirectory(host: HostPairing) throws {
        let folder = root.appendingPathComponent(historyStorageHash(hostKeyPrefix(host)))
        guard let files = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) else { return }
        for file in files where file.pathExtension == "json" {
            guard let graph = try? decoder.decode(CachedSessionGraph.self, from: Data(contentsOf: file)), supportsDisplayProjection(graph.displayVersion) else { continue }
            try migrateLegacy(host: host, sessionId: graph.sessionId)
        }
    }
    func migrateLegacy(host: HostPairing, sessionId: String) throws {
        let key = hostKeyPrefix(host)
        guard try metadata(key: key, sessionId: sessionId) == nil else { return }
        let file = root.appendingPathComponent(historyStorageHash(key)).appendingPathComponent(historyStorageHash(sessionId) + ".json")
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        let graph = try decoder.decode(CachedSessionGraph.self, from: Data(contentsOf: file))
        guard graph.sessionId == sessionId, supportsDisplayProjection(graph.displayVersion) else { return }
        invalidateReadCaches()
        try execute("BEGIN IMMEDIATE")
        do {
            for (id, entry) in graph.entries { try storeEntry(entry, seq: graph.entryVersions[id] ?? 0, key: key, session: sessionId) }
            try validateCycles(key: key, session: sessionId, changed: Array(graph.entries.keys))
            for (id, display) in graph.display { try storeDisplay(display, seq: graph.displayVersions[id] ?? 0, key: key, session: sessionId) }
            let seq = graph.entryVersions.values.max() ?? 0
            try saveMetadata(SessionHistoryMetadata(epoch: graph.epoch, leaf: graph.leafId, window: graph.windowStart, displayVersion: graph.displayVersion, sourceSeq: seq,
                modifiedAt: Int64(Date().timeIntervalSince1970 * 1000)), key: key, sessionId: sessionId)
            try commit()
        } catch { try? execute("ROLLBACK"); throw error }
        try? FileManager.default.moveItem(at: file, to: file.appendingPathExtension("migrated"))
    }
}
