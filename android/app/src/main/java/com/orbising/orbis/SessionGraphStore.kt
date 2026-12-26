package com.orbising.orbis

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.database.sqlite.SQLiteStatement
import java.io.File
import java.util.ArrayDeque
import java.security.MessageDigest
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Candidates are in SQLite access order. A just-committed batch must remain
 * readable until its consumer has materialized the bounded page. */
internal fun evictOldestHistory(oldest: List<String>, opened: String?, written: String, removeAndCheckBudget: (String) -> Boolean): List<String> {
    val evicted = mutableListOf<String>()
    for (id in oldest) {
        if (id == written || id == opened) continue
        evicted += id
        if (removeAndCheckBudget(id)) break
    }
    return evicted
}

class SessionGraphStoreException(message: String) : IllegalStateException(message)

/**
 * 一次读出的显示缓存。版本、窗口与显示结果同源：缺任何一项都不能当作可用显示状态。
 */
data class SessionDisplayCache(
    val version: Int? = null,
    val windowStart: String? = null,
    val entries: Map<String, DisplayEntry> = emptyMap(),
)

private val SESSION_GRAPH_CONFLICT_MESSAGES = setOf("entry_conflict", "turn_timing_conflict")

/**
 * Invalid remote batches roll back; accepted source corrections replace stale cached rows.
 */
internal fun isSessionGraphConflict(error: Throwable?): Boolean =
    error is SessionGraphStoreException && error.message in SESSION_GRAPH_CONFLICT_MESSAGES

private const val STALE_SESSION_GRAPH_WRITE = "stale_snapshot"

internal const val SESSION_GRAPH_UPSERT_ENTRY_SQL =
    "INSERT OR REPLACE INTO session_entries(session_id, entry_id, parent_id, type, timestamp, payload, legacy_format, source_seq) VALUES (?, ?, ?, ?, ?, ?, 0, ?)"

internal const val SESSION_GRAPH_UPSERT_EDGE_SQL =
    "INSERT OR REPLACE INTO session_entry_edges(session_id, entry_id, parent_id, verified_depth, source_seq) VALUES (?, ?, ?, NULL, ?)"

internal const val SESSION_GRAPH_UPSERT_TIMING_SQL =
    "INSERT OR REPLACE INTO session_turn_timings(session_id, turn_id, payload, updated_at, source_seq) VALUES (?, ?, ?, ?, ?)"

internal const val SESSION_GRAPH_UPSERT_DISPLAY_SQL =
    "INSERT OR REPLACE INTO session_display_entries(session_id, display_id, entry_id, payload) VALUES (?, ?, ?, ?)"

internal const val SESSION_GRAPH_UPSERT_FOLDED_SPAN_SQL =
    "INSERT OR REPLACE INTO session_folded_spans(session_id, anchor_entry_id, parent_entry_id, first_entry_id, payload, source_seq) VALUES (?, ?, ?, ?, ?, ?)"

internal fun monotonicSessionSourceSeq(previousSeq: Long, incomingSource: SessionSourceEpoch?): Long =
    maxOf(previousSeq, incomingSource?.seq ?: -1L)

/**
 * Canonical, session-scoped Entry storage. A branch is a query from a leaf through parent IDs;
 * it is never copied into a separate branch or page record.
 */
