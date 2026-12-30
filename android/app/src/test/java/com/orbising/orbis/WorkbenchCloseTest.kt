package com.orbising.orbis

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class WorkbenchCloseTest {
    private val done = BotDispatchItemUi("same", "Result", "/repo", "/repo", agentKind = "codex", status = "completed")
    private val worker = done.copy(id = "worker", status = "running", runtimeId = "rt", sessionId = "s")
    private val watched = worker.copy(id = "watched", origin = "watched", status = "needs_you", runtimeId = "external")
    private val receipt = BotSettledRecordUi(done.id, title = "Settled")
    private val snap = HostBotSnapshotUi(revision = 4, botId = "project", isDefault = false,
        items = listOf(done, worker, watched), settledRecords = listOf(receipt))
    private val state = RemoteState(hostId = "host", e2eReady = true, supportsHostBot = true, botSnapshot = snap,
        feedback = FeedbackState(foreground = true))
    private val batch = WorkbenchCloseRequest("host", "project", snap.workbench.closeTargets(snap.settledRecords))
    private val pending = state.copy(pendingWorkbenchCloses = mapOf(batch.requestId to batch))

    // BOT-CLOSE-02: review is determined by origin before status; no session is required to dismiss a card.
    @Test fun oneControlEnvelopePreservesKindAndOriginalIdentity() {
        assertEquals(WorkbenchCloseKind.Dismiss, done.copy(status = "failed").closeTarget()?.kind)
        assertEquals(WorkbenchCloseKind.Stop, worker.copy(status = "needs_you").closeTarget()?.kind)
        assertEquals(WorkbenchCloseKind.Unwatch, watched.copy(status = "completed").closeTarget()?.kind)
        val message = buildHostBotControlPayload(PROTOCOL_VERSION, batch.requestId, "close_workbench_cards",
            botId = batch.botId, targets = batch.targets)
        assertEquals(Json.parseToJsonElement("""{
            "type":"host.bot.control","protocolVersion":$PROTOCOL_VERSION,"requestId":"${batch.requestId}",
            "action":"close_workbench_cards","botId":"project","targets":[
                {"itemId":"same","kind":"dismiss"},
                {"itemId":"worker","kind":"stop","runtimeId":"rt","sessionId":"s"},
                {"itemId":"watched","kind":"unwatch","runtimeId":"external","sessionId":"s"},
                {"itemId":"same","kind":"settled"}]}"""), message)
        assertFalse(buildHostBotControlPayload(1, "other", "refresh_desk").containsKey("targets"))
    }

    // BOT-CLOSE-03: a new worker, group membership or owner change invalidates the original batch as a whole.
    @Test fun validatesTheSameBatchAtCommitWithoutExpandingStopScope() {
        fun accepts(vararg rows: BotDispatchItemUi) = state.copy(botSnapshot = snap.copy(items = rows.toList()))
            .canCloseWorkbenchCards(batch, "project")
        assertTrue(accepts(done, worker.copy(title = "new progress"), watched))
        assertFalse(accepts(done.copy(status = "running"), worker, watched))
        assertFalse(accepts(done, worker.copy(sessionId = "replacement"), watched))
        assertFalse(accepts(done, worker, watched.copy(runtimeId = "other")))
        val node = BotCollabNodeUi("node", worker.id, "Task", "developer", "codex", "running")
        val group = BotCollabGroupUi("g", "group", "graph", "running", nodes = listOf(node))
        assertFalse(state.copy(botSnapshot = snap.copy(collabGroups = listOf(group))).canCloseWorkbenchCards(batch, "project"))
        assertFalse(state.canCloseWorkbenchCards(batch.copy(hostId = "other"), "project"))
        assertFalse(state.canCloseWorkbenchCards(batch, "other"))
        assertFalse(pending.canCloseWorkbenchCards(batch, "project"))
        assertFalse(accepts(done, worker))
    }

    // BOT-CLOSE-11: the same old worker is independent until its group is actually present.
    @Test fun legacyWorkerFollowsItsDisplayedOwnershipAtSelectionAndCommit() {
        val legacy = worker.copy(pipelineGroupId = "older-round")
        val standalone = snap.copy(items = listOf(legacy, done), settledRecords = emptyList())
        val target = WorkbenchCloseTarget(legacy.id, WorkbenchCloseKind.Stop, legacy.runtimeId, legacy.sessionId)
        val other = WorkbenchCloseTarget(done.id, WorkbenchCloseKind.Dismiss)
        val request = batch.copy(targets = setOf(target))
        assertEquals(setOf(target, other), standalone.workbench.closeTargets(emptyList()))
        assertTrue(state.copy(botSnapshot = standalone).canCloseWorkbenchCards(request, "project"))

        val group = BotCollabGroupUi("older-round", "Group", "graph", "running")
        val grouped = standalone.copy(collabGroups = listOf(group))
        assertEquals(listOf(legacy), grouped.workbench.groups.single().members)
        assertEquals(setOf(other), grouped.workbench.closeTargets(emptyList()))
        val latest = state.copy(botSnapshot = grouped)
        assertFalse(latest.canCloseWorkbenchCards(request, "project"))
        assertFalse(latest.canCloseWorkbenchCards(request.copy(targets = setOf(target, other)), "project"))
        assertTrue(latest.canCloseWorkbenchCards(request.copy(targets = setOf(other)), "project"))
    }

    // BOT-CLOSE-12: projected dispatch topology groups (Bot & Gemini MCP) are closable individually and as a whole,
    // including queued or session-less nodes that cannot open an original session.
    @Test fun projectedDispatchGroupMembersAreClosableIndividuallyAndAsWholeGroup() {
        val impl = worker.copy(id = "impl", orchestrator = "gemini_mcp", runtimeId = "rt-impl", sessionId = "s-impl")
        val queuedRev = done.copy(id = "rev", status = "running", orchestrator = "gemini_mcp", runtimeId = null, sessionId = null)
        val implNode = BotCollabNodeUi("dispatch:impl", "impl", "Impl", "implementer", "codex", "running")
        val revNode = BotCollabNodeUi("dispatch:rev", "rev", "Review", "reviewer", "claude", "queued", dependsOn = listOf("dispatch:impl"))
        val group = BotCollabGroupUi("dispatch:impl", "Impl", "review_loop", "running", nodes = listOf(implNode, revNode))
        val snapshot = snap.copy(items = listOf(impl, queuedRev, done), collabGroups = listOf(group), settledRecords = emptyList())
        val board = snapshot.workbench
        val card = board.groups.single()
        assertTrue(group.isDispatchGroup)
        assertNull(revNode.originalItem(card.members))
        assertEquals(queuedRev, revNode.closeableItem(card.members))

        val implTarget = requireNotNull(impl.closeTarget())
        val revTarget = requireNotNull(queuedRev.closeTarget())
        val standaloneTarget = requireNotNull(done.closeTarget())
        assertEquals(setOf(implTarget, revTarget), card.closeTargets())
        assertEquals(setOf(implTarget, revTarget, standaloneTarget), board.closeTargets(emptyList()))

        val groupedState = state.copy(botSnapshot = snapshot)
        assertTrue(groupedState.canCloseWorkbenchCards(batch.copy(targets = setOf(implTarget)), "project"))
        assertTrue(groupedState.canCloseWorkbenchCards(batch.copy(targets = setOf(revTarget)), "project"))
        assertTrue(groupedState.canCloseWorkbenchCards(batch.copy(targets = setOf(implTarget, revTarget)), "project"))
        assertTrue(groupedState.canCloseWorkbenchCards(batch.copy(targets = setOf(implTarget, revTarget, standaloneTarget)), "project"))
    }

    private fun result(status: String, rows: String = "[]", records: String = "[]", bot: String = "project") =
        Json.parseToJsonElement("""{
            "type":"host.bot.result","requestId":"${batch.requestId}","status":"$status",
            "snapshot":{"revision":5,"botId":"$bot","enabled":true,"name":"Bot","items":$rows,"settledRecords":$records}
        }""").jsonObject

    private fun RemoteState.receive(json: JsonObject) = requireNotNull(reduceHostBotWireMessage(this, json, "wake", "error")).also {
        assertEquals("wake", it.nextPendingReqId)
        assertNull(it.selectRuntimeId)
        assertFalse(it.deselectOldBot)
    }.nextState

    // BOT-CLOSE-04: only the authoritative response resolves pending work, including partial conflict/error results.
    @Test fun partialResultKeepsOnlyFailedCardAndNotifiesOnce() {
        val response = result("conflict", """[{"id":"worker","title":"Busy","status":"running","cwd":"/repo",
            "repoPath":"/repo","agentKind":"codex","runtimeId":"rt","sessionId":"s"}]""")
        val next = pending.receive(response)
        assertEquals(listOf("worker"), next.botSnapshot!!.items.map { it.id })
        assertTrue(next.botSnapshot!!.settledRecords.isEmpty())
        assertEquals(next.botSnapshot, next.botSnapshotsById["project"])
        assertTrue(next.pendingWorkbenchCloses.isEmpty())
        assertEquals(L10n.tr("关闭未完成，请重试"), next.feedback.toast?.message)
        assertSame(next, next.receive(response))
        val remaining = pending.receive(result("applied", records = """[{"id":"same","title":"kept"}]"""))
        assertNotNull(remaining.feedback.toast)
        assertEquals("same", remaining.botSnapshot!!.settledRecords.single().id)
        val success = pending.receive(result("applied"))
        assertNull(success.feedback.toast)
        assertTrue(success.botSnapshot!!.items.isEmpty())
    }

    // BOT-CLOSE-05: single namespace, missing receipt, protocol rejection and an out-of-order result after a bot switch.
    @Test fun receiptsNeverSelectABotOrRollBackANewerSnapshot() {
        val single = batch.copy(targets = setOf(receipt.closeTarget()))
        val after = state.copy(pendingWorkbenchCloses = mapOf(single.requestId to single))
            .finishWorkbenchClose(single.requestId, "project", "applied", snap.copy(settledRecords = emptyList()))
        assertNull(after.feedback.toast)
        assertEquals(done, after.botSnapshot!!.items.first())
        for (failed in listOf(pending.finishWorkbenchClose(batch.requestId, "project"),
            pending.receive(result("applied", bot = "unrelated")),
            pending.receive(JsonObject(result("error") - "snapshot")))) {
            assertEquals(snap, failed.botSnapshot)
            assertTrue(failed.pendingWorkbenchCloses.isEmpty())
            assertNotNull(failed.feedback.toast)
        }
        val other = snap.copy(botId = "other")
        val switched = pending.copy(botSnapshot = other, botBusy = true, botResultSequence = 3)
        val reconciled = switched.receive(result("applied"))
        assertEquals(other, reconciled.botSnapshot)
        assertTrue(reconciled.botBusy)
        assertEquals(3, reconciled.botResultSequence)
        assertTrue(reconciled.botSnapshotsById.getValue("project").items.isEmpty())
        val newer = snap.copy(revision = 6)
        val stale = pending.copy(botSnapshot = newer).receive(result("applied"))
        assertEquals(newer, stale.botSnapshot)
        assertNotNull(stale.feedback.toast)
    }
}
