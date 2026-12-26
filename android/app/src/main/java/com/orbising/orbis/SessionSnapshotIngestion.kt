package com.orbising.orbis

/**
 * SQLite 提交之后的这一批：条目与显示结果都取自同一笔事务。
 *
 * 投影的输入因此只有一个来源——盘上的历史，而不是线上刚收到的那份。两者可能不同：来源可以修正
 * 一个已经存在的条目，而 App 没有能力重新解释条目，所以显示结果必须跟着盘上那份一起读回来。
 */
data class CommittedSessionBatch(
    val entries: List<SessionGraphEntry>,
    /** 盘上这份条目对应的显示投影；线上没给显示结果时为 null，不能把「没解释」当成「解释为空」。 */
    val display: DisplayBatch? = null,
    val foldedSpans: List<SessionFoldedProcessSpan> = emptyList(),
)

/** The reducer and SQLite writer must agree before authority can replace a cache generation. */
internal data class SessionSnapshotSourceGate(
    val cacheAllowed: Boolean,
    val stale: Boolean,
    val epochSwitchRejected: Boolean,
)

/** Validate conditional responses before either SQLite or the reducer can consume them. */
internal fun PendingSessionSync.validatePreviewSelection(snapshot: SessionGraphSnapshot) {
    requireNotNull(snapshot.source) { "session_source_missing" }
    require(snapshot.targetLeafId == null || snapshot.targetLeafId == snapshot.cursor.leafId) { "session_target_mismatch" }
    if (range != "preview") {
        require(snapshot.selection == null) { "session_selection_range_mismatch" }
        return
    }
    requireNotNull(snapshot.checkpoint) { "session_checkpoint_missing" }
    when (snapshot.selection ?: "snapshot") {
        "snapshot" -> require(snapshot.mode == "replace") { "session_range_mode_mismatch" }
        "state", "delta", "unchanged" -> {
            val known = requireNotNull(knownState) { "session_applied_state_missing" }
            val source = requireNotNull(snapshot.source) { "session_source_missing" }
            val checkpoint = requireNotNull(snapshot.checkpoint) { "session_checkpoint_missing" }
            require(snapshot.mode == "append" && source.ready && source.epoch == known.epoch &&
                checkpoint.headCompleteness == "complete" && checkpoint.inventoryComplete &&
                checkpoint.head == snapshot.cursor && snapshot.complete == true && snapshot.rangeStatus == "complete") {
                "session_conditional_response_invalid"
            }
            if (snapshot.selection == "unchanged") {
                require(source.seq == known.seq && checkpoint.head == known.head && snapshot.entries.isEmpty() &&
                    snapshot.turnTimings.orEmpty().isEmpty() && snapshot.live == null) { "session_unchanged_mismatch" }
            } else {
                require(source.seq > known.seq && snapshot.live?.complete == true) { "session_conditional_version_invalid" }
                if (snapshot.selection == "state") {
                    require(checkpoint.head == known.head && snapshot.entries.isEmpty() && snapshot.turnTimings.orEmpty().isEmpty()) {
                        "session_state_range_invalid"
                    }
                } else {
                    var parent = known.head.leafId
                    require(snapshot.entries.isNotEmpty()) { "session_delta_empty" }
                    snapshot.entries.forEach { entry ->
                        require(entry.parentId == parent) { "session_delta_gap" }
                        parent = entry.entryId
                    }
                    require(parent == checkpoint.head?.leafId) { "session_delta_head_mismatch" }
                }
            }
        }
        else -> error("session_selection_invalid")
    }
}

internal fun contiguousSourcePatches(epoch: String, seq: Long, patches: Collection<SessionPatch>): List<SessionPatch> {
    val result = mutableListOf<SessionPatch>()
    var base = seq
    for (patch in patches.filter { it.source.epoch == epoch && it.seq > seq }.sortedBy { it.seq }) {
        if (patch.baseSeq != base || patch.source.seq != patch.seq || patch.seq <= base ||
            !patch.source.ready || patch.headCompleteness != "complete" || !patch.live.complete) break
        result.add(patch)
        base = patch.seq
    }
    return result
}