class SessionGraphStore(
    context: Context,
    private val json: Json = Json { ignoreUnknownKeys = true },
    directoryName: String = "session-tree-store",
    private val maxBytes: Long = 256L * 1024 * 1024,
) {
    private val appContext = context.applicationContext
    private val directory = File(appContext.filesDir, directoryName).also {
        require(directoryName.isNotBlank() && '/' !in directoryName && '\\' !in directoryName)
    }
    private val databases = mutableMapOf<String, GraphDatabase>()
    private val evictions = mutableMapOf<String, MutableSet<String>>()

    private val opened = java.util.concurrent.ConcurrentHashMap<String, String>()

    @Synchronized
    fun takeEvictions(device: DeviceCredential): Set<String> = evictions.remove(cacheIdentity(device)).orEmpty()

    // Selection must never wait for the synchronized SQLite writer.
    fun setOpened(device: DeviceCredential, sessionId: String?): Boolean {
        val identity = cacheIdentity(device)
        val previous = if (sessionId == null) opened.remove(identity) else opened.put(identity, sessionId)
        return previous != sessionId
    }

    @Synchronized
    fun touch(device: DeviceCredential, sessionId: String) {
        // A page can be reopened from RAM; refresh the LRU even when no branch read is needed.
        database(device).writableDatabase.execSQL(
            "INSERT OR REPLACE INTO session_access SELECT session_id FROM session_access WHERE session_id = ?", arrayOf(sessionId),
        )
    }

    // ADR-0025 §2：同版本可覆盖（revert/原生更正靠它修复）；只拦更旧版本，别改成「同版本即冲突」。
    @Synchronized
    fun upsert(
        device: DeviceCredential,
        sessionId: String,
        entries: Collection<SessionGraphEntry>,
        leafId: String? = null,
        turnTimings: Collection<TurnTiming> = emptyList(),
        writeGuard: (() -> Boolean)? = null,
        agentKind: String? = null,
        source: SessionSourceEpoch? = null,
        activateSource: Boolean = false,
        /** 产出方给出的显示投影：与这批条目同源，落在同一笔事务里。 */
        display: DisplayBatch? = null,
        /** ADR-0137：与这批条目同源的折叠过程摘要。 */
        foldedSpans: Collection<SessionFoldedProcessSpan> = emptyList(),
        /** ADR-0137：本次按需展开后显式退休的 anchorEntryId 集合。 */
        clearedFoldedAnchors: Collection<String> = emptyList(),
    ) {
        if (entries.isEmpty() && leafId == null && turnTimings.isEmpty() && source == null &&
            display?.entries.isNullOrEmpty() && foldedSpans.isEmpty() && clearedFoldedAnchors.isEmpty()) return
        require(sessionId.isNotBlank()) { "session_id_required" }
        turnTimings.forEach(::validateTurnTiming)
        if (writeGuard?.invoke() == false) throw SessionGraphStoreException(STALE_SESSION_GRAPH_WRITE)
        val graphDb = database(device)
        val database = graphDb.writableDatabase
        database.beginTransaction()
        try {
            if (writeGuard?.invoke() == false) throw SessionGraphStoreException(STALE_SESSION_GRAPH_WRITE)
            if (agentKind == "codex") {
                rebuildCodexGraph(database, sessionId)
                migrateCodexRows(database, sessionId)
            }
            if (source != null) {
                require(source.ready) { "source_not_ready" }
                val epoch = cacheEpoch(database, sessionId)
                if (epoch != source.epoch) {
                    require(activateSource) { "source_epoch_not_accepted" }
                    for (table in listOf(
                        "session_entries", "session_entry_edges", "session_cursors", "session_turn_timings", "session_sync_progress",
                        "session_display_entries", "session_display_windows", "session_folded_spans",
                    )) {
                        database.delete(table, "session_id = ?", arrayOf(sessionId))
                    }
                    database.execSQL("INSERT OR REPLACE INTO session_cache_epochs(session_id, epoch) VALUES (?, ?)",
                        arrayOf(sessionId, source.epoch))
                }
            }
            val entryLookupCache = HashMap<String, OptionalEntry>()
            val sourceSeqCache = HashMap<String, Long>()
            fun cachedFind(id: String): SessionGraphEntry? {
                val hit = entryLookupCache[id]
                if (hit != null) return hit.entry
                val loaded = find(database, sessionId, id)
                entryLookupCache[id] = OptionalEntry(loaded)
                return loaded
            }
            fun cachedSourceSeq(id: String): Long =
                sourceSeqCache.getOrPut(id) { storedSourceSeq(database, sessionId, id) }

            val batch = validateCanonicalEntries(entries, { null })
            val effective = batch.values.map { entry ->
                if (source != null && source.seq < cachedSourceSeq(entry.entryId))
                    cachedFind(entry.entryId) ?: entry else entry
            }
            val received = validateCanonicalEntries(
                effective,
                lookup = ::cachedFind,
                parentOf = { id ->
                    // Only the unversioned immutable path can stop at a previously verified
                    // ancestor. Authority corrections must check the complete affected chain.
                    if (source == null && storedDepth(database, sessionId, id) != null) null
                    else entryLookupCache[id]?.let { if (it.entry != null) it.entry.parentId else null }
                        ?: storedParent(database, sessionId, id)
                },
                authoritative = source != null,
            )
            val corrected = received.values.any { entry ->
                cachedFind(entry.entryId)?.let { it != entry } == true
            }
            if (corrected) {
                // Parent corrections invalidate every depth derived from the previous graph.
                database.execSQL("UPDATE session_entries SET verified_depth = NULL WHERE session_id = ?", arrayOf(sessionId))
                database.execSQL("UPDATE session_entry_edges SET verified_depth = NULL WHERE session_id = ?", arrayOf(sessionId))
                database.delete("session_sync_progress", "session_id = ?", arrayOf(sessionId))
            }
            val upsertEntryStmt = graphDb.upsertEntryStatement(database)
            val upsertEdgeStmt = graphDb.upsertEdgeStatement(database)
            for (entry in received.values) {
                val existing = cachedFind(entry.entryId)
                if (existing == entry) {
                    if (source != null) {
                        database.execSQL(
                            "UPDATE session_entries SET source_seq = MAX(source_seq, ?) WHERE session_id = ? AND entry_id = ?",
                            arrayOf<Any>(source.seq, sessionId, entry.entryId))
                        database.execSQL(
                            "UPDATE session_entry_edges SET source_seq = MAX(source_seq, ?) WHERE session_id = ? AND entry_id = ?",
                            arrayOf<Any>(source.seq, sessionId, entry.entryId))
                        val prevSeq = sourceSeqCache[entry.entryId]
                        if (prevSeq != null && source.seq > prevSeq) sourceSeqCache[entry.entryId] = source.seq
                    }
                    continue
                }
                val effectiveSeq = monotonicSessionSourceSeq(cachedSourceSeq(entry.entryId), source)
                upsertEntryStmt.clearBindings()
                upsertEntryStmt.bindString(1, sessionId)
                upsertEntryStmt.bindString(2, entry.entryId)
                if (entry.parentId == null) upsertEntryStmt.bindNull(3) else upsertEntryStmt.bindString(3, entry.parentId)
                upsertEntryStmt.bindString(4, entry.type)
                upsertEntryStmt.bindString(5, entry.timestamp)
                upsertEntryStmt.bindString(6, json.encodeToString(entry.data))
                upsertEntryStmt.bindLong(7, effectiveSeq)
                upsertEntryStmt.executeInsert()

                upsertEdgeStmt.clearBindings()
                upsertEdgeStmt.bindString(1, sessionId)
                upsertEdgeStmt.bindString(2, entry.entryId)
                if (entry.parentId == null) upsertEdgeStmt.bindNull(3) else upsertEdgeStmt.bindString(3, entry.parentId)
                upsertEdgeStmt.bindLong(4, effectiveSeq)
                upsertEdgeStmt.executeInsert()

                entryLookupCache[entry.entryId] = OptionalEntry(entry)
                sourceSeqCache[entry.entryId] = effectiveSeq
            }
            val upsertTimingStmt = graphDb.upsertTimingStatement(database)
            for (timing in turnTimings) {
                val existing = findStoredTiming(database, sessionId, timing.turnId)
                val prevTimingSeq = storedTimingSourceSeq(database, sessionId, timing.turnId)
                if (source != null && source.seq < prevTimingSeq) continue
                val merged = mergeCanonicalTiming(existing.takeIf { source == null }, timing)
                if (existing == merged) {
                    if (source != null) database.execSQL(
                        "UPDATE session_turn_timings SET source_seq = MAX(source_seq, ?) WHERE session_id = ? AND turn_id = ?",
                        arrayOf<Any>(source.seq, sessionId, timing.turnId))
                    continue
                }
                val effectiveTimingSeq = monotonicSessionSourceSeq(prevTimingSeq, source)
                upsertTimingStmt.clearBindings()
                upsertTimingStmt.bindString(1, sessionId)
                upsertTimingStmt.bindString(2, timing.turnId)
                upsertTimingStmt.bindString(3, json.encodeToString(merged))
                upsertTimingStmt.bindLong(4, System.currentTimeMillis())
                upsertTimingStmt.bindLong(5, effectiveTimingSeq)
                upsertTimingStmt.executeInsert()
            }
            // 被盘上更新版本顶掉的线上条目不能带走它那一行显示结果：条目与解释必须始终同源。
            val superseded = batch.keys.filterTo(mutableSetOf()) { entryId ->
                source != null && source.seq < cachedSourceSeq(entryId)
            }
            writeDisplay(graphDb, database, sessionId, display, superseded)
            for (anchorId in clearedFoldedAnchors) {
                if (anchorId.isNotBlank()) {
                    database.delete(
                        "session_folded_spans",
                        "session_id = ? AND anchor_entry_id = ?",
                        arrayOf(sessionId, anchorId),
                    )
                }
            }
            if (foldedSpans.isNotEmpty()) {
                val stmt = graphDb.upsertFoldedSpanStatement(database)
                for (span in foldedSpans) {
                    if (span.anchorEntryId.isBlank() || span.parentEntryId.isBlank() || span.firstEntryId.isBlank()) continue
                    if (span.anchorEntryId in superseded) continue
                    val prevSpanSeq = storedFoldedSpanSourceSeq(database, sessionId, span.anchorEntryId)
                    if (source != null && source.seq < prevSpanSeq) continue
                    val effectiveSpanSeq = monotonicSessionSourceSeq(prevSpanSeq, source)
                    stmt.clearBindings()
                    stmt.bindString(1, sessionId)
                    stmt.bindString(2, span.anchorEntryId)
                    stmt.bindString(3, span.parentEntryId)
                    stmt.bindString(4, span.firstEntryId)
                    stmt.bindString(5, json.encodeToString(span))
                    stmt.bindLong(6, effectiveSpanSeq)
                    stmt.executeInsert()
                }
            }
            // 一旦 anchor 的真实直系 parent_id 已落盘，对应的折叠桥接自动退休，绝不残留过期摘要。
            database.execSQL(
                """
                DELETE FROM session_folded_spans
                WHERE session_id = ?
                  AND EXISTS (
                      SELECT 1
                      FROM session_entry_edges a
                      JOIN session_entry_edges p
                        ON p.session_id = a.session_id AND p.entry_id = a.parent_id
                      WHERE a.session_id = session_folded_spans.session_id
                        AND a.entry_id = session_folded_spans.anchor_entry_id
                  )
                """.trimIndent(),
                arrayOf(sessionId),
            )
            if (leafId != null) {
                val storedLeaf = findStored(database, sessionId, leafId)
                if (storedLeaf == null) throw SessionGraphStoreException("leaf_not_found")
                val previousLeaf = latestLeaf(device, sessionId)
                if (source != null || previousLeaf == null || !isAncestor(database, sessionId, leafId, previousLeaf)) database.execSQL(
                    """
                    INSERT OR REPLACE INTO session_cursors(session_id, leaf_id, updated_at)
                    VALUES (?, ?, ?)
                    """.trimIndent(),
                    arrayOf<Any?>(sessionId, leafId, System.currentTimeMillis()),
                )
            }
            val coverageIds = if (corrected) database.rawQuery(
                "SELECT entry_id FROM session_entry_edges WHERE session_id = ? AND parent_id IS NULL", arrayOf(sessionId),
            ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0)) } } else received.keys
            promoteCoverage(database, sessionId, coverageIds, leafId)
            database.execSQL("INSERT OR IGNORE INTO session_access VALUES(?)", arrayOf(sessionId))
            val evicted = trim(database, device, sessionId)
            if (writeGuard?.invoke() == false) throw SessionGraphStoreException(STALE_SESSION_GRAPH_WRITE)
            database.setTransactionSuccessful()
            if (evicted.isNotEmpty()) evictions.getOrPut(cacheIdentity(device)) { mutableSetOf() }.addAll(evicted)
        } catch (error: IllegalArgumentException) {
            throw SessionGraphStoreException(error.message ?: "invalid_session_entries")
        } finally {
            database.endTransaction()
        }
    }

    /**
     * Reads a root-to-leaf range. If startEntryId is supplied, the range ends at that ancestor;
     * if it is absent, the read stops at maxEntries or the root.
     */
    @Synchronized
    fun readBranch(
        device: DeviceCredential,
        sessionId: String,
        leafId: String?,
        startEntryId: String? = null,
        maxEntries: Int = DEFAULT_MAX_ENTRIES,
        beforeEntryId: String? = null,
    ): SessionGraphRange {
        val range = readBranchEntries(device, sessionId, leafId, startEntryId, maxEntries, beforeEntryId)
        if (range.entries.isEmpty()) return range
        touch(device, sessionId)
        // 本地读取把这段范围的显示结果一并带出来：范围与解释同源，调用方不必再问一次盘。
        val entryIds = range.entries.map(SessionGraphEntry::entryId)
        val display = readCommittedDisplay(device, sessionId, entryIds)
        val folded = readFoldedSpans(device, sessionId, entryIds)
        return range.copy(
            display = display.entries,
            displayWindowStart = display.windowStart,
            displayVersion = display.version,
            foldedSpans = folded,
        )
    }

    private fun readBranchEntries(
        device: DeviceCredential,
        sessionId: String,
        leafId: String?,
        startEntryId: String?,
        maxEntries: Int,
        beforeEntryId: String?,
    ): SessionGraphRange {
        if (leafId == null || maxEntries <= 0) {
            return SessionGraphRange(
                emptyList(),
                hasOlder = false,
                complete = false,
                status = if (leafId == null) {
                    SessionGraphRangeStatus.LEAF_NOT_FOUND
                } else {
                    SessionGraphRangeStatus.LIMIT_REACHED
                },
            )
        }
        val database = database(device).readableDatabase
        if (beforeEntryId != null) {
            return readOlderBranchRange(
                database = database,
                sessionId = sessionId,
                leafId = leafId,
                beforeEntryId = beforeEntryId,
                maxEntries = maxEntries,
            )
        }
        val path = walkSessionGraphPath(
            leafId,
            maxEntries,
            foldedParentOf = { anchorId ->
                storedFoldedParent(database, sessionId, anchorId)
            },
            lookup = { entryId ->
                findStored(database, sessionId, entryId)
                    ?.toEntry(json)
            },
        )
        if (path.status != SessionGraphRangeStatus.COMPLETE &&
            startEntryId != null &&
            path.entries.none { it.entryId == startEntryId }
        ) {
            return SessionGraphRange(
                path.entries,
                hasOlder = path.entries.isNotEmpty(),
                complete = false,
                status = path.status,
            )
        }
        val selected = selectSessionGraphRange(path.entries, startEntryId)
        return selected.copy(
            complete = path.status == SessionGraphRangeStatus.COMPLETE && selected.complete,
            status = if (path.status == SessionGraphRangeStatus.COMPLETE) selected.status else path.status,
        )
    }

    /**
     * Walks toward a stable boundary while retaining only one requested page. Traversal still
     * tracks IDs for cycle detection, but never materializes the complete branch as Entries.
     */
    private fun readOlderBranchRange(
        database: SQLiteDatabase,
        sessionId: String,
        leafId: String,
        beforeEntryId: String,
        maxEntries: Int,
    ): SessionGraphRange {
        val selectedReverse = ArrayDeque<SessionGraphEntry>(maxEntries.coerceAtLeast(1))
        val visited = mutableSetOf<String>()
        var currentId: String? = leafId
        var lastEntryId: String? = null
        var traversed = 0
        var foundBoundary = false
        var hasOlder = false
        while (currentId != null && traversed < MAX_TRAVERSAL_ENTRIES) {
            if (!visited.add(currentId)) {
                return SessionGraphRange(
                    entries = selectedReverse.toList().asReversed(),
                    hasOlder = hasOlder,
                    complete = false,
                    status = SessionGraphRangeStatus.CYCLE_DETECTED,
                )
            }
            var stored = findStored(database, sessionId, currentId)?.toEntry(json)
            if (stored == null && lastEntryId != null) {
                val bridgedId = storedFoldedParent(database, sessionId, lastEntryId)
                if (bridgedId != null && bridgedId != currentId) {
                    if (!visited.add(bridgedId)) {
                        return SessionGraphRange(
                            entries = selectedReverse.toList().asReversed(),
                            hasOlder = hasOlder,
                            complete = false,
                            status = SessionGraphRangeStatus.CYCLE_DETECTED,
                        )
                    }
                    currentId = bridgedId
                    stored = findStored(database, sessionId, bridgedId)?.toEntry(json)
                }
            }
            val entry = stored ?: return SessionGraphRange(
                entries = selectedReverse.toList().asReversed(),
                hasOlder = foundBoundary,
                complete = false,
                status = if (traversed == 0) SessionGraphRangeStatus.LEAF_NOT_FOUND
                else SessionGraphRangeStatus.MISSING_PARENT,
            )
            if (currentId == beforeEntryId) {
                foundBoundary = true
            } else if (foundBoundary) {
                // Traversal is newest-to-oldest. The first max ancestors after the boundary are
                // the last max entries in the root-to-boundary range.
                if (selectedReverse.size < maxEntries) selectedReverse.addLast(entry)
                else hasOlder = true
                if (selectedReverse.size == maxEntries) return SessionGraphRange(
                    selectedReverse.toList().asReversed(), hasOlder = entry.parentId != null,
                    complete = entry.parentId == null,
                    status = if (entry.parentId == null) SessionGraphRangeStatus.COMPLETE
                        else SessionGraphRangeStatus.OLDER_AVAILABLE,
                )
            }
            lastEntryId = entry.entryId
            currentId = entry.parentId
            traversed += 1
        }
        if (!foundBoundary) {
            return SessionGraphRange(
                entries = emptyList(),
                hasOlder = false,
                complete = false,
                status = if (currentId == null) SessionGraphRangeStatus.RANGE_START_NOT_FOUND
                else SessionGraphRangeStatus.LIMIT_REACHED,
            )
        }
        if (currentId != null && traversed >= MAX_TRAVERSAL_ENTRIES) {
            return SessionGraphRange(
                entries = selectedReverse.toList().asReversed(),
                hasOlder = true,
                complete = false,
                status = SessionGraphRangeStatus.LIMIT_REACHED,
            )
        }
        return SessionGraphRange(
            entries = selectedReverse.toList().asReversed(),
            hasOlder = hasOlder,
            complete = !hasOlder,
            status = if (hasOlder) SessionGraphRangeStatus.OLDER_AVAILABLE
            else SessionGraphRangeStatus.COMPLETE,
        )
    }

    /**
     * Reads exactly the entries that were just persisted. This keeps network snapshots on the
     * persistence-before-projection path without forcing a full branch scan for a bounded batch.
     */
    @Synchronized
    fun readEntries(
        device: DeviceCredential,
        sessionId: String,
        entryIds: Collection<String>,
    ): List<SessionGraphEntry> {
        if (entryIds.isEmpty()) return emptyList()
        val database = database(device).readableDatabase
        return entryIds.map { entryId ->
            findStored(database, sessionId, entryId)
                ?.toEntry(json)
                ?: throw SessionGraphStoreException("entry_not_found")
        }
    }

    /** Reads all timing metadata for a Session; this data is never represented as a graph Entry. */
    @Synchronized
    fun readTurnTimings(device: DeviceCredential, sessionId: String): List<TurnTiming> {
        val database = database(device).readableDatabase
        return database.rawQuery(
            """
            SELECT session_id, turn_id, payload
            FROM session_turn_timings
            WHERE session_id = ?
            ORDER BY updated_at, turn_id
            """.trimIndent(),
            arrayOf(sessionId),
        ).use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    add(decodeStoredTiming(cursor))
                }
            }
        }
    }

    private fun deleteSession(database: SQLiteDatabase, sessionId: String) {
        for (table in listOf("session_entries", "session_entry_edges", "session_cursors", "session_turn_timings", "session_sync_progress",
            "session_legacy_entries", "session_display_entries", "session_display_windows", "session_folded_spans", "codex_canonical_rebuilds",
            "session_cache_epochs", "session_access")) {
            database.delete(table, "session_id = ?", arrayOf(sessionId))
        }
    }

    private fun trim(db: SQLiteDatabase, device: DeviceCredential, written: String): List<String> {
        fun pages(pragma: String) = android.database.DatabaseUtils.longForQuery(db, "PRAGMA $pragma", null)
        fun overBudget() = (pages("page_count") - pages("freelist_count")) * db.pageSize > maxBytes
        if (!overBudget()) return emptyList()
        val oldest = db.rawQuery("SELECT session_id FROM session_access ORDER BY rowid", null).use { cursor ->
            buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
        }
        return evictOldestHistory(oldest, opened[cacheIdentity(device)], written) { id ->
            deleteSession(db, id)
            !overBudget()
        }
    }

    /** Explicit local cache removal only; a failed synchronization must never call this. */
    @Synchronized
    fun clearSession(device: DeviceCredential, sessionId: String) {
        if (sessionId.isBlank()) return
        val database = database(device).writableDatabase
        database.beginTransaction()
        try {
            deleteSession(database, sessionId)
            database.setTransactionSuccessful()
        } finally {
            database.endTransaction()
        }
    }

    @Synchronized
    fun latestLeaf(device: DeviceCredential, sessionId: String): String? =
        database(device).readableDatabase.rawQuery(
            """
            SELECT c.leaf_id
            FROM session_cursors c
            JOIN session_entry_edges e
              ON e.session_id = c.session_id AND e.entry_id = c.leaf_id
            WHERE c.session_id = ?
            """.trimIndent(),
            arrayOf(sessionId),
        ).use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }

    /** Returns true when the old graph was archived; callers must discard its memory projection. */
    @Synchronized
    fun prepareSession(device: DeviceCredential, sessionId: String, agentKind: String?): Boolean {
        if (agentKind != "codex") return false
        val db = database(device).writableDatabase
        db.beginTransaction()
        try {
            val rebuilt = rebuildCodexGraph(db, sessionId)
            migrateCodexRows(db, sessionId)
            db.setTransactionSuccessful()
            return rebuilt
        } catch (error: IllegalArgumentException) {
            throw SessionGraphStoreException(error.message ?: "legacy_codex_shape_unknown")
        } finally {
            db.endTransaction()
        }
    }

    /** Only an explicit database upgrade can schedule this, never an ordinary sync conflict. */
    private fun rebuildCodexGraph(db: SQLiteDatabase, sessionId: String): Boolean {
        val pending = db.rawQuery(
            "SELECT canonical_format, prior_database_version FROM codex_canonical_rebuilds WHERE session_id = ? AND completed_at IS NULL",
            arrayOf(sessionId),
        ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0) to cursor.getInt(1)) } }
        if (pending.isEmpty()) return false
        for ((format, priorVersion) in pending) {
            val archive = buildJsonObject {
                put("targetCanonicalFormat", format)
                put("priorDatabaseVersion", priorVersion)
                put("entries", archiveRows(db, "session_entries", sessionId,
                    listOf("entry_id", "parent_id", "type", "timestamp", "payload", "verified_depth", "legacy_format")))
                put("timings", archiveRows(db, "session_turn_timings", sessionId, listOf("turn_id", "payload", "updated_at")))
                put("cursor", archiveRows(db, "session_cursors", sessionId, listOf("leaf_id", "updated_at")))
                put("coverage", archiveRows(db, "session_sync_progress", sessionId, listOf("leaf_id")))
                put("legacyEntries", archiveRows(db, "session_legacy_entries", sessionId,
                    listOf("entry_id", "parent_id", "type", "timestamp", "payload")))
            }
            // Keep the exact old representation for diagnosis. Native facts, rather than these
            // parent edges, will seed the new canonical cache on the next bounded sync.
            db.execSQL(
                "UPDATE codex_canonical_rebuilds SET archive = ?, completed_at = ? WHERE session_id = ? AND canonical_format = ?",
                arrayOf<Any>(archive.toString(), System.currentTimeMillis(), sessionId, format),
            )
        }
        for (table in listOf("session_entries", "session_entry_edges", "session_turn_timings", "session_cursors", "session_sync_progress", "session_folded_spans")) {
            db.delete(table, "session_id = ?", arrayOf(sessionId))
        }
        return true
    }

    private fun archiveRows(db: SQLiteDatabase, table: String, sessionId: String, columns: List<String>) =
        db.query(table, columns.toTypedArray(), "session_id = ?", arrayOf(sessionId), null, null, null).use { cursor ->
            buildJsonArray {
                while (cursor.moveToNext()) add(buildJsonObject {
                    columns.forEachIndexed { index, name ->
                        put(name, when (cursor.getType(index)) {
                            android.database.Cursor.FIELD_TYPE_NULL -> JsonNull
                            android.database.Cursor.FIELD_TYPE_INTEGER -> JsonPrimitive(cursor.getLong(index))
                            android.database.Cursor.FIELD_TYPE_FLOAT -> JsonPrimitive(cursor.getDouble(index))
                            else -> JsonPrimitive(cursor.getString(index))
                        })
                    }
                })
            }
        }

    @Synchronized
    fun continuousLeaf(device: DeviceCredential, sessionId: String): String? =
        continuousLeaf(database(device).readableDatabase, sessionId)

    @Synchronized
    fun cacheEpoch(device: DeviceCredential, sessionId: String): String? = cacheEpoch(database(device).readableDatabase, sessionId)

    /** Attach persisted ownership when loading a bounded window for offline/reconnected use. */
    @Synchronized
    fun withCacheVersions(device: DeviceCredential, graph: SessionGraph): SessionGraph {
        val db = database(device).readableDatabase
        // 显示结果也是持久事实的一部分：内存图里没有显示行时（离线冷启动、本地回填）就用落盘的那份。
        val stored = readDisplay(device, graph.sessionId)
        val storedFolded = readFoldedSpans(device, graph.sessionId)
        return graph.copy(cacheEpoch = cacheEpoch(db, graph.sessionId),
            entryVersions = graph.entries.keys.associateWith { storedSourceSeq(db, graph.sessionId, it) },
            timingVersions = graph.turnTimings.keys.associateWith { storedTimingSourceSeq(db, graph.sessionId, it) },
            display = stored.entries + graph.display,
            displayWindowStart = if (graph.displayVersion == null) stored.windowStart ?: graph.displayWindowStart
                else graph.displayWindowStart,
            displayVersion = graph.displayVersion ?: stored.version,
            foldedSpans = (storedFolded + graph.foldedSpans).filterValues { span ->
                val anchor = graph.entries[span.anchorEntryId]
                anchor == null || anchor.parentId == null || !graph.entries.containsKey(anchor.parentId)
            })
    }

    private fun cacheEpoch(db: SQLiteDatabase, sessionId: String): String? = db.rawQuery(
        "SELECT epoch FROM session_cache_epochs WHERE session_id = ?", arrayOf(sessionId),
    ).use { if (it.moveToFirst()) it.getString(0) else null }

    private fun storedSourceSeq(db: SQLiteDatabase, sessionId: String, id: String): Long = db.rawQuery(
        "SELECT source_seq FROM session_entry_edges WHERE session_id = ? AND entry_id = ?", arrayOf(sessionId, id),
    ).use { if (it.moveToFirst()) it.getLong(0) else -1L }

    private fun storedTimingSourceSeq(db: SQLiteDatabase, sessionId: String, id: String): Long = db.rawQuery(
        "SELECT source_seq FROM session_turn_timings WHERE session_id = ? AND turn_id = ?", arrayOf(sessionId, id),
    ).use { if (it.moveToFirst()) it.getLong(0) else -1L }

    @Synchronized
    fun hasContinuousCoverage(device: DeviceCredential, sessionId: String, leafId: String?): Boolean =
        leafId != null && storedDepth(database(device).readableDatabase, sessionId, leafId) != null

    /** Strip the already cached suffix. The server resolves a common ancestor if the verified
     * frontier belongs to a sibling branch. Existence of the target alone proves nothing. */
    @Synchronized
    fun planCatchUp(device: DeviceCredential, sessionId: String, targetLeafId: String): SessionSyncGap? {
        val db = database(device).readableDatabase
        if (storedDepth(db, sessionId, targetLeafId) != null) return null
        var current = targetLeafId
        val visited = mutableSetOf<String>()
        while (true) {
            if (!visited.add(current)) throw SessionGraphStoreException("cycle_detected")
            val row = db.rawQuery(
                "SELECT parent_id FROM session_entry_edges WHERE session_id = ? AND entry_id = ?",
                arrayOf(sessionId, current),
            ).use { if (it.moveToFirst()) Pair(true, it.getStringOrNull(0)) else Pair(false, null) }
            if (!row.first) return SessionSyncGap(continuousLeaf(db, sessionId), current)
            val rawParent = row.second ?: throw SessionGraphStoreException("coverage_inconsistent")
            val hasDirect = db.rawQuery(
                "SELECT 1 FROM session_entry_edges WHERE session_id = ? AND entry_id = ? LIMIT 1",
                arrayOf(sessionId, rawParent),
            ).use { it.moveToFirst() }
            current = if (hasDirect) rawParent else storedFoldedParent(db, sessionId, current) ?: rawParent
        }
    }

    private fun continuousLeaf(db: SQLiteDatabase, sessionId: String): String? = db.rawQuery(
        "SELECT leaf_id FROM session_sync_progress WHERE session_id = ?",
        arrayOf(sessionId),
    ).use { if (it.moveToFirst()) it.getString(0) else null }

    private fun storedParent(db: SQLiteDatabase, sessionId: String, id: String): String? = db.rawQuery(
        "SELECT parent_id FROM session_entry_edges WHERE session_id = ? AND entry_id = ?",
        arrayOf(sessionId, id),
    ).use { if (it.moveToFirst()) it.getStringOrNull(0) else null }

    private fun storedFoldedParent(db: SQLiteDatabase, sessionId: String, anchorId: String): String? = db.rawQuery(
        "SELECT parent_entry_id FROM session_folded_spans WHERE session_id = ? AND anchor_entry_id = ?",
        arrayOf(sessionId, anchorId),
    ).use { if (it.moveToFirst()) it.getStringOrNull(0) else null }

    private fun storedFoldedSpanSourceSeq(db: SQLiteDatabase, sessionId: String, anchorId: String): Long = db.rawQuery(
        "SELECT source_seq FROM session_folded_spans WHERE session_id = ? AND anchor_entry_id = ?",
        arrayOf(sessionId, anchorId),
    ).use { if (it.moveToFirst()) it.getLong(0) else -1L }

    private fun effectiveStoredParent(db: SQLiteDatabase, sessionId: String, id: String): String? {
        val raw = storedParent(db, sessionId, id) ?: return null
        val exists = db.rawQuery(
            "SELECT 1 FROM session_entry_edges WHERE session_id = ? AND entry_id = ? LIMIT 1",
            arrayOf(sessionId, raw),
        ).use { it.moveToFirst() }
        return if (exists) raw else storedFoldedParent(db, sessionId, id) ?: raw
    }

    private fun storedDepth(db: SQLiteDatabase, sessionId: String, id: String): Int? = db.rawQuery(
        "SELECT verified_depth FROM session_entry_edges WHERE session_id = ? AND entry_id = ?",
        arrayOf(sessionId, id),
    ).use { if (it.moveToFirst() && !it.isNull(0)) it.getInt(0) else null }

    private fun isAncestor(db: SQLiteDatabase, sessionId: String, ancestor: String, leaf: String): Boolean {
        var current: String? = leaf
        val visited = mutableSetOf<String>()
        while (current != null && visited.add(current)) {
            if (current == ancestor) return true
            current = effectiveStoredParent(db, sessionId, current)
        }
        return false
    }

    /** Called in the writer transaction. Filling a hole also verifies the previously stored
     * suffix, without decoding its payloads or trusting the response's complete/cursor fields. */
    private fun promoteCoverage(db: SQLiteDatabase, sessionId: String, ids: Collection<String>, leafId: String?) {
        val queue = ArrayDeque(ids)
        var candidate: String? = null
        var candidateDepth = -1
        while (queue.isNotEmpty()) {
            val id = queue.removeFirst()
            if (storedDepth(db, sessionId, id) != null) continue
            val parent = effectiveStoredParent(db, sessionId, id)
            val depth = if (parent == null) 0 else (storedDepth(db, sessionId, parent) ?: continue) + 1
            db.execSQL(
                "UPDATE session_entry_edges SET verified_depth = ? WHERE session_id = ? AND entry_id = ?",
                arrayOf<Any>(depth, sessionId, id),
            )
            db.execSQL(
                "UPDATE session_entries SET verified_depth = ? WHERE session_id = ? AND entry_id = ?",
                arrayOf<Any>(depth, sessionId, id),
            )
            if (depth > candidateDepth) { candidate = id; candidateDepth = depth }
            db.rawQuery(
                "SELECT entry_id FROM session_entry_edges WHERE session_id = ? AND parent_id = ? AND verified_depth IS NULL",
                arrayOf(sessionId, id),
            ).use { while (it.moveToNext()) queue.addLast(it.getString(0)) }
            db.rawQuery(
                """
                SELECT s.anchor_entry_id
                FROM session_folded_spans s
                JOIN session_entry_edges e
                  ON e.session_id = s.session_id AND e.entry_id = s.anchor_entry_id
                WHERE s.session_id = ? AND s.parent_entry_id = ? AND e.verified_depth IS NULL
                """.trimIndent(),
                arrayOf(sessionId, id),
            ).use { while (it.moveToNext()) queue.addLast(it.getString(0)) }
        }
        if (leafId != null && storedDepth(db, sessionId, leafId) != null &&
            (candidate == null || isAncestor(db, sessionId, candidate, leafId))) candidate = leafId
        val next = candidate ?: return
        val previous = continuousLeaf(db, sessionId)
        // Old history and overlap cannot move a frontier back along its own parent chain.
        if (previous != null && isAncestor(db, sessionId, next, previous)) return
        db.execSQL(
            "INSERT OR REPLACE INTO session_sync_progress(session_id, leaf_id) VALUES (?, ?)",
            arrayOf(sessionId, next),
        )
    }

    private fun migrateCodexRows(db: SQLiteDatabase, sessionId: String) {
        val ids = db.rawQuery(
            "SELECT entry_id FROM session_entries WHERE session_id = ? AND legacy_format = 1",
            arrayOf(sessionId),
        ).use { buildList { while (it.moveToNext()) add(it.getString(0)) } }
        for (id in ids) {
            val old = find(db, sessionId, id) ?: throw SessionGraphStoreException("legacy_codex_shape_unknown")
            val converted = migrateLegacyCodexEntry(old)
            db.execSQL(
                """INSERT INTO session_legacy_entries(session_id, entry_id, parent_id, type, timestamp, payload)
                   SELECT session_id, entry_id, parent_id, type, timestamp, payload FROM session_entries
                   WHERE session_id = ? AND entry_id = ?""",
                arrayOf(sessionId, id),
            )
            db.execSQL(
                "UPDATE session_entries SET timestamp = ?, payload = ?, legacy_format = 0 WHERE session_id = ? AND entry_id = ?",
                arrayOf(converted.timestamp, json.encodeToString(converted.data), sessionId, id),
            )
        }
    }

    /**
     * First user message text from the persisted Session graph, or null if the Session has no
     * local cache or no user message yet. The read is bounded by [MAX_TITLE_SCAN_ENTRIES] so a
     * very long branch does not stall the sidebar; the prefix is enough to surface the user's
     * opening sentence even when the leaf has moved far past it.
     */
    @Synchronized
    fun firstUserMessageTitle(
        device: DeviceCredential,
        sessionId: String,
    ): String? {
        if (sessionId.isBlank()) return null
        val leaf = latestLeaf(device, sessionId) ?: return null
        val range = readBranch(
            device = device,
            sessionId = sessionId,
            leafId = leaf,
            maxEntries = MAX_TITLE_SCAN_ENTRIES,
        )
        if (range.entries.isEmpty()) return null
        // 标题也走显示投影：没有可渲染的显示结果就没有标题，而不是退回解释原生形状。
        val display = readDisplay(device, sessionId)
        return firstUserMessageTitle(projectSessionEntries(range.entries, display.entries, display.windowStart))
    }

    /**
     * 读一个会话的显示缓存。版本、窗口与显示结果必须同一份来源：只要不是本机的投影版本，
     * 就整份作废（返回空），宁可重新同步也不按已经变了的语义渲染。
     */
    @Synchronized
    internal fun readDisplay(device: DeviceCredential, sessionId: String): SessionDisplayCache {
        val database = database(device).readableDatabase
        val window = storedDisplayWindow(database, sessionId) ?: return SessionDisplayCache()
        return SessionDisplayCache(
            window.first, window.second,
            decodeDisplayRows(database, "session_id = ?", arrayOf(sessionId)).toMap(),
        )
    }

    /**
     * 只读这一批条目的显示结果（外加会话窗口）。摄取路径每批都要读回来，不能按会话全量扫。
     *
     * 读回来是必要的：条目在提交时可能被来源修正（盘上那份才是权威），显示结果必须与它们同源，
     * 否则渲染出来的正文会与已提交的历史对不上。
     */
    @Synchronized
    internal fun readCommittedDisplay(
        device: DeviceCredential,
        sessionId: String,
        entryIds: Collection<String>,
    ): SessionDisplayCache {
        val ids = entryIds.filter { it.isNotBlank() }.distinct()
        if (ids.isEmpty()) return SessionDisplayCache()
        val database = database(device).readableDatabase
        val window = storedDisplayWindow(database, sessionId) ?: return SessionDisplayCache()
        val placeholders = ids.joinToString(",") { "?" }
        return SessionDisplayCache(
            window.first, window.second,
            decodeDisplayRows(
                database, "session_id = ? AND entry_id IN ($placeholders)", arrayOf(sessionId, *ids.toTypedArray()),
            ).toMap(),
        )
    }

    /** 盘上的显示窗口；没有这一行、或版本与本机不同都返回 null（那份显示结果不能用）。 */
    private fun storedDisplayWindow(database: SQLiteDatabase, sessionId: String): Pair<Int, String?>? {
        val window = database.rawQuery(
            "SELECT projection_version, window_start FROM session_display_windows WHERE session_id = ?",
            arrayOf(sessionId),
        ).use { cursor -> if (cursor.moveToFirst()) cursor.getInt(0) to cursor.getStringOrNull(1) else null }
            ?: return null
        return window.takeIf { supportsDisplayProjection(it.first) }
    }

    private fun decodeDisplayRows(
        database: SQLiteDatabase,
        selection: String,
        args: Array<String>,
    ): List<Pair<String, DisplayEntry>> = database.rawQuery(
        "SELECT payload FROM session_display_entries WHERE $selection", args,
    ).use { cursor ->
        buildList {
            while (cursor.moveToNext()) {
                val row = runCatching { json.decodeFromString<DisplayEntry>(cursor.getString(0)) }.getOrNull() ?: continue
                val entryId = row.entryId ?: continue
                add(entryId to row)
            }
        }
    }

    /**
     * 显示投影版本换代时必须重建显示缓存：旧显示结果无法渲染，而条目单独留着也没有意义
     * （渲染、会话标题、树标签都要靠显示结果）。返回 true 表示这个会话的本地缓存已被清掉。
     */
    @Synchronized
    internal fun prepareDisplayCache(device: DeviceCredential, sessionId: String, expectedVersion: Int? = null): Boolean {
        if (sessionId.isBlank()) return false
        val database = database(device).readableDatabase
        val stored = database.rawQuery(
            "SELECT projection_version FROM session_display_windows WHERE session_id = ?", arrayOf(sessionId),
        ).use { if (it.moveToFirst()) it.getInt(0) else null }
        if (supportsDisplayProjection(stored) && (expectedVersion == null || stored == expectedVersion)) return false
        if (stored == null) {
            // 没有显示窗口行：这个会话要么从没缓存过，要么缓存来自「条目还没有解释」的上一版 App。
            // 后者留着只会渲染出一片空白——已知来源状态还会让后端回 unchanged，永远补不上显示结果，
            // 所以整段作废，让下一次同步重新拿。
            val cached = database.rawQuery(
                "SELECT 1 FROM session_entry_edges WHERE session_id = ? LIMIT 1", arrayOf(sessionId),
            ).use { it.moveToFirst() }
            if (!cached) return false
        }
        clearSession(device, sessionId)
        return true
    }

    /**
     * 一批显示结果与它的窗口、版本一起落盘；版本不是本机投影版本的批次整批丢弃。
     *
     * [superseded] 是被盘上更新版本顶掉的条目：它们保留盘上原有的显示行，线上那行不能覆盖，
     * 否则渲染出来的正文会与已提交的历史对不上。
     */
    private fun writeDisplay(
        graphDb: GraphDatabase,
        database: SQLiteDatabase,
        sessionId: String,
        display: DisplayBatch?,
        superseded: Set<String> = emptySet(),
    ) {
        if (display == null || !supportsDisplayProjection(display.projectionVersion)) return
        val stmt = graphDb.upsertDisplayStatement(database)
        for (row in display.entries) {
            if (row.displayId.isBlank()) continue
            if (row.entryId != null && row.entryId in superseded) continue
            stmt.clearBindings()
            stmt.bindString(1, sessionId)
            stmt.bindString(2, row.displayId)
            if (row.entryId == null) stmt.bindNull(3) else stmt.bindString(3, row.entryId)
            stmt.bindString(4, json.encodeToString(row))
            stmt.executeInsert()
        }
        database.execSQL(
            """
            INSERT OR REPLACE INTO session_display_windows(session_id, projection_version, window_start)
            VALUES (?, ?, ?)
            """.trimIndent(),
            arrayOf<Any?>(sessionId, display.projectionVersion, display.windowStart),
        )
    }

    @Synchronized
    internal fun readFoldedSpans(
        device: DeviceCredential,
        sessionId: String,
        anchorEntryIds: Collection<String>? = null,
    ): Map<String, SessionFoldedProcessSpan> {
        if (sessionId.isBlank()) return emptyMap()
        val ids = anchorEntryIds?.filter { it.isNotBlank() }?.distinct()
        if (ids != null && ids.isEmpty()) return emptyMap()
        val database = database(device).readableDatabase
        val (selection, args) = if (ids == null) {
            "session_id = ?" to arrayOf(sessionId)
        } else {
            val placeholders = ids.joinToString(",") { "?" }
            "session_id = ? AND anchor_entry_id IN ($placeholders)" to arrayOf(sessionId, *ids.toTypedArray())
        }
        return database.rawQuery(
            "SELECT payload FROM session_folded_spans WHERE $selection",
            args,
        ).use { cursor ->
            buildMap {
                while (cursor.moveToNext()) {
                    val span = runCatching { json.decodeFromString<SessionFoldedProcessSpan>(cursor.getString(0)) }.getOrNull() ?: continue
                    put(span.anchorEntryId, span)
                }
            }
        }
    }

    /**
     * ADR-0137：本地优先检查被折叠区间 `[firstEntryId .. anchor.parentId]` 是否已在 SQLite 完整落盘。
     * 若全部存在且带完整显示行，直接从盘上返回而无需网络请求（离线亦可展开）。
     */
    @Synchronized
    internal fun readCachedFoldedRange(
        device: DeviceCredential,
        sessionId: String,
        anchorEntryId: String,
        firstEntryId: String,
        maxEntries: Int = 500,
    ): Pair<List<SessionGraphEntry>, SessionDisplayCache>? {
        if (sessionId.isBlank() || anchorEntryId.isBlank() || firstEntryId.isBlank() || maxEntries <= 0) return null
        val database = database(device).readableDatabase
        val anchor = findStored(database, sessionId, anchorEntryId)?.toEntry(json) ?: return null
        var currentId = anchor.parentId ?: return null
        val reverse = mutableListOf<SessionGraphEntry>()
        val visited = mutableSetOf<String>()
        var reachedFirst = false
        while (reverse.size < maxEntries) {
            if (!visited.add(currentId)) return null
            val entry = findStored(database, sessionId, currentId)?.toEntry(json) ?: return null
            reverse += entry
            if (entry.entryId == firstEntryId) {
                reachedFirst = true
                break
            }
            currentId = entry.parentId ?: return null
        }
        if (!reachedFirst) return null
        val entries = reverse.asReversed()
        val display = readCommittedDisplay(device, sessionId, entries.map(SessionGraphEntry::entryId))
        if (display.version == null || entries.any { it.entryId !in display.entries }) return null
        return entries to display
    }

    @Synchronized
    fun contains(device: DeviceCredential, sessionId: String, entryId: String): Boolean =
        database(device).readableDatabase.rawQuery(
            "SELECT 1 FROM session_entry_edges WHERE session_id = ? AND entry_id = ? LIMIT 1",
            arrayOf(sessionId, entryId),
        ).use { it.moveToFirst() }

    @Synchronized
    fun close() {
        databases.values.forEach(GraphDatabase::close)
        databases.clear()
    }

    @Synchronized
    fun clear() {
        opened.clear()
        evictions.clear()
        close()
        directory.listFiles()?.forEach(File::delete)
    }

    /** Removes exactly one pairing's cache; unpairing one Host must not touch the others. */
    @Synchronized
    fun clearDevice(device: DeviceCredential) {
        val identity = cacheIdentity(device)
        opened.remove(identity)
        evictions.remove(identity)
        databases.remove(identity)?.close()
        File(directory, "$identity.db").delete()
        File(directory, "$identity.db-wal").delete()
        File(directory, "$identity.db-shm").delete()
    }

    private fun database(device: DeviceCredential): GraphDatabase {
        directory.mkdirs()
        val identity = cacheIdentity(device)
        return databases.getOrPut(identity) {
            GraphDatabase(appContext, File(directory, "$identity.db").path)
        }
    }

    private fun find(
        database: SQLiteDatabase,
        sessionId: String,
        entryId: String,
    ): SessionGraphEntry? = findStored(database, sessionId, entryId)
        ?.toEntry(json)

    private fun findStored(database: SQLiteDatabase, sessionId: String, entryId: String): StoredEntry? =
        database.rawQuery(
            """
            SELECT session_id, entry_id, parent_id, type, timestamp, payload
            FROM session_entries
            WHERE session_id = ? AND entry_id = ?
            """.trimIndent(),
            arrayOf(sessionId, entryId),
        ).use { cursor ->
            if (!cursor.moveToFirst()) return@use null
            StoredEntry(
                sessionId = cursor.getString(0),
                entryId = cursor.getString(1),
                parentId = cursor.getStringOrNull(2),
                type = cursor.getString(3),
                timestamp = cursor.getString(4),
                payload = cursor.getString(5),
            )
        }

    private fun validateTurnTiming(timing: TurnTiming) {
        require(timing.turnId.isNotBlank()) { "turn_id_required" }
        require(timing.startedAt >= 0L) { "turn_started_at_invalid" }
        require(timing.durationMs == null || timing.durationMs >= 0L) { "turn_duration_invalid" }
    }

    private fun decodeStoredTiming(cursor: android.database.Cursor): TurnTiming =
        json.decodeFromString(cursor.getString(2))

    private fun findStoredTiming(
        database: SQLiteDatabase,
        sessionId: String,
        turnId: String,
    ): TurnTiming? = database.rawQuery(
        "SELECT session_id, turn_id, payload FROM session_turn_timings WHERE session_id = ? AND turn_id = ?",
        arrayOf(sessionId, turnId),
    ).use { cursor ->
        if (!cursor.moveToFirst()) null else json.decodeFromString(cursor.getString(2))
    }

    private fun cacheIdentity(device: DeviceCredential): String = sha256(
        listOf(device.relayUrl, device.deviceId).joinToString("\u0000"),
    )

    private fun sha256(value: String): String = MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8))
        .joinToString("") { byte -> "%02x".format(byte) }

    private class OptionalEntry(val entry: SessionGraphEntry?)

    private data class StoredEntry(
        val sessionId: String,
        val entryId: String,
        val parentId: String?,
        val type: String,
        val timestamp: String,
        val payload: String,
    ) {
        fun toEntry(json: Json): SessionGraphEntry? = runCatching {
            SessionGraphEntry(
                entryId = entryId,
                parentId = parentId,
                type = type,
                timestamp = timestamp,
                data = json.decodeFromString<JsonObject>(payload),
            )
        }.getOrNull()
    }

    private inner class GraphDatabase(
        context: Context,
        name: String,
    ) : SQLiteOpenHelper(context, name, null, DATABASE_VERSION) {
        private var cachedDb: SQLiteDatabase? = null
        private var cachedUpsertEntryStmt: SQLiteStatement? = null
        private var cachedUpsertEdgeStmt: SQLiteStatement? = null
        private var cachedUpsertTimingStmt: SQLiteStatement? = null
        private var cachedUpsertDisplayStmt: SQLiteStatement? = null
        private var cachedUpsertFoldedSpanStmt: SQLiteStatement? = null

        init {
            setWriteAheadLoggingEnabled(true)
        }

        override fun onConfigure(database: SQLiteDatabase) {
            super.onConfigure(database)
            if (!database.isReadOnly) {
                database.enableWriteAheadLogging()
                database.rawQuery("PRAGMA synchronous = NORMAL", null).close()
                database.rawQuery("PRAGMA temp_store = MEMORY", null).close()
            }
        }

        private fun ensureStatementsFor(database: SQLiteDatabase) {
            if (cachedDb !== database) {
                closeStatements()
                cachedDb = database
            }
        }

        fun upsertEntryStatement(database: SQLiteDatabase): SQLiteStatement {
            ensureStatementsFor(database)
            return cachedUpsertEntryStmt ?: database.compileStatement(
                SESSION_GRAPH_UPSERT_ENTRY_SQL,
            ).also { cachedUpsertEntryStmt = it }
        }

        fun upsertEdgeStatement(database: SQLiteDatabase): SQLiteStatement {
            ensureStatementsFor(database)
            return cachedUpsertEdgeStmt ?: database.compileStatement(
                SESSION_GRAPH_UPSERT_EDGE_SQL,
            ).also { cachedUpsertEdgeStmt = it }
        }

        fun upsertTimingStatement(database: SQLiteDatabase): SQLiteStatement {
            ensureStatementsFor(database)
            return cachedUpsertTimingStmt ?: database.compileStatement(
                SESSION_GRAPH_UPSERT_TIMING_SQL,
            ).also { cachedUpsertTimingStmt = it }
        }

        fun upsertDisplayStatement(database: SQLiteDatabase): SQLiteStatement {
            ensureStatementsFor(database)
            return cachedUpsertDisplayStmt ?: database.compileStatement(
                SESSION_GRAPH_UPSERT_DISPLAY_SQL,
            ).also { cachedUpsertDisplayStmt = it }
        }

        fun upsertFoldedSpanStatement(database: SQLiteDatabase): SQLiteStatement {
            ensureStatementsFor(database)
            return cachedUpsertFoldedSpanStmt ?: database.compileStatement(
                SESSION_GRAPH_UPSERT_FOLDED_SPAN_SQL,
            ).also { cachedUpsertFoldedSpanStmt = it }
        }

        private fun closeStatements() {
            runCatching { cachedUpsertEntryStmt?.close() }
            runCatching { cachedUpsertEdgeStmt?.close() }
            runCatching { cachedUpsertTimingStmt?.close() }
            runCatching { cachedUpsertDisplayStmt?.close() }
            runCatching { cachedUpsertFoldedSpanStmt?.close() }
            cachedUpsertEntryStmt = null
            cachedUpsertEdgeStmt = null
            cachedUpsertTimingStmt = null
            cachedUpsertDisplayStmt = null
            cachedUpsertFoldedSpanStmt = null
            cachedDb = null
        }

        override fun close() {
            closeStatements()
            super.close()
        }
        override fun onCreate(database: SQLiteDatabase) {
            database.execSQL("CREATE TABLE session_access(session_id TEXT PRIMARY KEY)")
            database.execSQL(
                """
                CREATE TABLE session_entries(
                    session_id TEXT NOT NULL,
                    entry_id TEXT NOT NULL,
                    parent_id TEXT,
                    type TEXT NOT NULL,
                    timestamp TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    verified_depth INTEGER,
                    legacy_format INTEGER NOT NULL DEFAULT 0,
                    source_seq INTEGER NOT NULL DEFAULT -1,
                    PRIMARY KEY(session_id, entry_id)
                )
                """.trimIndent(),
            )
            database.execSQL(
                """
                CREATE TABLE session_cursors(
                    session_id TEXT PRIMARY KEY,
                    leaf_id TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """.trimIndent(),
            )
            database.execSQL(
                """
                CREATE TABLE session_turn_timings(
                    session_id TEXT NOT NULL,
                    turn_id TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    source_seq INTEGER NOT NULL DEFAULT -1,
                    PRIMARY KEY(session_id, turn_id)
                )
                """.trimIndent(),
            )
            createCoverageTables(database)
            createCodexRebuildTable(database)
            upgradeCodexRebuildTable(database)
            createCacheEpochTable(database)
            createDisplayTables(database)
            createEntryEdgesTable(database)
            createFoldedSpansTable(database)
        }

        override fun onUpgrade(database: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            if (oldVersion < 2) {
                database.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS session_cursors(
                        session_id TEXT PRIMARY KEY,
                        leaf_id TEXT NOT NULL,
                        updated_at INTEGER NOT NULL
                    )
                    """.trimIndent(),
                )
            }
            if (oldVersion < 3) {
                database.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS session_turn_timings(
                        session_id TEXT NOT NULL,
                        turn_id TEXT NOT NULL,
                        payload TEXT NOT NULL,
                        updated_at INTEGER NOT NULL,
                        PRIMARY KEY(session_id, turn_id)
                    )
                    """.trimIndent(),
                )
            }
            if (oldVersion < 4) {
                database.execSQL("ALTER TABLE session_entries ADD COLUMN verified_depth INTEGER")
                database.execSQL("ALTER TABLE session_entries ADD COLUMN legacy_format INTEGER NOT NULL DEFAULT 1")
                createCoverageTables(database)
                val roots = database.rawQuery(
                    "SELECT session_id, entry_id FROM session_entries WHERE parent_id IS NULL", null,
                ).use { buildList { while (it.moveToNext()) add(it.getString(0) to it.getString(1)) } }
                roots.groupBy({ it.first }, { it.second }).forEach { (session, ids) ->
                    promoteCoverage(database, session, ids, null)
                }
            }
            if (oldVersion < 5) {
                createCodexRebuildTable(database)
                // The database did not persist agent kind. Register existing Sessions as
                // candidates, then rebuild only those classified as Codex by prepareSession.
                database.execSQL("""INSERT INTO codex_canonical_rebuilds(session_id, prior_database_version)
                    SELECT session_id, ? FROM session_entries
                    UNION SELECT session_id, ? FROM session_turn_timings
                    UNION SELECT session_id, ? FROM session_cursors
                    UNION SELECT session_id, ? FROM session_sync_progress
                    UNION SELECT session_id, ? FROM session_legacy_entries""",
                    arrayOf(oldVersion, oldVersion, oldVersion, oldVersion, oldVersion))
            }
            if (oldVersion < 6) {
                upgradeCodexRebuildTable(database)
                // Resume used synthesized item IDs even after the v5 order migration.
                // Keep every earlier archive and schedule a separate, explicit format rebuild.
                database.execSQL("""INSERT INTO codex_canonical_rebuilds(session_id, canonical_format, prior_database_version)
                    SELECT session_id, 'codex-native-item-ids-v2', ? FROM session_entries
                    UNION SELECT session_id, 'codex-native-item-ids-v2', ? FROM session_turn_timings
                    UNION SELECT session_id, 'codex-native-item-ids-v2', ? FROM session_cursors
                    UNION SELECT session_id, 'codex-native-item-ids-v2', ? FROM session_sync_progress
                    UNION SELECT session_id, 'codex-native-item-ids-v2', ? FROM session_legacy_entries
                    UNION SELECT session_id, 'codex-native-item-ids-v2', ? FROM codex_canonical_rebuilds WHERE completed_at IS NULL""",
                    arrayOf(oldVersion, oldVersion, oldVersion, oldVersion, oldVersion, oldVersion))
            }
            if (oldVersion < 7) {
                database.execSQL("ALTER TABLE session_entries ADD COLUMN source_seq INTEGER NOT NULL DEFAULT -1")
                database.execSQL("ALTER TABLE session_turn_timings ADD COLUMN source_seq INTEGER NOT NULL DEFAULT -1")
                createCacheEpochTable(database)
            }
            if (oldVersion < 8) {
                // v8 之前没有显示投影：旧库直接留空，下一次同步会带上显示结果。
                createDisplayTables(database)
            }
            if (oldVersion < 9) {
                database.execSQL("CREATE TABLE session_access(session_id TEXT PRIMARY KEY)")
                // Seed the old database once, oldest known cursor first. No payload scan on live patches.
                database.execSQL("""INSERT INTO session_access
                    SELECT s.session_id FROM (SELECT session_id FROM session_entries UNION SELECT session_id FROM session_cursors
                    UNION SELECT session_id FROM session_cache_epochs UNION SELECT session_id FROM session_display_windows
                    UNION SELECT session_id FROM session_turn_timings UNION SELECT session_id FROM codex_canonical_rebuilds
                    UNION SELECT session_id FROM session_legacy_entries) s
                    LEFT JOIN session_cursors c USING(session_id) ORDER BY c.updated_at""")
            }
            if (oldVersion < 10) {
                createEntryEdgesTable(database)
                database.execSQL("""INSERT OR REPLACE INTO session_entry_edges(
                    session_id, entry_id, parent_id, verified_depth, source_seq
                ) SELECT session_id, entry_id, parent_id, verified_depth, source_seq FROM session_entries""")
            }
            if (oldVersion < 11) {
                createFoldedSpansTable(database)
            }
        }

        private fun createFoldedSpansTable(database: SQLiteDatabase) {
            database.execSQL("""CREATE TABLE IF NOT EXISTS session_folded_spans(
                session_id TEXT NOT NULL,
                anchor_entry_id TEXT NOT NULL,
                parent_entry_id TEXT NOT NULL,
                first_entry_id TEXT NOT NULL,
                payload TEXT NOT NULL,
                source_seq INTEGER NOT NULL DEFAULT -1,
                PRIMARY KEY(session_id, anchor_entry_id)
            )""")
            database.execSQL(
                "CREATE INDEX IF NOT EXISTS idx_session_folded_spans_parent ON session_folded_spans(session_id, parent_entry_id)",
            )
        }

        private fun createEntryEdgesTable(database: SQLiteDatabase) {
            database.execSQL("""CREATE TABLE IF NOT EXISTS session_entry_edges(
                session_id TEXT NOT NULL,
                entry_id TEXT NOT NULL,
                parent_id TEXT,
                verified_depth INTEGER,
                source_seq INTEGER NOT NULL DEFAULT -1,
                PRIMARY KEY(session_id, entry_id)
            ) WITHOUT ROWID""")
            database.execSQL(
                "CREATE INDEX IF NOT EXISTS idx_session_entry_edges_parent ON session_entry_edges(session_id, parent_id)",
            )
            database.execSQL("DROP INDEX IF EXISTS idx_session_entries_parent")
        }

        private fun createCacheEpochTable(database: SQLiteDatabase) {
            database.execSQL("CREATE TABLE session_cache_epochs(session_id TEXT PRIMARY KEY, epoch TEXT NOT NULL)")
        }

        private fun createDisplayTables(database: SQLiteDatabase) {
            database.execSQL("""CREATE TABLE IF NOT EXISTS session_display_entries(
                session_id TEXT NOT NULL, display_id TEXT NOT NULL, entry_id TEXT, payload TEXT NOT NULL,
                PRIMARY KEY(session_id, display_id))""")
            database.execSQL("""CREATE TABLE IF NOT EXISTS session_display_windows(
                session_id TEXT PRIMARY KEY, projection_version INTEGER NOT NULL, window_start TEXT)""")
        }

        private fun upgradeCodexRebuildTable(database: SQLiteDatabase) {
            database.execSQL("ALTER TABLE codex_canonical_rebuilds RENAME TO codex_canonical_rebuilds_v5")
            database.execSQL("""CREATE TABLE codex_canonical_rebuilds(
                session_id TEXT NOT NULL, canonical_format TEXT NOT NULL,
                prior_database_version INTEGER NOT NULL, archive TEXT, completed_at INTEGER,
                PRIMARY KEY(session_id, canonical_format))""")
            database.execSQL("""INSERT INTO codex_canonical_rebuilds
                SELECT session_id, 'codex-native-item-order-v1', prior_database_version, archive, completed_at
                FROM codex_canonical_rebuilds_v5""")
            database.execSQL("DROP TABLE codex_canonical_rebuilds_v5")
        }

        private fun createCodexRebuildTable(database: SQLiteDatabase) {
            database.execSQL("""CREATE TABLE codex_canonical_rebuilds(
                session_id TEXT PRIMARY KEY, prior_database_version INTEGER NOT NULL,
                archive TEXT, completed_at INTEGER)""")
        }

        private fun createCoverageTables(database: SQLiteDatabase) {
            database.execSQL("CREATE TABLE session_sync_progress(session_id TEXT PRIMARY KEY, leaf_id TEXT NOT NULL)")
            database.execSQL("""CREATE TABLE session_legacy_entries(
                session_id TEXT NOT NULL, entry_id TEXT NOT NULL, parent_id TEXT,
                type TEXT NOT NULL, timestamp TEXT NOT NULL, payload TEXT NOT NULL,
                PRIMARY KEY(session_id, entry_id))""")
        }
    }

    private companion object {
        const val DATABASE_VERSION = 11
        const val DEFAULT_MAX_ENTRIES = 2_000
        const val MAX_TRAVERSAL_ENTRIES = 100_000
        const val MAX_TITLE_SCAN_ENTRIES = 2_000
    }
}

private fun android.database.Cursor.getStringOrNull(index: Int): String? =
    if (isNull(index)) null else getString(index)
