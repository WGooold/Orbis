package com.orbising.orbis

internal sealed interface WorkbenchTarget {
    data class Live(val runtime: RuntimeSummary) : WorkbenchTarget
    data class Saved(val hostId: String, val sessionId: String) : WorkbenchTarget
}

// A runtime may have moved on to another session by the time the user taps the card.
// Dispatch IDs, node IDs and working directories are never session locators.
internal fun RemoteState.workbenchTarget(runtimeId: String?, sessionId: String?): WorkbenchTarget? {
    val sid = sessionId?.takeIf { it.isNotBlank() }
    val live = runtimeId?.takeIf { it.isNotBlank() }?.let(runtimes::get)
    if (live != null && (sid == null || live.sessionId == sid || live.directorySessionId == sid)) {
        return WorkbenchTarget.Live(live)
    }
    if (sid == null || hostId.isNullOrBlank() || !e2eReady) return null
    return WorkbenchTarget.Saved(hostId, sid)
}

// createdAt is the dispatch (or watch) timestamp, not the start of worker execution.
internal fun botWorkbenchTime(createdAt: Long, watched: Boolean = false): String? {
    if (createdAt <= 0) return null
    return L10n.tr(if (watched) "开始跟踪于 {0}" else "创建于 {0}", sessionTimeText(createdAt, absoluteTime = true))
}

// A delegated permission prompt remains actionable; only the personal alert is suppressed.
internal fun BotDispatchItemUi.needsPersonalDecision(delegating: Boolean): Boolean =
    status == "needs_you" && !(delegating && !isWatched && pendingAction?.kind == "approval" &&
        pendingAction.options.firstOrNull()?.id != "delegate_mcp_always")

internal val HostBotSnapshotUi.workbench: BotWorkbench
    get() = BotWorkbench(items, collabGroups, allowApprovalDelegation)

/** Resolve ownership before hiding cancelled groups, including old rounds from older Hosts. */
internal class BotWorkbench(items: List<BotDispatchItemUi>, groups: List<BotCollabGroupUi>, delegating: Boolean = false) {
    val groups: List<BotWorkbenchGroup>
    val items: List<BotDispatchItemUi>
    val visibleItems: List<BotDispatchItemUi>
    val needsYouCount: Int
    val personalCount: Int
    val hintCount: Int get() = if (personalCount > 0) personalCount else groups.size + items.size
    val runningCount: Int
    val watchedCount: Int

    init {
        val unique = groups.filter { it.groupId.isNotEmpty() }.distinctBy { it.groupId }
        val members = unique.associate { it.groupId to mutableListOf<BotDispatchItemUi>() }
        val legacyOwners = mutableMapOf<String, String>()
        for (group in unique) {
            for (node in group.nodes) {
                val id = node.itemId?.takeIf { it.isNotEmpty() } ?: continue
                // Ambiguous legacy links must not hide an independent task.
                val previous = legacyOwners[id]
                legacyOwners[id] = if (previous == null || previous == group.groupId) group.groupId else ""
            }
        }
        val cancelled = unique.filter { it.status == "cancelled" }.mapTo(mutableSetOf()) { it.groupId }
        val standalone = mutableListOf<BotDispatchItemUi>()
        visibleItems = items.filter { item ->
            // An explicit group outside the snapshot window wins over any stale node link.
            val owner = item.pipelineGroupId?.takeIf { it.isNotEmpty() } ?: legacyOwners[item.id]
            val bucket = if (item.isWatched) null else members[owner]
            if (bucket != null && owner in cancelled) return@filter false
            (bucket ?: standalone).add(item)
            true
        }
        this.items = standalone
        this.groups = unique.filterNot { it.groupId in cancelled }.map { BotWorkbenchGroup(it, members.getValue(it.groupId)) }
        watchedCount = this.items.count { it.isWatched }
        val statuses = this.groups.map { it.status } + this.items.map { it.status }
        needsYouCount = statuses.count { it == "needs_you" || it == "draft" }
        personalCount = this.groups.count { it.needsPersonalDecision(delegating) } +
            this.items.count { it.needsPersonalDecision(delegating) }
        runningCount = statuses.count { it == "running" }
    }
}

internal class BotWorkbenchGroup(val group: BotCollabGroupUi, val members: List<BotDispatchItemUi>) {
    val status = when {
        group.status == "draft" -> "draft"
        members.any { it.status == "needs_you" } ||
            (group.status == "running" && group.nodes.any { it.status == "needs_you" }) -> "needs_you"
        else -> group.status
    }

    fun needsPersonalDecision(delegating: Boolean): Boolean {
        if (status == "draft") return true
        if (status != "needs_you") return false
        val pending = members.filter { it.status == "needs_you" }
        return pending.isEmpty() || pending.any { it.needsPersonalDecision(delegating) } ||
            group.nodes.any { node -> node.status == "needs_you" && pending.none { it.id == node.itemId } }
    }

    // Parallel candidates must not be shown as consecutive steps.
    val sequence: List<BotCollabNodeUi>
        get() {
            if (group.nodes.size != 2) return emptyList()
            val (a, b) = group.nodes
            return when {
                b.nodeId in a.dependsOn -> listOf(b, a)
                a.nodeId in b.dependsOn -> listOf(a, b)
                else -> emptyList()
            }
        }
}

// Projected dispatch nodes are not scheduler nodes. Resolve the current member, never a cwd or another round.
internal val BotCollabNodeUi.isDispatchNode: Boolean get() = nodeId.startsWith("dispatch:")