internal fun mergedPatchEntries(entries: List<SessionGraphEntry>, patches: List<SessionPatch>): List<SessionGraphEntry> {
    val merged = validateCanonicalEntries(entries, { null }).toMutableMap()
    patches.forEach { patch -> merged.putAll(validateCanonicalEntries(patch.entries, { null })) }
    return merged.values.toList()
}

/** A checkpoint and its buffered suffix share one commit, including all their display rows.
 * Later display identities and the latest explicit window replace earlier values. A projection
 * version change requires a fresh representation, never a batch mixing two interpretations. */
internal fun mergedSnapshotDisplay(snapshot: DisplayBatch?, patches: List<SessionPatch>): DisplayBatch? {
    val batches = listOfNotNull(snapshot) + patches.mapNotNull(SessionPatch::display)
    if (batches.isEmpty()) return null
    val version = batches.first().projectionVersion
    require(batches.all { it.projectionVersion == version }) { "display_projection_version_mismatch" }
    val rows = linkedMapOf<String, DisplayEntry>()
    batches.forEach { batch -> batch.entries.forEach { rows[it.displayId] = it } }
    return DisplayBatch(version, rows.values.toList(), batches.last().windowStart)
}

internal fun RuntimeConversation.snapshotSourceGate(
    snapshot: SessionGraphSnapshot,
    range: String,
    sourceRecovery: Boolean = false,
    sourceRecoveryEpoch: String? = sourceEpoch,
): SessionSnapshotSourceGate {
    val source = snapshot.source ?: return SessionSnapshotSourceGate(false, true, false)
    val cacheOnly = range != "preview"
    val retired = source.epoch in retiredSourceEpochs
    if (cacheOnly) return SessionSnapshotSourceGate(
        source.ready && sourceReady && source.epoch == sourceEpoch && !retired,
        retired || source.epoch != sourceEpoch || !sourceReady || !source.ready, false,
    )
    val changed = sourceEpoch != null && sourceEpoch != source.epoch
    val stale = retired || sourceEpoch == source.epoch && source.seq < sourceSeq
    // Only the correlated recovery task can authorize a new source baseline. Display loading
    // can change while reading cached rows and cannot identify a recovery handshake.
    val currentRecovery = sourceRecovery && sourceRecoveryEpoch == sourceEpoch
    val rejected = changed && !retired && source.ready && sourceReady && !currentRecovery
    val complete = source.ready && snapshot.checkpoint?.head != null &&
        snapshot.checkpoint.headCompleteness == "complete" && snapshot.checkpoint.inventoryComplete &&
        snapshot.live?.complete == true
    return SessionSnapshotSourceGate(!stale && !rejected && complete, stale, rejected)
}

/** One remote ingestion path, shared by all three ranges and exercised with real SQLite.
 * The caller serializes state changes around this operation; the guard is also checked inside
 * the transaction and after commit before publishing a projection. Null means obsolete work. */