// Dynamic topology groups projected from visible dispatched items share the item-level close protocol,
// unlike pre-ADR-0114 static DAG groups.
internal val BotCollabGroupUi.isDispatchGroup: Boolean
    get() = groupId.startsWith("dispatch:") || (nodes.isNotEmpty() && nodes.all { it.isDispatchNode })

internal fun BotCollabNodeUi.originalItem(members: List<BotDispatchItemUi>): BotDispatchItemUi? {
    if (status == "queued" || itemId.isNullOrBlank()) return null
    return members.singleOrNull { it.id == itemId }?.takeIf {
        !it.isWatched && it.agentKind == agentKind && (!it.sessionId.isNullOrBlank() || !it.runtimeId.isNullOrBlank())
    }
}

// Closing a projected node must also cover queued or session-less failed tasks.
internal fun BotCollabNodeUi.closeableItem(members: List<BotDispatchItemUi>): BotDispatchItemUi? {
    val id = itemId?.takeIf { it.isNotBlank() } ?: return null
    return members.singleOrNull { it.id == id }?.takeIf { !it.isWatched }
}

// A receipt and a dispatch may have the same id. Keep the operation and the original
// worker identity in the selection, not just a string to reinterpret on confirmation.
enum class WorkbenchCloseKind { Dismiss, Unwatch, Stop, Settled }

data class WorkbenchCloseTarget(
    val itemId: String,
    val kind: WorkbenchCloseKind,
    val runtimeId: String? = null,
    val sessionId: String? = null,
) {
    fun remainsIn(snapshot: HostBotSnapshotUi): Boolean = when (kind) {
        WorkbenchCloseKind.Settled -> snapshot.settledRecords.any { it.id == itemId }
        else -> snapshot.items.any { it.id == itemId }
    }
}

// Standalone rows can retain a historical pipelineGroupId. Projected dispatch groups expose member close targets.
internal fun BotDispatchItemUi.closeTarget(): WorkbenchCloseTarget? = when {
    isWatched -> WorkbenchCloseTarget(id, WorkbenchCloseKind.Unwatch, runtimeId, sessionId)
    status == "completed" || status == "failed" -> WorkbenchCloseTarget(id, WorkbenchCloseKind.Dismiss)
    status == "running" || status == "needs_you" -> WorkbenchCloseTarget(id, WorkbenchCloseKind.Stop, runtimeId, sessionId)
    else -> null
}

internal fun BotWorkbenchGroup.closeTargets(): Set<WorkbenchCloseTarget> =
    if (!group.isDispatchGroup) emptySet()
    else members.mapNotNullTo(linkedSetOf()) { it.closeTarget() }

internal fun BotSettledRecordUi.closeTarget() = WorkbenchCloseTarget(id, WorkbenchCloseKind.Settled)

internal fun BotWorkbench.closeTargets(records: List<BotSettledRecordUi>) = buildSet {
    items.mapNotNullTo(this) { it.closeTarget() }
    groups.forEach { addAll(it.closeTargets()) }
    records.mapTo(this) { it.closeTarget() }
}

internal const val WORKBENCH_CLOSE_PREFIX = "bot-workbench-close:"

data class WorkbenchCloseRequest(
    val hostId: String,
    val botId: String,
    val targets: Set<WorkbenchCloseTarget>,
    val requestId: String = WORKBENCH_CLOSE_PREFIX + java.util.UUID.randomUUID(),
)

internal fun RemoteState.closingWorkbenchCards(botId: String) = pendingWorkbenchCloses.values
    .filter { it.botId == botId }.flatMapTo(mutableSetOf()) { it.targets }

internal fun RemoteState.canCloseWorkbenchCards(request: WorkbenchCloseRequest, selectedBotId: String): Boolean {
    val snapshot = botSnapshot ?: return false
    if (!e2eReady || !supportsHostBot || request.hostId != hostId || request.botId != selectedBotId ||
        request.botId != snapshot.botId || request.targets.isEmpty()) return false
    val available = snapshot.workbench.closeTargets(snapshot.settledRecords) - closingWorkbenchCards(request.botId)
    return available.containsAll(request.targets)
}

internal fun RemoteState.workbenchCloseFailed(id: String) =
    presentFeedback(FeedbackLevel.F3, L10n.tr("关闭未完成，请重试"), id)

// A result can follow a newer broadcast, a bot switch, or a timeout. Reconcile only
// its owner, including partial snapshots on error, without entering Bot wake/navigation.
internal fun RemoteState.finishWorkbenchClose(
    id: String, selectedBotId: String, status: String? = null, snapshot: HostBotSnapshotUi? = null,
): RemoteState {
    val request = pendingWorkbenchCloses[id] ?: return this
    val bot = request.botId
    val next = copy(pendingWorkbenchCloses = pendingWorkbenchCloses - id)
    val result = snapshot?.takeIf { it.botId == bot } ?: return next.workbenchCloseFailed(id)
    val authoritative = listOfNotNull(result, botSnapshotsById[bot], botSnapshot?.takeIf { it.botId == bot })
        .maxBy { it.revision }
    val resolved = next.copy(
        botSnapshot = if (selectedBotId == bot) authoritative else botSnapshot,
        botSnapshotsById = botSnapshotsById + (bot to authoritative),
    )
    val success = (status == "applied" || status == "unchanged") && request.targets.none { it.remainsIn(authoritative) }
    return if (success) resolved else resolved.workbenchCloseFailed(id)
}