internal fun ingestSessionSnapshot(
    store: SessionGraphStore,
    device: DeviceCredential,
    runtimeId: String,
    commandId: String,
    snapshot: SessionGraphSnapshot,
    currentState: () -> RemoteState,
    connectionCurrent: () -> Boolean,
): CommittedSessionBatch? {
    val runtime = currentState().runtimes[runtimeId] ?: return null
    val storage = runtime.codexCatalogId ?: snapshot.sessionId
    fun owns(): Boolean = connectionCurrent() && currentState().ownsSessionSnapshot(
        commandId, runtimeId, snapshot.sessionId, snapshot.syncId,
        snapshot.targetLeafId ?: snapshot.cursor.leafId, snapshot.range, snapshot.beforeEntryId,
    ) && currentState().runtimes[runtimeId]?.codexCatalogId == runtime.codexCatalogId
    if (!owns()) return null
    val state = currentState()
    val pending = state.sessionSyncCommands.getValue(commandId)
    pending.validatePreviewSelection(snapshot)
    // No data is carried: this acknowledges a fixed baseline and never writes a cache epoch.
    if (snapshot.selection == "unchanged") return CommittedSessionBatch(emptyList())
    require(snapshot.targetLeafId == null || snapshot.targetLeafId == snapshot.cursor.leafId) { "session_target_mismatch" }
    require(when (pending.range) {
        "preview" -> snapshot.mode in setOf("replace", "append")
        "history" -> snapshot.mode == "prepend"
        "catchup" -> snapshot.mode in setOf("replace", "append")
        else -> false
    }) { "session_range_mode_mismatch" }
    val conversation = state.conversations[runtimeId] ?: RuntimeConversation()
    // A conditional reply cannot authorize a new baseline after its original one was invalidated.
    if (snapshot.selection in setOf("state", "delta") &&
        (!conversation.sourceReady || conversation.sourceEpoch != pending.knownState?.epoch)) return CommittedSessionBatch(emptyList())
    val gate = conversation.snapshotSourceGate(
        snapshot, pending.range, pending.sourceRecovery, pending.sourceRecoveryEpoch,
    )
    // Leave rejected/unknown boundaries to the reducer; neither can modify persistent rows.
    if (!gate.cacheAllowed) return CommittedSessionBatch(emptyList())
    val cacheOnly = pending.range != "preview"
    if (pending.historyPrefetch != null) {
        require(snapshot.entries.size <= pending.historyPrefetch.nextMaxEntries) { "history_window_count_exceeded" }
        require(snapshot.rangeStatus in setOf("complete", "older_available", "limit_reached")) { "history_window_range_invalid" }
        val boundaryId = requireNotNull(pending.beforeEntryId)
        val boundary = store.readEntries(device, storage, listOf(boundaryId)).singleOrNull()
        requireNotNull(boundary) { "history_window_boundary_missing" }
        val foldedParents = snapshot.foldedSpans.orEmpty().associate { it.anchorEntryId to it.parentEntryId }
        var parent: String? = null
        snapshot.entries.forEachIndexed { index, entry ->
            if (index > 0) require(entry.parentId == parent || foldedParents[entry.entryId] == parent) { "history_window_gap" }
            require(entry.entryId != boundaryId) { "history_window_not_advancing" }
            parent = entry.entryId
        }
        val boundaryFoldedParent = store.readFoldedSpans(device, storage, listOf(boundaryId))[boundaryId]?.parentEntryId
        require(parent == boundary.parentId || (boundaryFoldedParent != null && parent == boundaryFoldedParent)) { "history_window_boundary_gap" }
        require(snapshot.entries.isNotEmpty() || snapshot.hasOlder == false) { "history_window_not_advancing" }
    }
    val observed = if (cacheOnly) null else
        (pending.targetLeafId ?: snapshot.targetLeafId ?: snapshot.cursor.leafId)?.takeIf { id ->
            snapshot.entries.any { it.entryId == id } || store.contains(device, storage, id)
        }
    val patches = snapshot.source?.takeIf { !cacheOnly }?.let { source ->
        contiguousSourcePatches(source.epoch, source.seq, state.conversations[runtimeId]?.sourcePatchBuffer?.values.orEmpty())
    }.orEmpty()
    val page = if (patches.isEmpty()) snapshot else snapshot.copy(
        entries = mergedPatchEntries(snapshot.entries, patches), source = patches.last().source,
        display = mergedSnapshotDisplay(snapshot.display, patches),
    )
    val finalObserved = if (patches.isEmpty()) observed else patches.last().head.leafId?.takeIf { id ->
        page.entries.any { it.entryId == id } || store.contains(device, storage, id)
    }
    return ingestCanonicalPage(store, device, page, storage, finalObserved, ::owns, runtime.agentKind, activateSource = !cacheOnly)
}

internal fun RemoteState.ownsSessionPatch(runtimeId: String, patch: SessionPatch): Boolean {
    val runtime = runtimes[runtimeId] ?: return false
    val conversation = conversations[runtimeId] ?: RuntimeConversation()
    return runtime.sessionId == patch.sessionId && runtimeId !in sessionSyncFailures &&
        patch.source.epoch !in conversation.retiredSourceEpochs &&
        (patch.source.epoch != conversation.sourceEpoch || patch.seq > conversation.sourceSeq) &&
        patch.source.seq == patch.seq && patch.baseSeq >= 0 && patch.seq > patch.baseSeq
}

/** State transactions share validation/SQLite with sync pages. Future patches stay buffered until
 * their version gap closes; a checkpoint can commit the same contiguous buffered suffix. */
internal fun ingestSessionPatch(
    store: SessionGraphStore,
    device: DeviceCredential,
    runtimeId: String,
    patch: SessionPatch,
    currentState: () -> RemoteState,
    connectionCurrent: () -> Boolean,
): CommittedSessionBatch? {
    val runtime = currentState().runtimes[runtimeId] ?: return null
    val storage = runtime.codexCatalogId ?: patch.sessionId
    fun owns() = connectionCurrent() && currentState().ownsSessionPatch(runtimeId, patch) &&
        currentState().runtimes[runtimeId]?.codexCatalogId == runtime.codexCatalogId
    if (!owns()) return null
    require(patch.entries.size <= 256) { "session_patch_too_many_entries" }
    val state = currentState()
    val conversation = state.conversations[runtimeId]
    // Future epochs are recovery signals, not permission to modify the current cache.
    if (patch.source.epoch != conversation?.sourceEpoch || !patch.source.ready || !conversation.sourceReady)
        return CommittedSessionBatch(emptyList())
    val patches = contiguousSourcePatches(patch.source.epoch, conversation.sourceSeq,
        (conversation.sourcePatchBuffer + (patch.seq to patch)).values)
    if (patches.isEmpty()) return CommittedSessionBatch(emptyList())
    val page = patches.last().canonicalPage(mergedPatchEntries(emptyList(), patches), mergedPatchDisplay(patches))
    val observed = patches.last().head.leafId?.takeIf { id ->
        page.entries.any { it.entryId == id } || store.contains(device, storage, id) }
    return ingestCanonicalPage(store, device, page, storage, observed, ::owns, runtime.agentKind)
}

private fun ingestCanonicalPage(
    store: SessionGraphStore,
    device: DeviceCredential,
    snapshot: SessionGraphSnapshot,
    storage: String,
    observed: String?,
    owns: () -> Boolean,
    agentKind: String?,
    activateSource: Boolean = false,
): CommittedSessionBatch? {
    // SQLite owns persisted row versions. A bounded memory window may not know the newer
    // version of a disk row, so it cannot veto an authoritative page before disk filters it.
    requireNotNull(snapshot.source) { "session_source_missing" }
    validateCanonicalEntries(snapshot.entries, { null })
    try {
        store.upsert(device, storage, snapshot.entries, observed,
            snapshot.turnTimings.orEmpty(), writeGuard = owns, agentKind = agentKind,
            source = snapshot.source, activateSource = activateSource, display = snapshot.display,
            foldedSpans = snapshot.foldedSpans.orEmpty())
    } catch (error: SessionGraphStoreException) {
        if (error.message == "stale_snapshot") return null
        throw error
    }
    val entries = store.readEntries(device, storage, snapshot.entries.map { it.entryId })
    if (!owns()) return null
    val entryIds = entries.map(SessionGraphEntry::entryId)
    // 显示结果同样从盘上读回来：条目被来源修正过时，只有盘上那一份才配得上它们。
    val committedDisplay = snapshot.display?.let { wire ->
        val stored = store.readCommittedDisplay(device, storage, entryIds)
        DisplayBatch(
            projectionVersion = wire.projectionVersion,
            entries = entries.mapNotNull { stored.entries[it.entryId] },
            windowStart = stored.windowStart ?: wire.windowStart,
        )
    }
    val committedFolded = store.readFoldedSpans(device, storage, entryIds).values.toList()
    return CommittedSessionBatch(entries, committedDisplay, committedFolded)
}
