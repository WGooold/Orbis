package com.orbising.orbis

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class HostBotTest {
    @Test fun attachmentPreviewRequiresItsOriginalHostRuntimeAndBoundedPickerSource() {
        val page = ChatPresentationIdentity("fixture", "orbis-bot", "s", 0)
        val task = UploadTask("file", page.runtime, page.host, "content://provider/doc", "file.txt", 14, "a".repeat(64), "/fixture")
        assertEquals(FilePreviewFormat.TEXT, task.previewFormat(page))
        assertNull(task.previewFormat(page.copy(host = "other")))
        assertNull(task.previewFormat(page.copy(runtime = "worker")))
        assertNull(task.copy(sourceUri = "file:///other").previewFormat(page))
        assertNull(task.copy(displayName = "file.bin").previewFormat(page))
        assertNull(task.copy(size = Long.MAX_VALUE).previewFormat(page))
    }

    @Test fun openingOnlyConfirmsItsOwnUnchangedDraftAndActivatedBot() {
        val request = BotOpening("host-bot-open:a", "dev", "text")
        val reply = buildJsonObject {
            put("requestId", request.requestId); put("status", "applied")
            putJsonObject("snapshot") { put("botId", "dev") }
            putJsonObject("activated") { put("runtimeId", "orbis-bot:dev") }
        }
        assertTrue(request.accepts(reply, "text"))
        assertFalse(request.accepts(reply, "new text"))
        assertFalse(request.copy(requestId = "b").accepts(reply, "text"))
        assertFalse(request.copy(botId = "other").accepts(reply, "text"))
        assertFalse(request.copy(draft = null).accepts(reply, "text"))
        assertFalse(request.accepts(JsonObject(reply - "activated"), "text"))
        assertFalse(request.accepts(JsonObject(reply + ("status" to JsonPrimitive("error"))), "text"))
    }

    private fun openResult(id: String?, bot: String, status: String = "applied") = buildJsonObject {
        put("type", "host.bot.result"); if (id != null) put("requestId", id)
        put("status", status); put("message", "refused")
        putJsonObject("snapshot") {
            put("botId", bot); put("name", bot); put("enabled", true); put("revision", 5)
            put("runtimeId", canonicalBotRuntimeId(bot))
        }
        if (status == "applied") putJsonObject("activated") { put("runtimeId", canonicalBotRuntimeId(bot)) }
    }

    private fun botError(id: String) = buildJsonObject {
        put("type", "protocol.error"); put("requestId", id); put("message", "late error")
    }

    @Test fun unrelatedResultsCannotCompleteOrRedirectAnOpen() {
        val requests = HostBotRequests()
        val wake = BotOpening("host-bot-open:1", "dev", "draft")
        val pending = requests.begin(folderState(), wake.requestId, wake)
        for (message in listOf(openResult("watch", "other"), openResult("dismiss", "dev", "error"),
            openResult(null, "dev"), openResult("host-bot:old", "dev"), openResult(wake.requestId, "other"),
            botError("host-bot:old"), botError("host-bot-open:old"))) {
            val step = requests.receive(pending, message, "dev", "failure") { fail("unrelated draft confirmation") }!!
            assertSame(pending, step.nextState)
            assertEquals(wake.requestId, requests.pendingId)
            assertNull(step.selectRuntimeId)
            assertFalse(step.deselectOldBot)
            assertEquals("dev", step.nextSelectedBotId)
        }
        assertFalse(botError("session:1").isTrackedBotError())
        assertNull(reduceHostBotWireMessage(pending, botError("session:1"), wake.requestId, "failure"))
        val failed = requests.receive(pending, botError(wake.requestId), "dev", "failure") { fail() }!!
        assertNull(requests.pendingId)
        assertFalse(failed.nextState.botBusy)
        assertEquals("late error", failed.nextState.botError)
        val late = requests.receive(failed.nextState, openResult(wake.requestId, "dev"), "dev", "failure") { fail() }!!
        assertSame(failed.nextState, late.nextState)
    }

    @Test fun switchingAwayAndBackInvalidatesEvenAnIdenticalOpeningDraft() {
        val requests = HostBotRequests()
        val dev = requireNotNull(folderState().botSnapshot).copy(enabled = true)
        val other = dev.copy(botId = "other", runtimeId = "orbis-bot:other")
        var state = folderState().copy(botSnapshot = dev, botSnapshotsById = mapOf("dev" to dev, "other" to other))
        val drafts = mutableMapOf("dev" to "same", "other" to "independent")
        fun start(bot: String, id: String) {
            state = requests.begin(state, id, BotOpening(id, bot, drafts.getValue(bot)))
        }
        fun receive(message: JsonObject): HostBotWireReduction {
            val step = requests.receive(state, message, state.botSnapshot!!.botId, "failure") { wake ->
                if (wake.accepts(message, drafts.getValue(wake.botId))) drafts.remove(wake.botId)
            }!!
            state = step.nextState
            return step
        }
        val first = "host-bot-open:dev1"
        start("dev", first)
        state = requests.select(state, "dev").nextState
        assertEquals(first, requests.pendingId)
        state = requests.select(state, "other").nextState
        assertEquals("other", state.botSnapshot?.botId)
        assertFalse(state.botBusy); assertNull(requests.pendingId)
        start("other", "host-bot-open:other")
        val busyOther = state
        assertNull(receive(openResult(first, "dev")).selectRuntimeId)
        receive(botError(first))
        assertSame(busyOther, state)
        assertSame(state, requests.finish(state, first, "timeout"))
        state = requests.select(state, "dev").nextState
        assertFalse(state.botBusy); assertNull(requests.pendingId)
        receive(openResult(first, "dev"))
        assertNull(state.botError)
        val current = "host-bot-open:dev2"
        start("dev", current)
        val busyDev = state
        receive(botError(first)); receive(openResult(first, "dev")); receive(botError("host-bot-open:other"))
        assertSame(busyDev, state); assertEquals(current, requests.pendingId)
        assertEquals("same", drafts["dev"])
        assertEquals("orbis-bot:dev", receive(openResult(current, "dev")).selectRuntimeId)
        assertNull(requests.pendingId); assertFalse(state.botBusy)
        assertEquals(mapOf("other" to "independent"), drafts)
        val settled = state
        receive(botError(current)); receive(openResult(current, "dev"))
        assertSame(settled, state)
    }

    @Test fun supersededOpenCannotRetireConfigurationAndRejectedOpenRetainsDraft() {
        val requests = HostBotRequests()
        val wake = BotOpening("host-bot-open:1", "dev", "draft")
        val pending = requests.begin(folderState(), wake.requestId, wake)
        val saved = requests.begin(pending, "host-bot:config")
        val selected = requests.select(saved, "other").nextState
        assertTrue(selected.botBusy)
        assertSame(selected, requests.receive(selected, botError(wake.requestId), "other", "error") { fail() }!!.nextState)
        assertEquals("host-bot:config", requests.pendingId)
        val error = requests.receive(selected, botError("host-bot:config"), "other", "error") { fail() }!!.nextState
        assertFalse(error.botBusy); assertEquals("late error", error.botError)
        val retryWake = wake.copy(requestId = "host-bot-open:retry")
        val retry = requests.begin(error, retryWake.requestId, retryWake)
        val denied = openResult(retryWake.requestId, "dev", "error")
        val step = requests.receive(retry, denied, "dev", "error") { assertFalse(it.accepts(denied, "draft")) }!!
        assertFalse(step.nextState.botBusy); assertEquals("refused", step.nextState.botError)
    }

    @Test fun embeddedCommandsRequireTheSelectedSessionEvenDuringBotSwitches() {
        val state = folderState()
        val actual = requireNotNull(resolveEffectiveBotRuntime(emptyMap(), state.botSnapshot))
        val rid = actual.runtimeId
        val live = state.copy(selectedRuntimeId = rid, runtimes = mapOf(rid to actual))
        assertTrue(live.ownsBotComposer(rid, actual.sessionId))
        assertFalse(live.copy(selectedRuntimeId = "worker").ownsBotComposer(rid, actual.sessionId))
        assertFalse(live.copy(runtimes = emptyMap()).ownsBotComposer(rid, actual.sessionId))
        assertFalse(live.ownsBotComposer(rid, "new-session"))
        assertFalse(live.copy(botSnapshot = HostBotSnapshotUi(botId = "other")).ownsBotComposer(rid, actual.sessionId))
    }

    @Test fun transcriptSearchUsesVisibleCardKeysAndNeverLeaksPrivateFileTargets() {
        val id = "orbis-message-file:" + "a".repeat(64)
        val msg = ChatMessage("native", "assistant", listOf(RemoteContent("text", "[ReadMe](<$id>)"),
            RemoteContent("thinking", "hidden"), RemoteContent("artifact", artifact = RemoteArtifact("art", "note.txt", "text/plain", 1))), 1)
        val card = ChatListItem.AssistantTurn(listOf(msg), key = "split-card")
        val user = ChatListItem.UserMessage(ChatMessage("question", "user", listOf(RemoteContent("text", "readme")), 2))
        assertEquals(listOf("question", "split-card"), transcriptHits(listOf(card, user), " README ").map { it.key })
        assertEquals("split-card", transcriptHits(listOf(card), "note.txt").single().key)
        assertTrue(transcriptHits(listOf(card), "hidden").isEmpty())
        assertTrue(transcriptHits(listOf(card), id).isEmpty())
    }

    // A stale runtime must never open the next task that reused it, or fall back to a draft.
    @Test
    fun workbenchTargetsOnlyTheOriginalSession() {
        val live = RuntimeSummary(runtimeId = "r", name = "worker", cwd = "/repo", status = "running",
            sessionId = "native", codexCatalogId = "codex-history:original")
        val state = RemoteState(hostId = "h", e2eReady = true, runtimes = mapOf("r" to live))
        for (id in listOf(null, "native", "codex-history:original")) {
            assertEquals(WorkbenchTarget.Live(live), state.workbenchTarget("r", id))
        }
        assertEquals(WorkbenchTarget.Saved("h", "original"), state.workbenchTarget("r", "original"))
        assertEquals(WorkbenchTarget.Saved("h", "original"), state.workbenchTarget(null, "original"))
        assertNull(state.workbenchTarget("missing", "  "))
        assertNull(state.workbenchTarget(null, null))
        assertNull(state.copy(hostId = null).workbenchTarget(null, "original"))
        assertNull(state.copy(e2eReady = false).workbenchTarget(null, "original"))
    }

    // Only the explicit one-shot dock action is an approval. A selection is not.
    @Test
    fun nativeChoicesAreNotDockGrants() {
        assertEquals("approve_once", botDockDecision("approval", "approve_once"))
        assertEquals("reject", botDockDecision("approval", "reject"))
        assertEquals("select", botDockDecision("select", "approve_once"))
        assertEquals("select", botDockDecision("select", "resubmit_receipt"))
    }

    // Recovery is a selection in the existing dock, not a delegable approval.
    @Test
    fun receiptSelectionReachesPersonalDockAndPreservesRequestIdentity() {
        val snap = requireNotNull(parseHostBotSnapshot(Json.parseToJsonElement("""{
            "revision":1,"name":"Bot","enabled":true,"homeDir":"/bot","status":"needs_you","allowApprovalDelegation":true,
            "items":[{"id":"worker","title":"Check","agentKind":"codex","repoPath":"/repo","cwd":"/repo",
                "status":"needs_you","createdAt":10,"updatedAt":12,"pendingAction":{
                  "requestId":"receipt-1","kind":"select","title":"Check","prompt":"尚未收到本轮有效回执。",
                  "options":[{"id":"resubmit_receipt","label":"重新提交回执","tone":"primary"}]}}]
        }""").jsonObject))
        assertEquals(1, snap.workbench.personalCount)
        val action = requireNotNull(snap.workbench.visibleItems.single().pendingAction)
        val option = action.options.single()
        assertEquals("重新提交回执", option.label)
        val msg = buildHostBotRespondPayload(19, "request", "worker", action.requestId, "select", option.id)
        assertEquals("receipt-1", msg["actionRequestId"]?.jsonPrimitive?.content)
        assertEquals("resubmit_receipt", msg["optionId"]?.jsonPrimitive?.content)
    }

    private fun folderState(): RemoteState = RemoteState(
        hostId = "host-1", connection = RelayConnection.ONLINE, e2eReady = true,
        supportsSharedWorkspace = true, supportsHostBot = true,
        botSnapshot = HostBotSnapshotUi(
            botId = "dev", isDefault = false, runtimeId = "orbis-bot:dev", revision = 4,
            name = "Development", projectDirs = listOf("/api", "/web"), hasProjectDirs = true,
        ),
        listedWorkspacePath = "/projects", sharedWorkspaceCurrentPath = "/projects",
        sharedWorkspaceEntries = listOf(
            SharedWorkspaceEntryUi("lib", "/projects/lib", "directory", 0, 0, null, "none", null),
            SharedWorkspaceEntryUi("file", "/projects/file", "file", 0, 0, null, "none", null),
        ),
    )

    @Test
    fun folderActionRequiresConfirmedListingAndLiveBotAndOnlyAppendsOneDirectory() {
        val state = folderState()
        val runtimeId = "orbis-bot:dev"
        val target = requireNotNull(state.botFolderTarget(runtimeId))
        val save = BotFolderSave(target, "/projects/lib")
        val payload = requireNotNull(state.botFolderPayload(save, "dev"))
        assertEquals(setOf("type", "requestId", "protocolVersion", "expectedRevision", "projectDirs", "botId"), payload.keys)
        assertEquals("host.bot.configure", payload.getValue("type").jsonPrimitive.content)
        assertEquals("dev", payload.getValue("botId").jsonPrimitive.content)
        assertEquals(4, payload.getValue("expectedRevision").jsonPrimitive.int)
        assertEquals(listOf("/api", "/web", "/projects/lib"), payload.getValue("projectDirs").jsonArray.map { it.jsonPrimitive.content })
        assertNotNull(state.botFolderPayload(BotFolderSave(target, "/projects"), "dev"))
        assertNull(state.botFolderPayload(save.copy(path = "/projects/file"), "dev"))
        assertNull(state.botFolderPayload(save.copy(path = "/injected"), "dev"))
        assertNull(state.botFolderPayload(save, "default"))
        assertNull(state.botFolderTarget("pi-user"))
        assertNull(state.botFolderTarget("orbis-bot"))
        val bot = requireNotNull(state.botSnapshot)
        listOf(
            state.copy(hostId = "other"), state.copy(e2eReady = false), state.copy(supportsHostBot = false),
            state.copy(connection = RelayConnection.OFFLINE),
            state.copy(supportsSharedWorkspace = false), state.copy(sharedWorkspaceLoading = true),
            state.copy(listedWorkspacePath = null), state.copy(sharedWorkspaceError = "denied"),
            state.copy(botSnapshot = bot.copy(enabled = false)), state.copy(botSnapshot = bot.copy(hasProjectDirs = false)),
            state.copy(botSnapshot = bot.copy(revision = 5)), state.copy(botFolderSave = save),
        ).forEach { assertNull(it.botFolderPayload(save, "dev")) }
        listOf("", ":drives:", "relative", "C:relative", "/a/../b", "/a ", "/a\u0000b").forEach {
            assertNull(state.copy(sharedWorkspaceCurrentPath = it, listedWorkspacePath = it).botFolderTarget(runtimeId))
        }
        assertNotNull(target.disabledReason("/api/"))
        assertNull(target.disabledReason("/API"))
        val win = target.copy(dirs = listOf("C:\\Dev\\Api\\", "\\\\share\\team\\app"))
        assertNotNull(win.disabledReason("c:/dev/api"))
        assertNotNull(win.disabledReason("\\\\SHARE\\team\\App"))
        assertNotNull(target.copy(dirs = List(16) { "/$it" }).disabledReason("/projects"))
        val all = state.copy(botSnapshot = bot.copy(runtimeId = "orbis-bot", botId = "default", isDefault = true, projectDirs = emptyList(), revision = 0))
        val first = BotFolderSave(requireNotNull(all.botFolderTarget("orbis-bot")), "/projects")
        assertTrue(first.confirmation.contains(L10n.tr("当前负责全部工作区。添加后，负责范围将缩小为仅此目录。")))
        assertNotNull(all.botFolderPayload(first, "default"))
    }

    @Test
    fun workspaceListOnlyAcceptsItsLiveRequestOnceAndDoesNotReviveExpiredFolders() {
        val runtime = "orbis-bot:dev"
        fun RemoteState.start(id: String) = copy(sharedWorkspaceListReqId = id, sharedWorkspaceLoading = true,
            listedWorkspacePath = null, sharedWorkspaceCurrentPath = "/$id")
        fun RemoteState.reply(id: String?, path: String, ok: Boolean = true) = finishSharedWorkspaceList(buildJsonObject {
            if (id != null) put("requestId", id)
            put("path", path); put("ok", ok)
            putJsonArray("entries") {
                addJsonObject { put("name", "lib"); put("path", "$path/lib"); put("kind", "directory") }
            }
        })
        val pending = folderState().start("A").start("B")
        assertSame(pending, pending.reply("A", "/A"))
        assertSame(pending, pending.expireSharedWorkspaceList("A"))
        assertSame(pending, pending.reply(null, "/missing"))
        assertNull(pending.botFolderTarget(runtime))
        val current = pending.reply("B", "/B")
        assertEquals("/B", current.botFolderTarget(runtime)?.currentPath)
        assertEquals("/B/lib", current.sharedWorkspaceEntries.single().path)
        assertSame(current, current.reply("A", "/A"))
        assertSame(current, current.reply("B", "/repeat", ok = false))
        assertSame(current, current.expireSharedWorkspaceList("B"))
        val failed = current.start("C").reply("C", "/C", ok = false)
        assertSame(failed, failed.reply("C", "/late"))
        assertNull(failed.botFolderTarget(runtime))
        val expired = current.start("D").expireSharedWorkspaceList("D")
        assertFalse(expired.sharedWorkspaceLoading)
        assertSame(expired, expired.reply("D", "/late"))
        assertNull(expired.botFolderTarget(runtime))
    }

    @Test
    fun forwardUNCNeedsWindowsHostAndUnixDoubleSlashKeepsCase() {
        val state = folderState()
        fun target(home: String, path: String = "//Server/New"): BotFolderTarget? {
            val snapshot = requireNotNull(state.botSnapshot).copy(homeDir = home,
                projectDirs = listOf("//Server/Share", "//Server/Other/Team"))
            return state.copy(botSnapshot = snapshot, sharedWorkspaceCurrentPath = path, listedWorkspacePath = path)
                .botFolderTarget(snapshot.runtimeId)
        }
        val windows = requireNotNull(target("C:\\Users\\bot"))
        val save = BotFolderSave(windows, windows.currentPath)
        assertNotNull(windows.disabledReason("\\\\SERVER\\share\\"))
        assertTrue(save.matchesScope(listOf("\\\\server\\share\\", "\\\\Server\\Other\\Team", "\\\\Server\\New\\")))
        assertFalse(save.matchesScope(listOf("/Server/Share", "//Server/Other/Team", "//Server/New")))
        assertNull(target("C:\\Users\\bot", "//server"))
        val unix = requireNotNull(target("/home/bot"))
        val unixSave = BotFolderSave(unix, unix.currentPath)
        assertNull(unix.disabledReason("/server/share"))
        assertTrue(unixSave.matchesScope(listOf("/Server/Share", "/Server/Other/Team", "/Server/New")))
        assertFalse(unixSave.matchesScope(listOf("\\\\Server\\Share", "/Server/Other/Team", "/Server/New")))
    }

    @Test
    fun normalizedWindowsFolderReceiptPreservesHostSpelling() {
        val state = folderState()
        val raw = requireNotNull(state.botSnapshot).copy(projectDirs = listOf("C:/Team/api", "//server/legacy"))
        val path = "\\\\server\\share"
        val windows = state.copy(botSnapshot = raw, sharedWorkspaceCurrentPath = path, listedWorkspacePath = path)
        val save = BotFolderSave(requireNotNull(windows.botFolderTarget(raw.runtimeId)), path)
        val applied = raw.copy(revision = 5, projectDirs = listOf("C:\\Team\\api", "\\\\server\\legacy\\", "\\\\server\\share\\"))
        val next = windows.copy(botFolderSave = save).finishBotFolderSave(save.id, "dev", "applied", applied)
        assertEquals(L10n.tr("已添加到此 Bot 的负责目录"), next.botFolderSave?.feedback)
        assertEquals(applied.projectDirs, next.botSnapshot?.projectDirs)
    }

    @Test
    fun folderReceiptIsRequestScopedAndCannotSwitchBotOrNavigate() {
        val state = folderState()
        val save = BotFolderSave(requireNotNull(state.botFolderTarget("orbis-bot:dev")), "/projects/lib")
        val pending = state.copy(botFolderSave = save)
        fun receipt(status: String, current: RemoteState = pending, selected: String = "dev", id: String = save.id): HostBotWireReduction {
            val msg = buildJsonObject {
                put("type", "host.bot.result"); put("requestId", id); put("status", status); put("message", "changed")
                putJsonObject("snapshot") {
                    put("botId", "dev"); put("enabled", true); put("revision", 5); put("name", "Development")
                    put("projectDirs", JsonArray(save.dirs.map(::JsonPrimitive)))
                }
            }
            return requireNotNull(reduceHostBotWireMessage(current, msg, "other-request", "failure", selected))
        }
        val newer = requireNotNull(state.botSnapshot).copy(revision = 6, projectDirs = listOf("/new"))
        val stale = receipt("applied", pending.copy(botSnapshot = newer)).nextState
        assertEquals(newer, stale.botSnapshot)
        assertNotEquals(L10n.tr("已添加到此 Bot 的负责目录"), stale.botFolderSave?.feedback)
        val applied = receipt("applied")
        assertEquals(save.dirs, applied.nextState.botSnapshot?.projectDirs)
        assertEquals("/projects", applied.nextState.sharedWorkspaceCurrentPath)
        assertEquals(L10n.tr("已添加到此 Bot 的负责目录"), applied.nextState.botFolderSave?.feedback)
        assertEquals("other-request", applied.nextPendingReqId)
        assertNull(applied.selectRuntimeId)
        assertEquals("changed", receipt("conflict").nextState.botFolderSave?.feedback)
        assertEquals("changed", receipt("error").nextState.botFolderSave?.feedback)
        assertSame(pending, receipt("applied", id = BOT_FOLDER_REQUEST_PREFIX + "old").nextState)
        val switched = pending.copy(botSnapshot = HostBotSnapshotUi())
        val late = receipt("applied", switched, "default")
        assertEquals("default", late.nextState.botSnapshot?.botId)
        assertEquals("default", late.nextSelectedBotId)
        assertEquals(save.dirs, late.nextState.botSnapshotsById["dev"]?.projectDirs)
        assertNull(late.selectRuntimeId)
        val rejected = pending.finishBotFolderSave(save.id, "dev", error = "denied")
        assertEquals("denied", rejected.botFolderSave?.feedback)
        assertEquals(state.botSnapshot, rejected.botSnapshot)
    }

    @Test
    fun workbenchHintPrioritizesPeopleNotDelegatedPermissions() {
        val permission = BotDispatchItemUi(
            id = "a", title = "check", repoPath = "/repo", cwd = "/repo", agentKind = "codex",
            status = "needs_you", pipelineGroupId = "g", pendingAction = BotPendingActionUi("p", "approval", "check"),
        )
        val group = BotCollabGroupUi("g", "pair", "review_loop", "needs_you")
        val other = permission.copy(id = "solo", pipelineGroupId = null, status = "running", pendingAction = null)
        val tasks = listOf(permission, permission.copy(id = "b"), other)
        val delegated = BotWorkbench(tasks, listOf(group), delegating = true)
        assertEquals(0, delegated.personalCount)
        assertEquals(2, delegated.hintCount)
        assertEquals(1, delegated.needsYouCount)
        assertEquals(2, delegated.groups.single().members.size)
        assertEquals(1, BotWorkbench(tasks, listOf(group)).hintCount)
        val ask = permission.copy(id = "ask", pendingAction = BotPendingActionUi("q", "worker_ask", "question"))
        assertEquals(1, BotWorkbench(tasks + ask, listOf(group), delegating = true).personalCount)
        assertTrue(permission.copy(pendingAction = null).needsPersonalDecision(true))
        assertTrue(permission.copy(origin = "watched").needsPersonalDecision(true))
        // Delegated reads must not hide or convert a persistent policy selection.
        val opt = BotPendingActionOptionUi("delegate_mcp_always", "委托 Bot 判断始终允许")
        assertTrue(permission.copy(pendingAction = permission.pendingAction!!.copy(options = listOf(opt))).needsPersonalDecision(true))
        assertEquals("select", botDockDecision("approval", opt.id))
        assertEquals(0, BotWorkbench(emptyList(), emptyList()).hintCount)
    }

    @Test
    fun workbenchLabelsOnlyRealCreationOrWatchTimesIncludingOlderDates() {
        val created = java.time.LocalDateTime.of(2024, 2, 3, 9, 7)
            .atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli()
        val label = requireNotNull(botWorkbenchTime(created))
        assertTrue(label.contains("2024") && label.endsWith("09:07"))
        assertNotEquals(label, botWorkbenchTime(created, watched = true))
        assertNull(botWorkbenchTime(0))
        assertNull(botWorkbenchTime(-1))
    }

    @Test
    fun incrementalWorkbenchKeepsSessionIdentityAndNeverOpensQueuedNodes() {
        fun task(id: String) = BotDispatchItemUi(id = id, title = "same", repoPath = "/repo", cwd = "/repo",
            agentKind = "codex", sessionId = "s-$id", status = "completed")
        val a = task("A")
        val b = task("B")
        assertEquals(listOf(a), BotWorkbench(listOf(a), emptyList()).items)
        val first = BotCollabNodeUi("dispatch:A", "A", "same", "implementer", "codex", "completed")
        val next = BotCollabNodeUi("dispatch:B", null, "same", "reviewer", "codex", "queued", dependsOn = listOf(first.nodeId))
        val group = BotCollabGroupUi("dispatch:A", "same", "graph", "running", nodes = listOf(first, next),
            edges = listOf(BotCollabEdgeUi(first.nodeId, next.nodeId, "depends_on")))
        val queued = BotWorkbench(listOf(a), listOf(group))
        assertTrue(queued.items.isEmpty() && queued.runningCount == 1 && queued.groups.single().group.edges.size == 1)
        assertTrue(next.isDispatchNode && next.originalItem(listOf(a)) == null)
        assertNull(next.copy(itemId = "B").originalItem(listOf(b, a)))
        val running = next.copy(itemId = "B", status = "running")
        val card = BotWorkbench(listOf(b, a), listOf(group.copy(nodes = listOf(first, running)))).groups.single()
        assertEquals(listOf("s-A", "s-B"), card.sequence.map { it.originalItem(card.members)?.sessionId })
        assertNull(running.originalItem(listOf(b, b)))
        assertNull(running.originalItem(listOf(b.copy(agentKind = "claude"))))
    }

    @Test
    fun workbenchGroupsAllRoundsButRetainsStandaloneWatchedAndOrphanItems() {
        fun task(id: String, status: String, group: String? = null) = BotDispatchItemUi(
            id = id, title = "same", repoPath = "/repo", cwd = "/repo", agentKind = "codex",
            status = status, pipelineGroupId = group,
        )
        val write = BotCollabNodeUi("write", "impl", "same", "implementer", "codex", "completed")
        val read = BotCollabNodeUi("read", "review", "same", "reviewer", "claude", "running", dependsOn = listOf("write"))
        val loop = BotCollabGroupUi("loop", "same", "review_loop", "running", nodes = listOf(read, write))
        val workers = listOf(task("impl", "completed"), task("review", "running", "loop"))
        val one = BotWorkbench(workers, listOf(loop))
        assertTrue(one.items.isEmpty())
        assertEquals(listOf(write, read), one.groups.single().sequence)
        assertEquals(1, one.runningCount)
        val race = BotCollabGroupUi("race", "same", "race", "needs_you")
        val draft = BotCollabGroupUi("draft", "same", "dag", "draft")
        val all = workers + listOf(
            task("old", "failed", "loop"), task("a", "needs_you", "race"), task("b", "needs_you", "race"),
            task("solo", "running"), task("watch", "running", "loop").copy(origin = "watched"),
            task("orphan", "failed", "truncated"),
        )
        val mixed = BotWorkbench(all, listOf(loop, race, draft, race))
        assertEquals(listOf("loop", "race", "draft"), mixed.groups.map { it.group.groupId })
        assertEquals(listOf("solo", "watch", "orphan"), mixed.items.map { it.id })
        assertEquals(listOf("impl", "review", "old"), mixed.groups.first().members.map { it.id })
        assertEquals(1, mixed.watchedCount)
        assertEquals(3, mixed.runningCount)
        assertEquals(2, mixed.needsYouCount)
        assertEquals("a", all.first { it.status == "needs_you" }.id)
        assertEquals(8, all.size)
        val stale = BotWorkbench(listOf(task("impl", "running", "missing"), task("review", "needs_you", "loop")), listOf(loop))
        assertEquals("impl", stale.items.single().id)
        assertEquals("needs_you", stale.groups.single().status)
        assertEquals(1, stale.needsYouCount)

        // A cancelled owner still absorbs old rounds and legacy links, never a watch or an orphan.
        val stopped = BotWorkbench(all + task("pending", "needs_you", "loop"), listOf(loop.copy(status = "cancelled"), race, draft))
        assertEquals(listOf("race", "draft"), stopped.groups.map { it.group.groupId })
        assertEquals(listOf("solo", "watch", "orphan"), stopped.items.map { it.id })
        assertEquals(listOf("a", "b", "solo", "watch", "orphan"), stopped.visibleItems.map { it.id })
        assertEquals(2, stopped.runningCount)
        assertEquals(2, stopped.personalCount)
        assertEquals(2, stopped.needsYouCount)
    }

    @Test fun decisionModeIsOptInAndCanBeRevoked() {
        val legacy = buildJsonObject { put("name", "test"); put("revision", 7); put("enabled", true); put("allowApprovalDelegation", true) }
        assertNull(parseHostBotSnapshot(legacy)!!.decisionMode)
        for (mode in listOf("smart", "full", "manual")) {
            assertEquals(mode, parseHostBotSnapshot(JsonObject(legacy + ("decisionMode" to JsonPrimitive(mode))))!!.decisionMode)
            val patch = buildHostBotConfigurePayload(19, 7, "d", decisionMode = mode, botId = "other")
            assertEquals(mode, patch["decisionMode"]?.jsonPrimitive?.content)
            assertEquals("other", patch["botId"]?.jsonPrimitive?.content)
            assertNull(patch["allowApprovalDelegation"])
        }
    }

    @Test
    fun negotiatesHostBotV2ParsesLiveWorkbenchAndKeepsWatchedSessionsNonInvasive() {
        val legacyHost = buildJsonObject {
            put("type", "device.ready")
            put("hostFeatures", buildJsonArray { add("device.features"); add("host.bot.v1") })
        }
        assertFalse(readyAdmitsHostBot(legacyHost))
        assertFalse("host.bot.v1" in requestedAgentFeatures(legacyHost))

        val unnegotiated = buildJsonObject {
            put("type", "device.ready")
            put("hostFeatures", buildJsonArray { add("device.features"); add("host.bot.v2") })
        }
        assertFalse(readyAdmitsHostBot(unnegotiated))
        assertTrue(HOST_FEATURE_BOT in requestedAgentFeatures(unnegotiated))

        val negotiated = buildJsonObject {
            put("type", "device.ready")
            put("hostFeatures", buildJsonArray { add("device.features"); add("host.bot.v2") })
            put("deviceFeatures", buildJsonArray { add("device.features"); add("host.bot.v2") })
        }
        assertTrue(readyAdmitsHostBot(negotiated))

        val snapJson = buildJsonObject {
            put("revision", 4)
            put("enabled", true)
            put("name", "Orbis Bot")
            put("homeDir", "/tmp/bot/home")
            put("sessionId", "s-bot")
            put("runtimeId", "rt-bot")
            put("status", "needs_you")
            put("soul", "# Soul")
            put("memory", "# Memory")
            put("modelLabel", "Claude Sonnet 4")
            put("modelReady", true)
            put("thinkingLevel", "high")
            put("runningCount", 2)
            put("needsYouCount", 1)
            put("managedRuntimeIds", buildJsonArray { add("rt-bot-old") })
            put("managedSessionIds", buildJsonArray { add("s-bot-old") })
            put("deskDigest", buildJsonObject {
                put("generatedAt", 2500L)
                put("gitReady", true)
                put("externalSessions", buildJsonArray {
                    add(buildJsonObject {
                        put("runtimeId", "rt-ext-1")
                        put("sessionId", "s-ext-1")
                        put("agentKind", "claude")
                        put("title", "本地重构任务")
                        put("cwd", "/repo/app")
                        put("status", "running")
                        put("watched", false)
                        put("updatedAt", 2400L)
                    })
                })
            })
            put("settledRecords", buildJsonArray {
                add(buildJsonObject {
                    put("id", "settled-1")
                    put("origin", "dispatched")
                    put("title", "补齐协议测试")
                    put("summary", "20 项单测通过")
                    put("settledAt", 2200L)
                    put("worktreeCleaned", true)
                })
            })
            put("items", buildJsonArray {
                add(buildJsonObject {
                    put("id", "item-1")
                    put("origin", "dispatched")
                    put("orchestrator", "gemini_mcp")
                    put("round", 2)
                    put("title", "修复登录跳转")
                    put("repoPath", "/repo/app")
                    put("cwd", "/repo/wt/item-1")
                    put("branch", "bot/fix-login")
                    put("agentKind", "codex")
                    put("sessionId", "s-worker-1")
                    put("runtimeId", "rt-worker-1")
                    put("status", "needs_you")
                    put("activityLog", buildJsonArray { add("已派发"); add("仅本次") })
                    put("diffAdditions", 18)
                    put("diffDeletions", 4)
                    put("pendingAction", buildJsonObject {
                        put("requestId", "act-1")
                        put("kind", "approval")
                        put("title", "允许执行数据库迁移")
                        put("prompt", "需要运行 migration 脚本")
                        put("commandPreview", "pnpm db:migrate")
                        put("options", buildJsonArray {
                            add(buildJsonObject { put("id", "approve"); put("label", "批准"); put("tone", "primary") })
                            add(buildJsonObject { put("id", "reject"); put("label", "拒绝"); put("tone", "danger") })
                        })
                    })
                    put("createdAt", 1000L)
                    put("updatedAt", 2000L)
                })
                add(buildJsonObject {
                    put("id", "item-watch-1")
                    put("origin", "watched")
                    put("title", "盯守终端构建")
                    put("repoPath", "/repo/app")
                    put("cwd", "/repo/app")
                    put("agentKind", "claude")
                    put("sessionId", "s-watched")
                    put("runtimeId", "rt-watched")
                    put("status", "running")
                    put("createdAt", 1200L)
                    put("updatedAt", 2100L)
                })
            })
        }
        val parsed = parseHostBotSnapshot(snapJson)
        assertNotNull(parsed)
        assertEquals(4, parsed!!.revision)
        assertEquals(listOf("已派发", "仅本次"), parsed.items.first().activityLog)
        assertEquals("gemini_mcp", parsed.items.first().orchestrator)
        assertTrue(parsed.items.first().isGeminiMcp)
        assertFalse(parsed.items.last().isGeminiMcp)
        assertTrue(parsed.items.last().activityLog.isEmpty())
        assertEquals("high", parsed.thinkingLevel)
        assertEquals("Claude Sonnet 4", parsed.modelLabel)
        assertEquals(1, parsed.deskDigest?.externalSessions?.size)
        assertEquals(1, parsed.settledRecords.size)
        assertEquals("act-1", parsed.items.first().pendingAction?.requestId)
        assertEquals("warning", botTabBadgeTone(parsed))
        assertTrue("rt-bot-old" in parsed.managedRuntimeIds)
        assertTrue("rt-worker-1" in parsed.managedRuntimeIds)
        assertFalse("rt-watched" in parsed.managedRuntimeIds)

        assertTrue(resolveEffectiveBotMode(OrbisAppMode.Bot, supportsHostBot = true, botSnapshot = parsed))
        assertFalse(resolveEffectiveBotMode(OrbisAppMode.Classic, supportsHostBot = true, botSnapshot = parsed))
        assertFalse(resolveEffectiveBotMode(OrbisAppMode.Bot, supportsHostBot = false, botSnapshot = parsed))
        assertTrue(resolveEffectiveBotMode(OrbisAppMode.Bot, supportsHostBot = false, botSnapshot = null, capabilitiesKnown = false))
        assertFalse(resolveEffectiveBotMode(OrbisAppMode.Bot, supportsHostBot = false, botSnapshot = null, capabilitiesKnown = true))

        assertEquals(
            BotChatPresentationPhase.ActiveChat,
            resolveBotChatPresentationPhase(hasReadyChat = true, hasActiveRuntime = true, connected = true, supportsHostBot = true, botSnapshot = parsed, botBusy = false, botError = null),
        )
        assertEquals(
            BotChatPresentationPhase.Loading,
            resolveBotChatPresentationPhase(hasReadyChat = false, hasActiveRuntime = true, connected = true, supportsHostBot = true, botSnapshot = parsed, botBusy = false, botError = null),
        )
        assertEquals(
            BotChatPresentationPhase.Loading,
            resolveBotChatPresentationPhase(hasReadyChat = false, hasActiveRuntime = false, connected = false, supportsHostBot = false, botSnapshot = null, botBusy = false, botError = null),
        )
        assertEquals(
            BotChatPresentationPhase.Loading,
            resolveBotChatPresentationPhase(hasReadyChat = false, hasActiveRuntime = false, connected = true, supportsHostBot = true, botSnapshot = null, botBusy = false, botError = null),
        )
        assertEquals(
            BotChatPresentationPhase.Loading,
            resolveBotChatPresentationPhase(hasReadyChat = false, hasActiveRuntime = false, connected = true, supportsHostBot = true, botSnapshot = parsed, botBusy = false, botError = null),
        )
        assertEquals(
            BotChatPresentationPhase.Error,
            resolveBotChatPresentationPhase(hasReadyChat = false, hasActiveRuntime = false, connected = true, supportsHostBot = true, botSnapshot = parsed, botBusy = false, botError = "wake failed"),
        )
        val freshEmptySnap = HostBotSnapshotUi(
            revision = 1, enabled = true, name = "Orbis Bot", availableAgents = listOf("pi"),
            homeDir = "/tmp", worktreeRoot = null, sessionId = null, runtimeId = null,
            status = "idle", soul = "", memory = "", runningCount = 0, needsYouCount = 0, items = emptyList(),
        )
        assertEquals(
            BotChatPresentationPhase.ColdEmpty,
            resolveBotChatPresentationPhase(hasReadyChat = false, hasActiveRuntime = false, connected = true, supportsHostBot = true, botSnapshot = freshEmptySnap, botBusy = false, botError = null),
        )

        val rtBot = RuntimeSummary(runtimeId = "rt-bot", name = "Bot", cwd = "/tmp/bot/home", status = "idle", sessionId = "s-bot", agentKind = "pi")
        val rtWorker = RuntimeSummary(runtimeId = "rt-worker-1", name = "Worker", cwd = "/repo/wt/item-1", status = "running", sessionId = "s-worker-1", agentKind = "codex")
        val rtWatched = RuntimeSummary(runtimeId = "rt-watched", name = "Watched", cwd = "/repo/app", status = "running", sessionId = "s-watched", agentKind = "claude")
        val rtUser = RuntimeSummary(runtimeId = "rt-user", name = "User", cwd = "/repo/app", status = "idle", sessionId = "s-user", agentKind = "claude")

        assertTrue(isBotMainRuntime(rtBot, parsed))
        assertFalse(isBotMainRuntime(rtWorker, parsed))
        assertTrue(isBotOwnedRuntime(rtBot, parsed))
        assertTrue(isBotOwnedRuntime(rtWorker, parsed))
        // Non-invasive watch contract: watched external sessions remain visible user-owned sessions in Classic mode!
        assertFalse(isBotOwnedRuntime(rtWatched, parsed))
        assertFalse(isBotOwnedRuntime(rtUser, parsed))

        assertTrue(isBotOwnedSession("s-bot", "/tmp/bot/home", parsed))
        assertTrue(isBotOwnedSession("codex-history:s-worker-1", "/repo/wt/item-1", parsed))
        assertFalse(isBotOwnedSession("s-watched", "/repo/app", parsed))
        assertFalse(isBotOwnedSession("s-user", "/repo/app", parsed))

        val disabledSnap = parsed.copy(enabled = false)
        val taggedMcpWorker = rtWorker.copy(botRole = "worker")
        assertFalse(isBotOwnedRuntime(taggedMcpWorker, disabledSnap))
        assertFalse(isBotOwnedSession("codex-history:s-worker-1", "/repo/wt/item-1", disabledSnap))
        assertTrue(isBotOwnedRuntime(rtBot, disabledSnap))

        val state = RemoteState(
            deviceId = "dev-1",
            connection = RelayConnection.ONLINE,
            botSnapshot = parsed,
            runtimes = mapOf("rt-bot" to rtBot, "rt-worker-1" to rtWorker, "rt-watched" to rtWatched, "rt-user" to rtUser),
            homeSnapshot = listOf(
                HomeRuntimeCard(rtBot, "Bot", false),
                HomeRuntimeCard(rtWorker, "Worker", true),
                HomeRuntimeCard(rtWatched, "Watched", true),
                HomeRuntimeCard(rtUser, "User", false),
            ),
        )
        assertEquals(listOf("rt-watched", "rt-user"), state.homeCards.map { it.runtime.runtimeId })
        val restorer = LastSessionRestorer()
        assertNull(restorer.next(state, LastSession("dev-1", "rt-bot", "s-bot")))

        val watchReq = buildHostBotWatchPayload(19, "req-w", "rt-ext-1", true)
        assertEquals("host.bot.watch", watchReq["type"]?.jsonPrimitive?.content)
        assertEquals(true, watchReq["watch"]?.jsonPrimitive?.booleanOrNull)

        val respondReq = buildHostBotRespondPayload(19, "req-r", "item-1", "act-1", "approve", "approve")
        assertEquals("host.bot.respond", respondReq["type"]?.jsonPrimitive?.content)
        assertEquals("approve", respondReq["decision"]?.jsonPrimitive?.content)

        val controlReq = buildHostBotControlPayload(19, "req-c", "settle_item", itemId = "item-watch-1")
        assertEquals("host.bot.control", controlReq["type"]?.jsonPrimitive?.content)
        assertEquals("settle_item", controlReq["action"]?.jsonPrimitive?.content)
    }

    @Test
    fun botTabSelectionConvergesToBotMainRuntimeWithoutClobberingWorkerOverlays() {
        val explicitToOnlineBot = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = true,
            activeBotRuntimeId = "rt-bot",
            selectedRuntimeId = "rt-user",
            selectedOfflineSessionId = "offline-1",
            viewingBotWorkerOverlay = false,
            hasBlockingOverlay = false,
        )
        assertTrue(explicitToOnlineBot.applyRuntimeSelection)
        assertEquals("rt-bot", explicitToOnlineBot.selectRuntimeId)
        assertTrue(explicitToOnlineBot.clearOfflineSession)

        val explicitToColdBot = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = true,
            activeBotRuntimeId = null,
            selectedRuntimeId = "rt-user",
            selectedOfflineSessionId = null,
            viewingBotWorkerOverlay = false,
            hasBlockingOverlay = false,
        )
        assertTrue(explicitToColdBot.applyRuntimeSelection)
        assertNull(explicitToColdBot.selectRuntimeId)

        val workerLiveOverlay = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = false,
            activeBotRuntimeId = "rt-bot",
            selectedRuntimeId = "rt-worker-1",
            selectedOfflineSessionId = null,
            viewingBotWorkerOverlay = true,
            hasBlockingOverlay = false,
        )
        assertFalse(workerLiveOverlay.applyRuntimeSelection)

        // Blocking overlays (e.g. Normal Sessions overlay clearing selectedRuntimeId to null for new-session draft
        // or returnFromChatOverlay) must never trigger underlay snap-back to activeBotRuntimeId.
        val blockingSessionsOverlay = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = false,
            activeBotRuntimeId = "orbis-bot",
            selectedRuntimeId = null,
            selectedOfflineSessionId = null,
            viewingBotWorkerOverlay = false,
            hasBlockingOverlay = true,
        )
        assertFalse(blockingSessionsOverlay.applyRuntimeSelection)
        assertFalse(blockingSessionsOverlay.clearOfflineSession)

        // Closing the blocking overlay cleanly restores activeBotRuntimeId once.
        val overlayClosed = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = false,
            activeBotRuntimeId = "orbis-bot",
            selectedRuntimeId = null,
            selectedOfflineSessionId = null,
            viewingBotWorkerOverlay = false,
            hasBlockingOverlay = false,
        )
        assertTrue(overlayClosed.applyRuntimeSelection)
        assertEquals("orbis-bot", overlayClosed.selectRuntimeId)

        // Offline worker/external session activation retains viewingBotWorkerOverlay while sessionActivateRequests /
        // activatedSessionToOpen are in flight even before selectedRuntimeId leaves activeBotRuntimeId.
        assertTrue(
            shouldRetainBotWorkerOverlay(
                viewingBotWorkerOverlay = true,
                isBotTab = true,
                activeBotRuntimeId = "orbis-bot",
                selectedRuntimeId = "orbis-bot",
                selectedOfflineSessionId = null,
                hasPendingSessionActivation = true,
            )
        )
        assertFalse(
            shouldRetainBotWorkerOverlay(
                viewingBotWorkerOverlay = true,
                isBotTab = true,
                activeBotRuntimeId = "orbis-bot",
                selectedRuntimeId = "orbis-bot",
                selectedOfflineSessionId = null,
                hasPendingSessionActivation = false,
            )
        )
        assertTrue(
            shouldRetainBotWorkerOverlay(
                viewingBotWorkerOverlay = true,
                isBotTab = true,
                activeBotRuntimeId = "orbis-bot",
                selectedRuntimeId = "codex:worker-1",
                selectedOfflineSessionId = null,
                hasPendingSessionActivation = false,
            )
        )
    }

    @Test
    fun botAutoWakeKeyResetsAcrossDisconnectsSoHostRestartWakesAgain() {
        val (k1, wake1) = nextBotAutoWokenSessionKey(
            currentKey = null,
            e2eReady = true,
            enabled = true,
            sessionId = "s-bot",
            activeBotRuntimeId = null,
            botBusy = false,
        )
        assertEquals("s-bot", k1)
        assertTrue(wake1)

        val (kDisconnected, wakeDisconnected) = nextBotAutoWokenSessionKey(
            currentKey = k1,
            e2eReady = false,
            enabled = true,
            sessionId = "s-bot",
            activeBotRuntimeId = null,
            botBusy = false,
        )
        assertNull(kDisconnected)
        assertFalse(wakeDisconnected)

        val (kReconnected, wakeReconnected) = nextBotAutoWokenSessionKey(
            currentKey = kDisconnected,
            e2eReady = true,
            enabled = true,
            sessionId = "s-bot",
            activeBotRuntimeId = null,
            botBusy = false,
        )
        assertEquals("s-bot", kReconnected)
        assertTrue(wakeReconnected)
    }

    @Test
    fun acceptsAndReducesHostBotWireEnvelopesWithoutProtocolVersion() {
        val botRt = RuntimeSummary(
            runtimeId = "bot-core:main",
            name = "Orbis Bot",
            cwd = "/Users/test/.orbis/bot/home",
            status = "idle",
            sessionId = "bot-session-main",
            agentKind = "pi",
        )
        val userRt = RuntimeSummary(
            runtimeId = "claude:user-1",
            name = "App",
            cwd = "/Users/test/app",
            status = "idle",
            sessionId = "user-1",
            agentKind = "claude",
        )
        val initial = RemoteState(
            deviceId = "dev-1",
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            supportsHostBot = true,
            botBusy = true,
            runtimes = mapOf(botRt.runtimeId to botRt, userRt.runtimeId to userRt),
            homeSnapshot = listOf(HomeRuntimeCard(botRt, "Orbis Bot", false), HomeRuntimeCard(userRt, "App", false)),
        )

        val resultWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.result",
              "requestId": "host-bot:open-1",
              "status": "applied",
              "activated": {
                "sessionId": "bot-session-main",
                "runtimeId": "bot-core:main"
              },
              "snapshot": {
                "revision": 10,
                "enabled": true,
                "name": "Orbis Bot",
                "homeDir": "/Users/test/.orbis/bot/home",
                "sessionId": "bot-session-main",
                "runtimeId": "bot-core:main",
                "status": "idle",
                "soul": "# Soul",
                "memory": "",
                "runningCount": 0,
                "needsYouCount": 0,
                "items": [],
                "managedRuntimeIds": ["bot-core:main"],
                "managedSessionIds": ["bot-session-main"]
              }
            }
            """.trimIndent()
        ).jsonObject

        val resultReduced = reduceHostBotWireMessage(
            initial.copy(runtimes = mapOf(userRt.runtimeId to userRt)),
            resultWire,
            "host-bot:open-1",
            "唤醒失败",
        )
        assertNotNull(resultReduced)
        assertFalse(resultReduced!!.nextState.botBusy)
        assertNull(resultReduced.nextPendingReqId)
        assertEquals("bot-core:main", resultReduced.selectRuntimeId)
        assertTrue("bot-core:main" in resultReduced.nextState.runtimes)
    }

    @Test
    fun switchingToUnwokenSecondaryBotDeselectsOldBotWithoutOpeningRegularChatOverlay() {
        val defaultBotRt = RuntimeSummary(
            runtimeId = "pi:default-bot-rt",
            name = "Orbis Bot",
            cwd = "/Users/test/.orbis/bot/home",
            status = "idle",
            sessionId = "pi-sess-default",
            agentKind = "pi",
        )
        val userRt = RuntimeSummary(
            runtimeId = "codex:user-1",
            name = "User Repo",
            cwd = "/Users/test/repo",
            status = "running",
            sessionId = "codex-sess-1",
            agentKind = "codex",
        )
        val defaultSnap = HostBotSnapshotUi(
            botId = "default",
            name = "Orbis Bot",
            enabled = true,
            homeDir = "/Users/test/.orbis/bot/home",
            runtimeId = "pi:default-bot-rt",
            sessionId = "pi-sess-default",
            managedRuntimeIds = setOf("pi:default-bot-rt"),
            managedSessionIds = setOf("pi-sess-default"),
            bots = listOf(
                BotSummaryUi(id = "default", name = "Orbis Bot", runtimeId = "pi:default-bot-rt", sessionId = "pi-sess-default", homeDir = "/Users/test/.orbis/bot/home", isDefault = true),
                BotSummaryUi(id = "reviewer", name = "审查助手", runtimeId = "orbis-bot:reviewer", sessionId = null, homeDir = "/Users/test/.orbis/bots/reviewer/home", isDefault = false),
            ),
        )
        val currentState = RemoteState(
            selectedRuntimeId = "pi:default-bot-rt",
            runtimes = mapOf(defaultBotRt.runtimeId to defaultBotRt, userRt.runtimeId to userRt),
            botSnapshot = defaultSnap,
        )

        val reviewerSnapshotWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "requestId": "req-read-reviewer",
              "snapshot": {
                "botId": "reviewer",
                "isDefault": false,
                "revision": 2,
                "enabled": true,
                "name": "审查助手",
                "homeDir": "/Users/test/.orbis/bots/reviewer/home",
                "sessionId": null,
                "runtimeId": null,
                "status": "idle",
                "soul": "# Reviewer",
                "memory": "",
                "runningCount": 0,
                "needsYouCount": 0,
                "items": [],
                "managedRuntimeIds": ["pi:default-bot-rt"],
                "managedSessionIds": ["pi-sess-default"],
                "bots": [
                  { "id": "default", "name": "Orbis Bot", "runtimeId": "pi:default-bot-rt", "sessionId": "pi-sess-default", "homeDir": "/Users/test/.orbis/bot/home", "isDefault": true },
                  { "id": "reviewer", "name": "审查助手", "runtimeId": "orbis-bot:reviewer", "sessionId": null, "homeDir": "/Users/test/.orbis/bots/reviewer/home", "isDefault": false }
                ]
              }
            }
            """.trimIndent()
        ).jsonObject

        val reduced = reduceHostBotWireMessage(currentState, reviewerSnapshotWire, null, "唤醒失败", "reviewer")
        assertNotNull(reduced)
        assertFalse("Enabled warming bot must stay in ChatScreen without deselecting to cold shell", reduced!!.deselectOldBot)
        assertEquals("orbis-bot:reviewer", reduced.selectRuntimeId)
        assertTrue("orbis-bot:reviewer" in reduced.nextState.runtimes)
        assertEquals("reviewer", reduced.nextSelectedBotId)
        val nextSnap = reduced.nextState.botSnapshot!!
        assertEquals("reviewer", nextSnap.botId)

        // Disabled secondary bot still deselects old bot runtime cleanly without opening regular chat overlay
        val disabledReviewerWire = Json.parseToJsonElement(
            reviewerSnapshotWire.toString().replace("\"enabled\":true", "\"enabled\":false")
        ).jsonObject
        val disabledReduced = reduceHostBotWireMessage(currentState, disabledReviewerWire, null, "唤醒失败", "reviewer")!!
        assertTrue("Disabled bot must deselect old bot runtime", disabledReduced.deselectOldBot)

        // Even before selectedRuntimeId updates, defaultBotRt is STILL recognized as bot-owned and NEVER opens regular chat overlay!
        assertTrue(isAnyBotMainRuntime(defaultBotRt, nextSnap))
        assertTrue(isBotOwnedRuntime(defaultBotRt, nextSnap))
        assertFalse(isBotOwnedRuntime(userRt, nextSnap))
        assertFalse(
            shouldPresentChatOverlay(
                selectedRuntimeId = "pi:default-bot-rt",
                isEmbeddedBotChat = false,
                activeBotRuntimeId = "orbis-bot:reviewer",
                runtimes = reduced.nextState.runtimes,
                botSnapshot = nextSnap,
            )
        )

        // Unsolicited push broadcast from default bot MUST NOT hijack selected reviewer bot!
        val unsolicitedDefaultPush = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "snapshot": {
                "botId": "default",
                "isDefault": true,
                "revision": 99,
                "enabled": true,
                "name": "Orbis Bot",
                "homeDir": "/Users/test/.orbis/bot/home",
                "sessionId": "pi-sess-default",
                "runtimeId": "pi:default-bot-rt",
                "status": "running",
                "soul": "# Main",
                "memory": "",
                "runningCount": 1,
                "needsYouCount": 0,
                "items": [],
                "managedRuntimeIds": ["pi:default-bot-rt"],
                "managedSessionIds": ["pi-sess-default"],
                "bots": [
                  { "id": "default", "name": "Orbis Bot", "status": "running", "runningCount": 1, "runtimeId": "pi:default-bot-rt", "sessionId": "pi-sess-default", "homeDir": "/Users/test/.orbis/bot/home", "isDefault": true },
                  { "id": "reviewer", "name": "审查助手", "status": "idle", "runningCount": 0, "runtimeId": "orbis-bot:reviewer", "sessionId": null, "homeDir": "/Users/test/.orbis/bots/reviewer/home", "isDefault": false }
                ]
              }
            }
            """.trimIndent()
        ).jsonObject
        val afterPush = reduceHostBotWireMessage(reduced.nextState.copy(selectedRuntimeId = null), unsolicitedDefaultPush, null, "唤醒失败", "reviewer")
        assertNotNull(afterPush)
        assertEquals("reviewer", afterPush!!.nextState.botSnapshot?.botId)
        assertEquals(1, afterPush.nextState.botSnapshot?.bots?.first { it.id == "default" }?.runningCount)
    }

    @Test
    fun sourceTaggedBotRoleIsolatesOnFrameZeroAndPassiveSnapshotNeverHijacksNullSelection() {
        assertEquals(OrbisAppMode.Classic, OrbisAppMode.DEFAULT)
        assertEquals(OrbisAppMode.Classic, OrbisAppModeState.current)
        assertEquals(OrbisAppMode.Classic, OrbisAppMode.fromRaw(null))
        assertEquals(OrbisAppMode.Classic, OrbisAppMode.fromRaw(""))
        assertEquals(OrbisAppMode.Bot, OrbisAppMode.fromRaw("bot"))
        assertFalse(resolveEffectiveBotMode(OrbisAppMode.DEFAULT, supportsHostBot = true, botSnapshot = null))
        assertTrue(resolveEffectiveBotMode(OrbisAppMode.Bot, supportsHostBot = true, botSnapshot = null))

        // Frame-0 runtime.online before any host.bot.snapshot arrives: botRole isolates immediately
        val foremanFrame0 = RuntimeSummary(
            runtimeId = "orbis-bot",
            botRole = "foreman",
            name = "Orbis Bot",
            cwd = "/Users/test/.orbis/bots/default",
            status = "idle",
            sessionId = "orbis-bot",
            agentKind = "pi",
        )
        val workerFrame0 = RuntimeSummary(
            runtimeId = "codex:worker-99",
            botRole = "worker",
            name = "Worker",
            cwd = "/Users/test/repo-wt",
            status = "running",
            sessionId = "sess-worker-99",
            agentKind = "codex",
        )
        val userSameDir = RuntimeSummary(
            runtimeId = "claude:user-in-dir",
            name = "User Session",
            cwd = "/Users/test/.orbis/bots/default/sub",
            status = "idle",
            sessionId = "sess-user-1",
            agentKind = "claude",
        )
        assertTrue(isBotOwnedRuntime(foremanFrame0, null))
        assertTrue(isBotOwnedRuntime(workerFrame0, null))
        assertFalse(isBotOwnedRuntime(userSameDir, null))

        // Passive host.bot.snapshot when user is on HomeTab.Chat (selectedRuntimeId == null) must NOT hijack selectedRuntimeId
        val homeState = RemoteState(
            selectedRuntimeId = null,
            runtimes = mapOf(foremanFrame0.runtimeId to foremanFrame0, userSameDir.runtimeId to userSameDir),
        )
        val passiveSnapshot = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "snapshot": {
                "revision": 1,
                "enabled": true,
                "name": "Orbis Bot",
                "homeDir": "/Users/test/.orbis/bots/default",
                "sessionId": "orbis-bot",
                "runtimeId": "orbis-bot",
                "status": "idle",
                "soul": "",
                "memory": "",
                "runningCount": 0,
                "needsYouCount": 0,
                "items": []
              }
            }
            """.trimIndent()
        ).jsonObject
        val reduced = reduceHostBotWireMessage(homeState, passiveSnapshot, null, "唤醒失败")
        assertNotNull(reduced)
        assertNull("Passive snapshot must not hijack null selectedRuntimeId", reduced!!.selectRuntimeId)
    }

    @Test
    fun parsesAndSerializesBotDispatchPool() {
        val ready = Json.parseToJsonElement(
            """
            {
              "dshDesktop": null,
              "hostFeatures": ["device.features", "host.bot.v2", "host.bot.dispatch-pool.v1"],
              "deviceFeatures": ["host.bot.v2", "host.bot.dispatch-pool.v1"]
            }
            """.trimIndent()
        ).jsonObject
        assertTrue(HOST_FEATURE_BOT_DISPATCH_POOL in deviceAgentFeatures(ready))
        assertTrue(readyAdmitsHostBotDispatchPool(ready))
        assertTrue(requestedAgentFeatures(ready).isEmpty())

        val raw = Json.parseToJsonElement(
            """
            {
              "revision": 4,
              "enabled": true,
              "name": "bot",
              "homeDir": "/tmp",
              "status": "idle",
              "items": [],
              "dispatchPool": {
                "config": {
                  "enabledAgents": ["claude", "codex"],
                  "allowedModels": { "codex": ["gpt-5.4"] },
                  "defaultWorker": { "agentKind": "codex", "model": "gpt-5.4" }
                },
                "agents": [
                  {
                    "agentKind": "claude",
                    "enabled": true,
                    "nativeReadOnlySandbox": false,
                    "livePermissionChange": true,
                    "liveModelChange": true,
                    "models": [
                      { "id": "claude-sonnet-4-6", "label": "Sonnet 4.6", "family": "anthropic", "thinkingLevels": ["medium", "high"] }
                    ]
                  },
                  {
                    "agentKind": "codex",
                    "enabled": true,
                    "nativeReadOnlySandbox": true,
                    "livePermissionChange": true,
                    "liveModelChange": true,
                    "models": [
                      { "id": "gpt-5.4", "label": "GPT-5.4", "family": "openai" }
                    ]
                  }
                ]
              }
            }
            """.trimIndent()
        ).jsonObject
        val snap = parseHostBotSnapshot(raw)!!
        assertEquals(listOf("claude", "codex"), snap.dispatchPool?.config?.enabledAgents)
        assertEquals(listOf("gpt-5.4"), snap.dispatchPool?.config?.allowedModels?.get("codex"))
        assertEquals("codex", snap.dispatchPool?.config?.defaultWorker?.agentKind)
        assertEquals(2, snap.dispatchPool?.agents?.size)
        assertEquals(true, snap.dispatchPool?.agents?.last()?.nativeReadOnlySandbox)

        val payload = buildHostBotConfigurePayload(
            v = 1,
            rev = 4,
            reqId = "pool-cfg",
            dispatchPool = BotDispatchPoolConfigUi(
                enabledAgents = listOf("claude"),
                allowedModels = null,
                defaultWorker = null,
            ),
        )
        val poolWire = payload["dispatchPool"]?.jsonObject!!
        assertEquals(JsonArray(listOf(JsonPrimitive("claude"))), poolWire["enabledAgents"])
        assertEquals(kotlinx.serialization.json.JsonNull, poolWire["allowedModels"])
        assertEquals(kotlinx.serialization.json.JsonNull, poolWire["defaultWorker"])

        // Legacy Host without host.bot.dispatch-pool.v1 does not re-request features infinitely
        val legacyReady = Json.parseToJsonElement(
            """
            {
              "dshDesktop": null,
              "hostFeatures": ["device.features", "host.bot.v2"],
              "deviceFeatures": ["host.bot.v2"]
            }
            """.trimIndent()
        ).jsonObject
        assertTrue(requestedAgentFeatures(legacyReady).isEmpty())

        // Empty model allowlist ("未开放模型") round-trip
        val emptyModelsPayload = buildHostBotConfigurePayload(
            v = 1,
            rev = 4,
            reqId = "pool-empty-models",
            dispatchPool = BotDispatchPoolConfigUi(
                enabledAgents = listOf("codex"),
                allowedModels = mapOf("codex" to emptyList()),
                defaultWorker = null,
            ),
        )
        val emptyAllowedWire = emptyModelsPayload["dispatchPool"]?.jsonObject?.get("allowedModels")?.jsonObject
        assertEquals(JsonArray(emptyList()), emptyAllowedWire?.get("codex"))

        // H7: refresh_dispatch_pool result updates snapshot during in-flight save without touching botResultSequence/botError/pendingReqId
        val savingState = RemoteState(
            botSnapshot = snap.copy(dispatchPool = snap.dispatchPool?.copy(agents = listOf(BotDispatchPoolCatalogAgentUi("codex", true)))),
            botBusy = true,
            botError = "existing-error",
            botResultSequence = 5,
        )
        val refreshReply = buildJsonObject {
            put("type", "host.bot.result")
            put("requestId", "${BOT_POOL_REFRESH_PREFIX}r1")
            put("status", "applied")
            put("snapshot", raw)
        }
        val reducedRefresh = reduceHostBotWireMessage(savingState, refreshReply, "host-bot:in-flight-save", "唤醒失败")!!
        assertEquals("host-bot:in-flight-save", reducedRefresh.nextPendingReqId)
        assertEquals(true, reducedRefresh.nextState.botBusy)
        assertEquals("existing-error", reducedRefresh.nextState.botError)
        assertEquals(5, reducedRefresh.nextState.botResultSequence)
        assertEquals(2, reducedRefresh.nextState.botSnapshot?.dispatchPool?.agents?.size)
    }

    @Test
    fun workerPermissionsAreOptionalOpaqueAndExplicitlyResettable() {
        val raw = Json.parseToJsonElement("""{"revision":1,"enabled":true,"name":"bot","homeDir":"/tmp","status":"idle","items":[]}""").jsonObject
        assertTrue(parseHostBotSnapshot(raw)!!.codexWorkerPermissionSettings.isEmpty())
        val settings = Json.parseToJsonElement("""[{"id":"sandbox","label":"Files","currentValue":"saved","options":[{"value":"saved","label":"Saved"},{"value":"","label":"Default"}]}]""")
        val snap = parseHostBotSnapshot(JsonObject(raw + ("codexWorkerPermissionSettings" to settings)))!!
        assertEquals(mapOf("sandbox" to "saved"), snap.codexWorkerPermissions)
        fun patch(values: Map<String, String>?) = buildHostBotConfigurePayload(1, 1, "worker", codexWorkerPermissions = values)["codexWorkerPermissions"]
        assertNull(patch(null))
        assertEquals(buildJsonObject {}, patch(mapOf("sandbox" to "")))
        assertEquals(buildJsonObject { put("sandbox", "dangerFullAccess") }, patch(mapOf("sandbox" to "dangerFullAccess", "approvals" to "")))
        assertEquals(buildJsonObject { put("sandbox", "readOnly") }, patch(mapOf("sandbox" to "readOnly")))
        assertEquals(buildJsonObject { put("sandbox", "saved") }, patch(mapOf("sandbox" to "saved", "network" to "")))
    }

    @Test
    fun parsesPiCoreAvailableModelsAndSerializesAutoFollowModelResetAsNull() {
        val snapWire = Json.parseToJsonElement(
            """
            {
              "revision": 7,
              "enabled": true,
              "name": "Orbis Bot",
              "homeDir": "/Users/test/.orbis/bots/default",
              "status": "idle",
              "soul": "",
              "memory": "",
              "runningCount": 0,
              "needsYouCount": 0,
              "items": [],
              "modelId": "linkbus/gpt-6-astra",
              "modelLabel": "GPT-6 Astra",
              "modelReady": true,
              "availableModels": [
                {
                  "id": "linkbus/gpt-6-astra",
                  "provider": "linkbus",
                  "providerLabel": "Pi · LinkBus",
                  "modelId": "gpt-6-astra",
                  "label": "GPT-6 Astra"
                },
                {
                  "id": "orbis-claude/claude-sonnet-4-6",
                  "provider": "orbis-claude",
                  "providerLabel": "Claude · LinkBus Relay",
                  "modelId": "claude-sonnet-4-6",
                  "label": "claude-sonnet-4-6"
                }
              ]
            }
            """.trimIndent()
        ).jsonObject

        val parsed = parseHostBotSnapshot(snapWire)
        assertNotNull(parsed)
        assertEquals("linkbus/gpt-6-astra", parsed!!.modelId)
        assertEquals(2, parsed.availableModels.size)
        assertEquals("Pi · LinkBus", parsed.availableModels[0].providerLabel)
        assertEquals("GPT-6 Astra", parsed.availableModels[0].label)

        val pinPayload = buildHostBotConfigurePayload(
            v = 19,
            rev = 7,
            reqId = "cfg-pin",
            modelId = "orbis-claude/claude-sonnet-4-6",
            thinkingLevel = "high",
        )
        assertEquals("orbis-claude/claude-sonnet-4-6", pinPayload["modelId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("high", pinPayload["thinkingLevel"]?.jsonPrimitive?.contentOrNull)

        val autoResetPayload = buildHostBotConfigurePayload(
            v = 19,
            rev = 8,
            reqId = "cfg-auto",
            modelId = BOT_MODEL_AUTO_SENTINEL,
        )
        assertTrue("Auto sentinel must serialize as JSON null", autoResetPayload["modelId"] is JsonNull)
    }

    @Test
    fun resolveBotChatIdentity_usesCeramicBotAvatarAndNameInsteadOfPi() {
        val snap = parseHostBotSnapshot(
            Json.parseToJsonElement(
                """
                {
                  "enabled": true,
                  "revision": 3,
                  "name": "小柴总管",
                  "avatarId": "rocket",
                  "status": "idle",
                  "runtimeId": "orbis-bot",
                  "sessionId": "orbis-bot",
                  "homeDir": "/tmp/bot",
                  "bots": [
                    {
                      "id": "default",
                      "name": "小柴总管",
                      "avatarId": "rocket",
                      "enabled": true,
                      "status": "idle",
                      "runtimeId": "orbis-bot",
                      "sessionId": "orbis-bot",
                      "homeDir": "/tmp/bot"
                    },
                    {
                      "id": "reviewer",
                      "name": "猫头鹰审校",
                      "avatarId": "pixel",
                      "enabled": true,
                      "status": "idle",
                      "runtimeId": "orbis-bot:reviewer",
                      "sessionId": "orbis-bot:reviewer",
                      "homeDir": "/tmp/bots/reviewer"
                    }
                  ]
                }
                """.trimIndent()
            ).jsonObject
        )
        assertNotNull(snap)

        val defaultRt = RuntimeSummary(
            runtimeId = "orbis-bot",
            name = "pi",
            status = "idle",
            cwd = "/tmp/bot",
            sessionId = "orbis-bot",
            agentKind = "pi",
            botRole = "foreman",
        )
        val defaultIdentity = resolveBotChatIdentity(runtimeId = "orbis-bot", runtime = defaultRt, snap = snap)
        assertEquals(BotChatIdentity(name = "小柴总管", avatarId = "rocket"), defaultIdentity)

        val reviewerRt = defaultRt.copy(runtimeId = "orbis-bot:reviewer", sessionId = "orbis-bot:reviewer")
        val reviewerIdentity = resolveBotChatIdentity(runtimeId = "orbis-bot:reviewer", runtime = reviewerRt, snap = snap)
        assertEquals(BotChatIdentity(name = "猫头鹰审校", avatarId = "pixel"), reviewerIdentity)

        val userPiRt = RuntimeSummary(
            runtimeId = "pi-user-1",
            name = "pi",
            status = "idle",
            cwd = "/Users/dev/project",
            sessionId = "sess-user-pi",
            agentKind = "pi",
            botRole = "user",
        )
        assertEquals(null, resolveBotChatIdentity(runtimeId = "pi-user-1", runtime = userPiRt, snap = snap))
    }

    @Test
    fun optimisticBotSelection_switchesSynchronouslyWithoutFlashAndIgnoresStaleSnapshots() {
        val initialWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "requestId": "read-default",
              "snapshot": {
                "enabled": true,
                "revision": 4,
                "botId": "default",
                "name": "主总管",
                "avatarId": "mochi",
                "status": "idle",
                "runtimeId": "orbis-bot",
                "sessionId": "orbis-bot",
                "homeDir": "/tmp/bot",
                "bots": [
                  {
                    "id": "default",
                    "name": "主总管",
                    "avatarId": "mochi",
                    "enabled": true,
                    "status": "idle",
                    "runtimeId": "orbis-bot",
                    "sessionId": "orbis-bot",
                    "homeDir": "/tmp/bot"
                  },
                  {
                    "id": "reviewer",
                    "name": "审校专员",
                    "avatarId": "pixel",
                    "enabled": true,
                    "status": "running",
                    "runtimeId": "orbis-bot:reviewer",
                    "sessionId": "orbis-bot:reviewer",
                    "homeDir": "/tmp/bots/reviewer"
                  }
                ]
              }
            }
            """.trimIndent()
        ).jsonObject

        val step1 = reduceHostBotWireMessage(RemoteState(selectedRuntimeId = "orbis-bot"), initialWire, null, "err", "default")!!
        assertEquals("orbis-bot", step1.nextState.botSnapshot?.runtimeId)
        assertTrue("Provisional default runtime should exist", "orbis-bot" in step1.nextState.runtimes)

        // User taps reviewer chip -> 0ms optimistic projection updates botSnapshot + provisional runtime together!
        val projected = projectOptimisticBotSelection(step1.nextState, "reviewer")
        assertEquals("orbis-bot:reviewer", projected.targetRuntimeId)
        assertEquals("reviewer", projected.nextState.botSnapshot?.botId)
        assertEquals("审校专员", projected.nextState.botSnapshot?.name)
        assertEquals("pixel", projected.nextState.botSnapshot?.avatarId)
        assertTrue("Provisional reviewer runtime injected immediately", "orbis-bot:reviewer" in projected.nextState.runtimes)

        val stateViewingReviewer = projected.nextState.copy(selectedRuntimeId = projected.targetRuntimeId)

        // Out-of-order / background-prefetch snapshot for 'default' arrives with a non-null requestId:
        // must cache 'default' WITHOUT snapping UI back to 'default'!
        val staleDefaultWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "requestId": "prefetch-default",
              "snapshot": {
                "enabled": true,
                "revision": 5,
                "botId": "default",
                "name": "主总管",
                "avatarId": "mochi",
                "status": "idle",
                "runtimeId": "orbis-bot",
                "sessionId": "orbis-bot",
                "homeDir": "/tmp/bot",
                "bots": [
                  { "id": "default", "name": "主总管", "enabled": true, "status": "idle", "runtimeId": "orbis-bot" },
                  { "id": "reviewer", "name": "审校专员", "enabled": true, "status": "running", "runtimeId": "orbis-bot:reviewer" }
                ]
              }
            }
            """.trimIndent()
        ).jsonObject

        val afterStale = reduceHostBotWireMessage(stateViewingReviewer, staleDefaultWire, null, "err", "reviewer")!!
        assertEquals("reviewer", afterStale.nextState.botSnapshot?.botId)
        assertEquals(null, afterStale.selectRuntimeId)
        assertFalse(afterStale.deselectOldBot)
        assertEquals(5, afterStale.nextState.botSnapshotsById["default"]?.revision)

        // Secondary bot snapshot arrives with runtimeId = null while enabled = true (warming up):
        // must synthesize & retain "orbis-bot:reviewer" instead of deselecting to null (which flashed initial screen).
        val warmingReviewerWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "requestId": "read-reviewer",
              "snapshot": {
                "enabled": true,
                "revision": 2,
                "botId": "reviewer",
                "name": "审校专员",
                "avatarId": "pixel",
                "status": "idle",
                "runtimeId": null,
                "sessionId": null,
                "homeDir": "/tmp/bots/reviewer",
                "bots": [
                  { "id": "default", "name": "主总管", "enabled": true, "status": "idle", "runtimeId": "orbis-bot" },
                  { "id": "reviewer", "name": "审校专员", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:reviewer" }
                ]
              }
            }
            """.trimIndent()
        ).jsonObject
        val afterWarming = reduceHostBotWireMessage(stateViewingReviewer, warmingReviewerWire, null, "err", "reviewer")!!
        assertFalse("Enabled warming bot must never deselect to cold shell", afterWarming.deselectOldBot)
        val resolvedRt = resolveEffectiveBotRuntime(afterWarming.nextState.runtimes, afterWarming.nextState.botSnapshot)
        assertEquals("orbis-bot:reviewer", resolvedRt?.runtimeId)
    }

    @Test
    fun adr0110FormationPrefixesAndOrthogonalCollabParsingWork() {
        assertEquals("优化重连", applyBotFormationPrefix(BotFormationPreset.Auto, "优化重连"))
        assertEquals("[协作：写+审] 优化重连", applyBotFormationPrefix(BotFormationPreset.Review, "优化重连"))
        assertEquals("/model", applyBotFormationPrefix(BotFormationPreset.Compare, "/model"))

        val ctl = buildHostBotControlPayload(
            v = 19,
            reqId = "req-swap",
            action = "set_collab_node_agent",
            groupId = "cg-1",
            nodeId = "n1",
            agentKind = "claude",
            botId = "default",
        )
        assertEquals("set_collab_node_agent", ctl["action"]?.jsonPrimitive?.content)
        assertEquals("claude", ctl["agentKind"]?.jsonPrimitive?.content)

        val rawGroups = Json.parseToJsonElement(
            """
            [
              {
                "groupId": "cg-free-1",
                "title": "自由拓扑测试",
                "mode": "graph",
                "status": "needs_you",
                "repoPath": "/tmp/orbis",
                "maxRounds": 3,
                "currentRound": 1,
                "winnerNodeId": null,
                "nodes": [
                  { "nodeId": "c1", "title": "方案甲", "role": "contestant", "agentKind": "codex", "status": "completed", "layer": 0, "dependsOn": [], "joinMode": "all", "round": 1 },
                  { "nodeId": "c2", "title": "方案乙", "role": "contestant", "agentKind": "claude", "status": "completed", "layer": 0, "dependsOn": [], "joinMode": "all", "round": 1 },
                  {
                    "nodeId": "integ",
                    "title": "择优集成",
                    "role": "integrator",
                    "agentKind": "codex",
                    "status": "queued",
                    "layer": 1,
                    "dependsOn": ["c1", "c2"],
                    "joinMode": "pick_one",
                    "round": 1
                  },
                  {
                    "nodeId": "rev",
                    "title": "只读审查",
                    "role": "reviewer",
                    "agentKind": "claude",
                    "status": "queued",
                    "layer": 2,
                    "dependsOn": ["integ"],
                    "joinMode": "all",
                    "workspaceFrom": "integ",
                    "readOnly": true,
                    "reworkTarget": { "nodeId": "integ", "maxRounds": 3 },
                    "round": 1
                  }
                ],
                "edges": [],
                "sharedArtifacts": []
              }
            ]
            """.trimIndent()
        ).jsonArray

        val groups = parseBotCollabGroups(rawGroups)
        assertEquals(1, groups.size)
        val group = groups.first()
        assertEquals("graph", group.mode)
        val rev = group.nodes.first { it.nodeId == "rev" }
        assertEquals("integ", rev.workspaceFrom)
        assertTrue(rev.readOnly)
        assertEquals("integ", rev.reworkTargetNodeId)
        assertEquals(3, rev.reworkMaxRounds)
        val candidates = pendingWinnerCandidates(group)
        assertEquals(listOf("c1", "c2"), candidates.map { it.nodeId })
    }

    @Test
    fun `ADR-0111 projectDirs knownDirectories scope summary and optimistic project switch`() {
        assertNull(formatBotProjectScope(emptyList()))
        assertEquals("orbis", formatBotProjectScope(listOf("/Users/dev/orbis")))
        assertEquals("api-server · web-app", formatBotProjectScope(listOf("/Users/dev/api-server/", "/Users/dev/web-app")))
        assertTrue(formatBotProjectScope(listOf("/a/one", "/a/two", "/a/three"))?.contains("3") == true)

        val createPayload = buildHostBotCreatePayload(
            v = PROTOCOL_VERSION,
            reqId = "cr-1",
            name = "电商后台",
            avatarId = "rocket",
            projectDirs = listOf(" /Users/dev/api-server ", "/Users/dev/web-app", " "),
        )
        assertEquals("host.bot.create", createPayload["type"]?.jsonPrimitive?.content)
        assertEquals("电商后台", createPayload["name"]?.jsonPrimitive?.content)
        assertNull(createPayload["templateId"])
        assertEquals(
            listOf("/Users/dev/api-server", "/Users/dev/web-app"),
            createPayload["projectDirs"]?.jsonArray?.map { it.jsonPrimitive.content },
        )

        val clearCfgPayload = buildHostBotConfigurePayload(
            v = PROTOCOL_VERSION,
            rev = 4,
            reqId = "cfg-clear",
            projectDirs = emptyList(),
        )
        assertEquals(emptyList<String>(), clearCfgPayload["projectDirs"]?.jsonArray?.map { it.jsonPrimitive.content })

        val parsed = parseHostBotSnapshot(
            Json.parseToJsonElement(
                """
                {
                  "revision": 5,
                  "enabled": true,
                  "botId": "default",
                  "name": "Orbis Bot",
                  "homeDir": "/tmp/bot",
                  "status": "idle",
                  "items": [],
                  "projectDirs": [],
                  "knownDirectories": ["/Users/dev/api-server", "/Users/dev/web-app", "/Users/dev/other-repo"],
                  "bots": [
                    {
                      "id": "default",
                      "name": "Orbis Bot",
                      "specialty": "全部工作区",
                      "enabled": true,
                      "status": "idle",
                      "runtimeId": "orbis-bot",
                      "isDefault": true,
                      "projectDirs": []
                    },
                    {
                      "id": "proj-shop",
                      "name": "电商后台",
                      "specialty": "api-server · web-app",
                      "enabled": true,
                      "status": "idle",
                      "runtimeId": "orbis-bot:proj-shop",
                      "isDefault": false,
                      "projectDirs": ["/Users/dev/api-server", "/Users/dev/web-app"]
                    }
                  ]
                }
                """.trimIndent()
            ).jsonObject
        )!!
        assertTrue(parsed.hasProjectDirs)
        val blank = parseHostBotSnapshot(buildJsonObject {
            put("revision", 5); put("enabled", true); put("name", "Orbis Bot"); put("botId", " ")
            put("isDefault", true); put("projectDirs", JsonArray(emptyList()))
        })
        assertFalse(requireNotNull(blank).hasProjectDirs)
        assertEquals(listOf("/Users/dev/api-server", "/Users/dev/web-app", "/Users/dev/other-repo"), parsed.knownDirectories)
        assertEquals(listOf("/Users/dev/api-server", "/Users/dev/web-app"), parsed.bots.last().projectDirs)

        val state0 = RemoteState(
            botSnapshot = parsed,
            botSnapshotsById = mapOf("default" to parsed),
        )
        val optimistic = projectOptimisticBotSelection(state0, "proj-shop")
        assertEquals("proj-shop", optimistic.nextState.botSnapshot?.botId)
        assertEquals(listOf("/Users/dev/api-server", "/Users/dev/web-app"), optimistic.nextState.botSnapshot?.projectDirs)
        assertEquals(3, optimistic.nextState.botSnapshot?.knownDirectories?.size)

        val staleDefault = parsed.copy(projectDirs = listOf("/Users/dev/stale-dir"))
        val stateWithStaleCache = optimistic.nextState.copy(
            botSnapshotsById = mapOf("default" to staleDefault),
        )
        val backToDefault = projectOptimisticBotSelection(stateWithStaleCache, "default")
        assertEquals("default", backToDefault.nextState.botSnapshot?.botId)
        assertEquals(emptyList<String>(), backToDefault.nextState.botSnapshot?.projectDirs)
    }

    @Test
    fun homeOverlayLayersKeepBaseOverlayMountedUnderNestedDetailPages() {
        // Bot -> Normal Sessions: Sessions sits on the base layer.
        val sessionsOnly = resolveHomeOverlayLayers(
            launchIntroActive = false,
            addingHost = false,
            hasOfflineHistory = false,
            presentChatOverlay = false,
            allDownloadsOpen = false,
            resourcesOpen = false,
            sessionsOverlayOpen = true,
            providersOverlayOpen = false,
            settingsOverlayOpen = false,
        )
        assertEquals(HomeOverlayLayers(base = HomeOverlay.Sessions, top = null), sessionsOnly)
        assertEquals(HomeOverlay.Sessions, sessionsOnly.active)

        // Bot -> Normal Sessions -> Chat: Sessions remains mounted on base while Chat pushes on top.
        val chatOverSessions = resolveHomeOverlayLayers(
            launchIntroActive = false,
            addingHost = false,
            hasOfflineHistory = false,
            presentChatOverlay = true,
            allDownloadsOpen = false,
            resourcesOpen = false,
            sessionsOverlayOpen = true,
            providersOverlayOpen = false,
            settingsOverlayOpen = false,
        )
        assertEquals(HomeOverlayLayers(base = HomeOverlay.Sessions, top = HomeOverlay.Chat), chatOverSessions)
        assertEquals(HomeOverlay.Chat, chatOverSessions.active)

        // Bot -> Normal Sessions -> Downloads: Downloads pushes on top of Sessions.
        val downloadsOverSessions = resolveHomeOverlayLayers(
            launchIntroActive = false,
            addingHost = false,
            hasOfflineHistory = false,
            presentChatOverlay = false,
            allDownloadsOpen = true,
            resourcesOpen = false,
            sessionsOverlayOpen = true,
            providersOverlayOpen = false,
            settingsOverlayOpen = false,
        )
        assertEquals(HomeOverlayLayers(base = HomeOverlay.Sessions, top = HomeOverlay.Downloads), downloadsOverSessions)
        assertEquals(HomeOverlay.Downloads, downloadsOverSessions.active)

        // Bot -> Settings -> Resources: Resources pushes on top of Settings.
        val resourcesOverSettings = resolveHomeOverlayLayers(
            launchIntroActive = false,
            addingHost = false,
            hasOfflineHistory = false,
            presentChatOverlay = false,
            allDownloadsOpen = false,
            resourcesOpen = true,
            sessionsOverlayOpen = false,
            providersOverlayOpen = false,
            settingsOverlayOpen = true,
        )
        assertEquals(HomeOverlayLayers(base = HomeOverlay.Settings, top = HomeOverlay.Resources), resourcesOverSettings)
        assertEquals(HomeOverlay.Resources, resourcesOverSettings.active)

        // Direct Chat over Bot or Classic root: no base layer.
        val directChat = resolveHomeOverlayLayers(
            launchIntroActive = false,
            addingHost = false,
            hasOfflineHistory = false,
            presentChatOverlay = true,
            allDownloadsOpen = false,
            resourcesOpen = false,
            sessionsOverlayOpen = false,
            providersOverlayOpen = false,
            settingsOverlayOpen = false,
        )
        assertEquals(HomeOverlayLayers(base = null, top = HomeOverlay.Chat), directChat)
        assertEquals(HomeOverlay.Chat, directChat.active)
    }

    @Test
    fun parsesMemoryTopicsSerializesPatchesAndSurfacesConflictResults() {
        val snap = parseHostBotSnapshot(
            Json.parseToJsonElement(
                """
                {
                  "revision": 7,
                  "enabled": true,
                  "name": "Orbis Bot",
                  "homeDir": "/tmp/bot",
                  "status": "idle",
                  "soul": "Keep concise",
                  "memory": "- 2026-12-13 Rule: worktree\n",
                  "memoryTopics": [
                    { "topic": "orbis", "content": "- 2026-12-13 Fact: main\n" }
                  ],
                  "items": []
                }
                """.trimIndent()
            ).jsonObject
        )!!
        assertEquals(
            listOf(HostBotMemoryTopicUi(topic = "orbis", content = "- 2026-12-13 Fact: main\n")),
            snap.memoryTopics,
        )

        val payload = buildHostBotConfigurePayload(
            v = 19,
            rev = 7,
            reqId = "cfg-topics",
            memory = "- updated\n",
            memoryTopics = listOf(
                HostBotMemoryTopicPatch(topic = "orbis", content = "- edited\n"),
                HostBotMemoryTopicPatch(topic = "old", content = null),
            ),
        )
        val topics = payload["memoryTopics"] as JsonArray
        assertEquals(2, topics.size)
        assertEquals("orbis", (topics[0] as JsonObject)["topic"]?.jsonPrimitive?.contentOrNull)
        assertEquals("- edited\n", (topics[0] as JsonObject)["content"]?.jsonPrimitive?.contentOrNull)
        assertEquals("old", (topics[1] as JsonObject)["topic"]?.jsonPrimitive?.contentOrNull)
        assertTrue((topics[1] as JsonObject)["content"] is JsonNull)

        val conflictWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.result",
              "requestId": "cfg-topics",
              "status": "conflict",
              "message": "Bot 配置已在其他端更新",
              "snapshot": {
                "revision": 8,
                "enabled": true,
                "name": "Orbis Bot",
                "homeDir": "/tmp/bot",
                "status": "idle",
                "soul": "Keep concise",
                "memory": "- 2026-12-13 Rule: worktree\n",
                "items": []
              }
            }
            """.trimIndent()
        ).jsonObject
        val reduced = reduceHostBotWireMessage(RemoteState(botSnapshot = snap), conflictWire, "cfg-topics", "失败")!!
        assertEquals(1, reduced.nextState.botResultSequence)
        assertEquals("conflict", reduced.nextState.botLastResultStatus)
        assertEquals("Bot 配置已在其他端更新", reduced.nextState.botError)
    }

    @Test
    fun `connectors only settle their own save after another operation succeeds and the save times out`() = runBlocking {
        val requests = HostBotRequests()
        var state = folderState()
        fun start(id: String) = BotConnectorSave("host-bot:conn-upsert:$id").also {
            state = requests.beginConnectorSave(state, it)
        }
        fun receive(message: JsonObject) {
            state = requireNotNull(requests.receive(state, message, "dev", "failed") { fail() }).nextState
        }
        val first = start("first")
        receive(openResult("${BOT_SCHEDULE_REQUEST_PREFIX}other", "other"))
        assertEquals("applied", state.botLastResultStatus)
        assertEquals(first.requestId, requests.pendingId)
        state = requests.finish(state, first.requestId, "timeout")
        assertEquals("timeout", withTimeout(1000) { first.awaitFailure() })

        val second = start("second")
        receive(openResult(first.requestId, "dev"))
        assertEquals(second.requestId, requests.pendingId)
        receive(botError(second.requestId))
        assertEquals("late error", withTimeout(1000) { second.awaitFailure() })
        val retry = start("retry")
        receive(openResult(retry.requestId, "dev", "unchanged"))
        assertNull(withTimeout(1000) { retry.awaitFailure() })
        val cancelled = start("cancelled")
        requests.reset()
        assertNotNull(withTimeout(1000) { cancelled.awaitFailure() })
    }

    @Test
    fun `connectors validate draft boundaries before test and save`() {
        fun error(address: String = "a@b", label: String = "", access: BotConnectorAccessPolicyUi = BotConnectorAccessPolicyUi(),
                  secrets: Map<String, String> = emptyMap()) = connectorDraftError(label, buildJsonObject {
            put("kind", "email"); put("preset", "qq"); put("address", address)
        }, access, secrets)
        for (address in listOf("@", "a@", "@b", "a@@b", "a b@c", "a".repeat(255) + "@b")) assertNotNull(error(address))
        assertNotNull(error(label = "x".repeat(129)))
        fun ids(count: Int) = List(count) { it.toString() }
        assertNull(error(label = "x".repeat(128), access = BotConnectorAccessPolicyUi(ids(32), ids(256), ids(128))))
        assertNotNull(error(access = BotConnectorAccessPolicyUi(ownerIds = ids(33))))
        assertNotNull(error(access = BotConnectorAccessPolicyUi(whoCanAsk = ids(257))))
        assertNotNull(error(access = BotConnectorAccessPolicyUi(allowedChatIds = ids(129))))
        assertNotNull(error(access = BotConnectorAccessPolicyUi(ownerIds = listOf("x".repeat(161)))))
        val key = emailCredentialKey("xoauth2")
        assertEquals("oauthAccessToken", key)
        assertNull(error(secrets = mapOf(key to "x".repeat(4096))))
        assertNotNull(error(secrets = mapOf(key to "x".repeat(4097))))
        assertNotNull(error(secrets = mapOf(emailCredentialKey(null) to "x".repeat(513))))
        val config = buildJsonObject {
            put("kind", "email"); put("preset", "qq"); put("address", "a@b"); put("authMethod", "xoauth2")
        }
        val patch = mapOf(key to "fixture")
        val save = buildHostBotConnectorUpsertPayload(19, "save", 1, config, "mail", secrets = patch)
        val probe = buildHostBotConnectorTestPayload(19, "test", "mail", config, patch)
        for (message in listOf(save, probe)) {
            assertEquals(config, message["config"])
            assertEquals(buildJsonObject { put("oauthAccessToken", "fixture") }, message["secrets"])
        }
    }

    @Test
    fun `connectors discard cancelled or superseded probes and never roll revisions back`() {
        val old = "${BOT_CONNECTOR_TEST_PREFIX}1"
        val active = "${BOT_CONNECTOR_TEST_PREFIX}2"
        fun snapshot(rev: Int) = buildJsonObject {
            put("botId", "default"); put("revision", rev); put("name", "Bot"); put("homeDir", "/tmp/bot")
            put("enabled", true); put("status", "idle"); put("items", buildJsonArray {})
        }
        fun reply(state: RemoteState, id: String, rev: Int) = requireNotNull(reduceHostBotWireMessage(state, buildJsonObject {
            put("type", "host.bot.result"); put("requestId", id); put("status", "applied"); put("snapshot", snapshot(rev))
        }, null, "err")).nextState
        val visible = requireNotNull(parseHostBotSnapshot(snapshot(7)))
        val pending = RemoteState(connectorTestRequestId = active, botSnapshot = visible,
            botSnapshotsById = mapOf("default" to visible.copy(revision = 9)))
        assertEquals(pending, reply(pending, old, 12))
        assertEquals(pending, pending.failConnectorTest(old, "timeout"))
        val offline = RelayReducer(publishHome = false).reduce(pending, """{"type":"host.offline"}""")
        assertFalse(offline.connectorTestBusy)
        assertEquals(offline, reply(offline, active, 12))
        val disconnected = pending.markReconnecting()
        assertFalse(disconnected.connectorTestBusy)
        assertEquals(disconnected, reply(disconnected, active, 12))
        fun protocolError(id: String) = requireNotNull(reduceHostBotWireMessage(pending, buildJsonObject {
            put("type", "protocol.error"); put("requestId", id); put("message", "failed")
        }, null, "err")).nextState
        assertEquals(pending, protocolError(old))
        assertFalse(protocolError(active).connectorTestBusy)
        assertEquals("failed", protocolError(active).connectorTestResult?.detail)
        val cancelled = pending.clearConnectorTest()
        assertEquals(cancelled, reply(cancelled, active, 12))
        val expired = pending.failConnectorTest(active, "timeout")
        assertEquals(expired, reply(expired, active, 12))
        val staleVisible = reply(pending.copy(botSnapshotsById = emptyMap()), active, 6)
        assertEquals(visible, staleVisible.botSnapshot)
        assertTrue(staleVisible.botSnapshotsById.isEmpty())
        val stale = reply(pending, active, 8)
        assertFalse(stale.connectorTestBusy)
        assertEquals(true, stale.connectorTestResult?.ok)
        assertEquals(7, stale.botSnapshot?.revision)
        assertEquals(9, stale.botSnapshotsById["default"]?.revision)
        assertEquals(stale, reply(stale, old, 13))
        val fresh = reply(pending, active, 10)
        assertEquals(10, fresh.botSnapshot?.revision)
        assertEquals(10, fresh.botSnapshotsById["default"]?.revision)
    }

    @Test
    fun `ADR-0117 negotiates host bot connectors parses snapshot results and builds connector payloads`() {
        val modernReady = buildJsonObject {
            put("hostFeatures", buildJsonArray { add("device.features"); add(HOST_FEATURE_BOT); add(HOST_FEATURE_BOT_CONNECTORS) })
            put("deviceFeatures", buildJsonArray { add(HOST_FEATURE_BOT); add(HOST_FEATURE_BOT_CONNECTORS) })
        }
        assertTrue(readyAdmitsHostBotConnectors(modernReady))
        assertTrue(HOST_FEATURE_BOT_CONNECTORS in deviceAgentFeatures(modernReady))

        val legacyReady = buildJsonObject {
            put("hostFeatures", buildJsonArray { add("device.features"); add(HOST_FEATURE_BOT) })
            put("deviceFeatures", buildJsonArray { add(HOST_FEATURE_BOT) })
        }
        assertFalse(readyAdmitsHostBotConnectors(legacyReady))
        assertFalse(HOST_FEATURE_BOT_CONNECTORS in deviceAgentFeatures(legacyReady))

        val snap = requireNotNull(
            parseHostBotSnapshot(
                Json.parseToJsonElement(
                    """
                    {
                      "revision": 12,
                      "enabled": true,
                      "botId": "default",
                      "name": "Orbis Bot",
                      "homeDir": "/tmp/bot",
                      "status": "idle",
                      "items": [],
                      "bots": [{ "id": "default", "name": "Orbis Bot", "connectorCount": 2 }],
                      "connectors": [
                        {
                          "id": "feishu-main",
                          "kind": "feishu",
                          "label": "研发飞书",
                          "enabled": true,
                          "status": "connected",
                          "howToAsk": "在飞书私聊或群聊 @Bot",
                          "hasSecrets": true,
                          "configuredSecretKeys": ["appSecret"],
                          "config": { "kind": "feishu", "domain": "feishu", "appId": "cli_123", "requireGroupMention": true },
                          "access": { "ownerIds": ["ou_owner"], "whoCanAsk": ["*"], "nonOwnerDecisionMode": "manual" },
                          "createdAt": 1,
                          "updatedAt": 2
                        }
                      ]
                    }
                    """.trimIndent(),
                ).jsonObject,
            ),
        )
        assertEquals(2, snap.bots.first().connectorCount)
        assertEquals(1, snap.connectors.size)
        assertEquals("feishu-main", snap.connectors.first().id)
        assertEquals(listOf("*"), snap.connectors.first().access.whoCanAsk)

        val upsertBlankSecrets = buildHostBotConnectorUpsertPayload(
            v = 19,
            reqId = "host-bot:c1",
            expectedRevision = 12,
            config = buildJsonObject { put("kind", "email"); put("preset", "qq"); put("address", "u@qq.com") },
            connectorId = "mail-qq",
            secrets = mapOf("password" to "   "),
        )
        assertEquals("host.bot.connector.upsert", upsertBlankSecrets["type"]?.jsonPrimitive?.content)
        assertNull(upsertBlankSecrets["secrets"])

        val removePayload = buildHostBotConnectorRemovePayload(19, "host-bot:c2", 12, "mail-qq", "default")
        assertEquals("host.bot.connector.remove", removePayload["type"]?.jsonPrimitive?.content)
        assertEquals("mail-qq", removePayload["connectorId"]?.jsonPrimitive?.content)

        val testPayload = buildHostBotConnectorTestPayload(19, "${BOT_CONNECTOR_TEST_PREFIX}1", connectorId = "mail-qq")
        assertEquals("host.bot.connector.test", testPayload["type"]?.jsonPrimitive?.content)

        val testWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.result",
              "requestId": "${BOT_CONNECTOR_TEST_PREFIX}1",
              "status": "applied",
              "connectorTest": { "connectorId": "mail-qq", "kind": "email", "ok": true, "latencyMs": 142, "detail": "IMAP/SMTP OK" }
            }
            """.trimIndent(),
        ).jsonObject
        val reducedTest = requireNotNull(reduceHostBotWireMessage(RemoteState(connectorTestRequestId = "${BOT_CONNECTOR_TEST_PREFIX}1"), testWire, null, "err"))
        assertFalse(reducedTest.nextState.connectorTestBusy)
        assertEquals(true, reducedTest.nextState.connectorTestResult?.ok)
        assertEquals(142, reducedTest.nextState.connectorTestResult?.latencyMs)

        val webhookWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.result",
              "requestId": "host-bot:wh1",
              "status": "applied",
              "generatedSigningSecret": "whsec_one_time_123"
            }
            """.trimIndent(),
        ).jsonObject
        val reducedWh = requireNotNull(reduceHostBotWireMessage(RemoteState(), webhookWire, "host-bot:wh1", "err"))
        assertEquals("whsec_one_time_123", reducedWh.nextState.generatedWebhookSecret)
    }

    // Multi-engine Bot backends: parse engineKind & availableEngines with legacy fallback to "orbis".
    @Test
    fun parsesBotEngineKindAndAvailableEnginesWithOrbisDefaultFallback() {
        assertEquals("Orbis Bot", botEngineDisplayName("orbis"))
        assertEquals("Claude Code", botEngineDisplayName("claude"))
        assertEquals("Codex", botEngineDisplayName("codex"))
        assertEquals("Antigravity", botEngineDisplayName("agy"))
        assertEquals("Pi", botEngineDisplayName("pi"))

        val legacySnap = requireNotNull(
            parseHostBotSnapshot(
                Json.parseToJsonElement(
                    """
                    {
                      "revision": 1,
                      "enabled": true,
                      "name": "Orbis Bot",
                      "homeDir": "/tmp/bot",
                      "status": "idle",
                      "items": []
                    }
                    """.trimIndent(),
                ).jsonObject,
            ),
        )
        assertEquals("orbis", legacySnap.engineKind)
        assertTrue(legacySnap.availableEngines.isEmpty())
        assertEquals(
            listOf(BotEngineOptionUi(kind = "orbis", label = "Orbis Bot", ready = true, reason = null)),
            legacySnap.resolvedAvailableEngines(),
        )

        val multiEngineSnap = requireNotNull(
            parseHostBotSnapshot(
                Json.parseToJsonElement(
                    """
                    {
                      "revision": 3,
                      "enabled": true,
                      "botId": "reviewer",
                      "name": "审校专员",
                      "homeDir": "/tmp/bots/reviewer",
                      "status": "idle",
                      "modelReady": false,
                      "engineKind": "claude",
                      "availableEngines": [
                        { "kind": "orbis", "label": "Orbis Bot", "ready": true },
                        { "kind": "claude", "label": "Claude Code", "ready": true },
                        { "kind": "codex", "label": "Codex", "ready": false, "reason": "待登录" },
                        { "kind": "agy", "label": "Antigravity", "ready": false, "reason": "未安装" },
                        { "kind": "pi", "label": "Pi", "ready": false, "reason": "未启用" }
                      ],
                      "items": []
                    }
                    """.trimIndent(),
                ).jsonObject,
            ),
        )
        assertEquals("claude", multiEngineSnap.engineKind)
        assertEquals(5, multiEngineSnap.availableEngines.size)
        assertEquals(
            BotEngineOptionUi(kind = "codex", label = "Codex", ready = false, reason = "待登录"),
            multiEngineSnap.availableEngines[2],
        )
        assertEquals(
            BotEngineOptionUi(kind = "agy", label = "Antigravity", ready = false, reason = "未安装"),
            multiEngineSnap.availableEngines[3],
        )
        assertEquals(
            BotEngineOptionUi(kind = "pi", label = "Pi", ready = false, reason = "未启用"),
            multiEngineSnap.availableEngines[4],
        )

        // Readiness summary: only Orbis engine checks modelReady; external engines show unavailable reason only if !ready.
        assertEquals(L10n.tr("等待配置模型"), legacySnap.copy(modelReady = false).let(::botStatusSummary))
        assertEquals(L10n.tr("空闲"), botStatusSummary(multiEngineSnap))
        assertEquals(L10n.tr("待登录"), botStatusSummary(multiEngineSnap.copy(engineKind = "codex")))
        assertEquals(L10n.tr("未安装"), botStatusSummary(multiEngineSnap.copy(engineKind = "agy")))
        assertEquals(L10n.tr("未启用"), botStatusSummary(multiEngineSnap.copy(engineKind = "pi")))
    }

    // Multi-engine Bot summaries parse engineKind and default to "orbis" when omitted.
    @Test
    fun parseBotSummariesParsesEngineKindAndDefaultsToOrbis() {
        val raw = Json.parseToJsonElement(
            """
            [
              { "id": "default", "name": "Orbis Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot" },
              { "id": "claude-bot", "name": "Claude 助手", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:claude-bot", "engineKind": "claude" },
              { "id": "codex-bot", "name": "Codex 助手", "enabled": true, "status": "running", "runtimeId": "orbis-bot:codex-bot", "engineKind": "codex" }
            ]
            """.trimIndent(),
        ).jsonArray

        val summaries = parseBotSummaries(raw)
        assertEquals(3, summaries.size)
        assertEquals("orbis", summaries[0].engineKind)
        assertEquals("claude", summaries[1].engineKind)
        assertEquals("codex", summaries[2].engineKind)
    }

    // Optimistic bot switching and wire message reduction must preserve per-bot engineKind and fleet availableEngines.
    @Test
    fun optimisticSelectionAndWireReductionPreserveEngineKindAndFleetAvailableEngines() {
        val initialWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "requestId": "read-default",
              "snapshot": {
                "revision": 4,
                "enabled": true,
                "botId": "default",
                "name": "Orbis Bot",
                "homeDir": "/tmp/bot",
                "runtimeId": "orbis-bot",
                "sessionId": "orbis-bot",
                "status": "idle",
                "engineKind": "orbis",
                "availableEngines": [
                  { "kind": "orbis", "label": "Orbis Bot", "ready": true },
                  { "kind": "claude", "label": "Claude Code", "ready": true },
                  { "kind": "codex", "label": "Codex", "ready": false, "reason": "待登录" }
                ],
                "items": [],
                "bots": [
                  { "id": "default", "name": "Orbis Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot", "engineKind": "orbis" },
                  { "id": "claude-bot", "name": "Claude 助手", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:claude-bot", "engineKind": "claude" }
                ]
              }
            }
            """.trimIndent(),
        ).jsonObject

        val step1 = reduceHostBotWireMessage(RemoteState(selectedRuntimeId = "orbis-bot"), initialWire, null, "err", "default")!!
        assertEquals("orbis", step1.nextState.botSnapshot?.engineKind)
        assertEquals(3, step1.nextState.botSnapshot?.availableEngines?.size)

        val projected = projectOptimisticBotSelection(step1.nextState, "claude-bot")
        assertEquals("claude-bot", projected.nextState.botSnapshot?.botId)
        assertEquals("claude", projected.nextState.botSnapshot?.engineKind)
        assertEquals(3, projected.nextState.botSnapshot?.availableEngines?.size)
        val provisionalClaude = projected.nextState.runtimes["orbis-bot:claude-bot"]
        assertEquals("pi", provisionalClaude?.agentKind)
        assertEquals(true, provisionalClaude?.steerSupported)
        assertEquals(false, provisionalClaude?.currentTurnConfigurationSupported)

        // Non-selected default bot push updates fleet availableEngines without clobbering selected claude-bot engineKind.
        val defaultPushWithUpdatedEngines = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "snapshot": {
                "revision": 5,
                "enabled": true,
                "botId": "default",
                "name": "Orbis Bot",
                "homeDir": "/tmp/bot",
                "runtimeId": "orbis-bot",
                "sessionId": "orbis-bot",
                "status": "idle",
                "engineKind": "orbis",
                "availableEngines": [
                  { "kind": "orbis", "label": "Orbis Bot", "ready": true },
                  { "kind": "claude", "label": "Claude Code", "ready": true },
                  { "kind": "codex", "label": "Codex", "ready": true }
                ],
                "items": [],
                "bots": [
                  { "id": "default", "name": "Orbis Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot", "engineKind": "orbis" },
                  { "id": "claude-bot", "name": "Claude 助手", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:claude-bot", "engineKind": "claude" }
                ]
              }
            }
            """.trimIndent(),
        ).jsonObject
        val afterFleetPush = reduceHostBotWireMessage(projected.nextState, defaultPushWithUpdatedEngines, null, "err", "claude-bot")!!
        assertEquals("claude-bot", afterFleetPush.nextState.botSnapshot?.botId)
        assertEquals("claude", afterFleetPush.nextState.botSnapshot?.engineKind)
        assertTrue(afterFleetPush.nextState.botSnapshot?.availableEngines?.first { it.kind == "codex" }?.ready == true)

        // Selected bot snapshot omitting availableEngines retains the fleet-level availableEngines.
        val selectedPartialWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "requestId": "read-claude",
              "snapshot": {
                "revision": 2,
                "enabled": true,
                "botId": "claude-bot",
                "name": "Claude 助手",
                "homeDir": "/tmp/bots/claude-bot",
                "runtimeId": "orbis-bot:claude-bot",
                "sessionId": "orbis-bot:claude-bot",
                "status": "idle",
                "engineKind": "claude",
                "items": []
              }
            }
            """.trimIndent(),
        ).jsonObject
        val afterSelectedRead = reduceHostBotWireMessage(afterFleetPush.nextState, selectedPartialWire, null, "err", "claude-bot")!!
        assertEquals("claude", afterSelectedRead.nextState.botSnapshot?.engineKind)
        assertEquals(3, afterSelectedRead.nextState.botSnapshot?.availableEngines?.size)

        // host.bot.result switching engineKind updates engineKind and retains fleet availableEngines when omitted.
        val switchResultWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.result",
              "requestId": "host-bot:switch-engine",
              "status": "applied",
              "snapshot": {
                "revision": 3,
                "enabled": true,
                "botId": "claude-bot",
                "name": "Claude 助手",
                "homeDir": "/tmp/bots/claude-bot",
                "runtimeId": "orbis-bot:claude-bot",
                "sessionId": "orbis-bot:claude-bot",
                "status": "idle",
                "engineKind": "codex",
                "items": []
              }
            }
            """.trimIndent(),
        ).jsonObject
        val afterSwitch = reduceHostBotWireMessage(afterSelectedRead.nextState, switchResultWire, "host-bot:switch-engine", "err", "claude-bot")!!
        assertEquals("codex", afterSwitch.nextState.botSnapshot?.engineKind)
        assertEquals(3, afterSwitch.nextState.botSnapshot?.availableEngines?.size)
    }

    // Create and configure payloads serialize engineKind only when a non-blank value is provided.
    @Test
    fun createAndConfigurePayloadsSerializeEngineKindOnlyWhenProvided() {
        val createDefault = buildHostBotCreatePayload(v = PROTOCOL_VERSION, reqId = "cr-default", name = "Default")
        assertFalse("engineKind" in createDefault)

        val createBlank = buildHostBotCreatePayload(v = PROTOCOL_VERSION, reqId = "cr-blank", name = "Blank", engineKind = "   ")
        assertFalse("engineKind" in createBlank)

        val createClaude = buildHostBotCreatePayload(
            v = PROTOCOL_VERSION,
            reqId = "cr-claude",
            name = "Claude Bot",
            avatarId = "rocket",
            projectDirs = listOf("/repo/app"),
            engineKind = "claude",
        )
        assertEquals("claude", createClaude["engineKind"]?.jsonPrimitive?.contentOrNull)

        val configureNoEngine = buildHostBotConfigurePayload(v = PROTOCOL_VERSION, rev = 2, reqId = "cfg-none", soul = "# Soul")
        assertFalse("engineKind" in configureNoEngine)

        val configureBlankEngine = buildHostBotConfigurePayload(v = PROTOCOL_VERSION, rev = 2, reqId = "cfg-blank", engineKind = " ")
        assertFalse("engineKind" in configureBlankEngine)

        val configureCodex = buildHostBotConfigurePayload(
            v = PROTOCOL_VERSION,
            rev = 2,
            reqId = "cfg-codex",
            botId = "dev",
            engineKind = "codex",
        )
        assertEquals("codex", configureCodex["engineKind"]?.jsonPrimitive?.contentOrNull)
    }

    // Provisional Bot runtimes must use agentKind = "pi" with explicit steer/turn-config flags so
    // Claude local-wait and Codex turn-configuration heuristics never misfire before agent.state reconciles.
    @Test
    fun provisionalBotRuntimesUsePiAgentKindAndSafeDefaultsAcrossAllEngines() {
        for (engine in listOf("claude", "codex")) {
            val botId = "$engine-bot"
            val rid = "orbis-bot:$botId"
            val snap = HostBotSnapshotUi(
                revision = 2,
                enabled = true,
                botId = botId,
                name = "$engine Bot",
                homeDir = "/tmp/$botId",
                runtimeId = rid,
                sessionId = rid,
                status = "running",
                engineKind = engine,
            )
            val resolved = resolveEffectiveBotRuntime(emptyMap(), snap)!!
            assertEquals("pi", resolved.agentKind)
            assertEquals(true, resolved.steerSupported)
            assertEquals(false, resolved.currentTurnConfigurationSupported)
            assertFalse(resolved.isCodex)

            val snapshotWire = Json.parseToJsonElement(
                """
                {
                  "type": "host.bot.snapshot",
                  "requestId": "read-$botId",
                  "snapshot": {
                    "revision": 2,
                    "enabled": true,
                    "botId": "$botId",
                    "name": "$engine Bot",
                    "homeDir": "/tmp/$botId",
                    "runtimeId": "$rid",
                    "sessionId": "$rid",
                    "status": "running",
                    "engineKind": "$engine",
                    "items": []
                  }
                }
                """.trimIndent(),
            ).jsonObject
            val fromSnap = reduceHostBotWireMessage(RemoteState(), snapshotWire, null, "err", botId)!!
            val snapRt = fromSnap.nextState.runtimes[rid]!!
            assertEquals("pi", snapRt.agentKind)
            assertEquals(true, snapRt.steerSupported)
            assertEquals(false, snapRt.currentTurnConfigurationSupported)
            assertFalse(fromSnap.nextState.sessionModelPresentation(rid).supportsCurrent)

            val resultWire = Json.parseToJsonElement(
                """
                {
                  "type": "host.bot.result",
                  "requestId": "host-bot:open-$botId",
                  "status": "applied",
                  "snapshot": {
                    "revision": 3,
                    "enabled": true,
                    "botId": "$botId",
                    "name": "$engine Bot",
                    "homeDir": "/tmp/$botId",
                    "runtimeId": "$rid",
                    "sessionId": "$rid",
                    "status": "idle",
                    "engineKind": "$engine",
                    "items": []
                  },
                  "activated": {
                    "runtimeId": "$rid",
                    "sessionId": "$rid",
                    "cwd": "/tmp/$botId"
                  }
                }
                """.trimIndent(),
            ).jsonObject
            val fromResult = reduceHostBotWireMessage(RemoteState(), resultWire, "host-bot:open-$botId", "err", botId)!!
            val resultRt = fromResult.nextState.runtimes[rid]!!
            assertEquals("pi", resultRt.agentKind)
            assertEquals(true, resultRt.steerSupported)
            assertEquals(false, resultRt.currentTurnConfigurationSupported)
        }
    }

    // Switching optimistically to an uncached Bot must reset per-bot identity/config fields instead of
    // leaking soul, memory, memoryTopics, model, modelReady, or thinkingLevel from the previous Bot.
    @Test
    fun uncachedOptimisticBotSelectionResetsPerBotFieldsInsteadOfLeakingPreviousBot() {
        val fleetEngines = listOf(
            BotEngineOptionUi(kind = "orbis", label = "Orbis Bot", ready = true),
            BotEngineOptionUi(kind = "codex", label = "Codex", ready = true),
        )
        val fleetModels = listOf(
            BotModelOptionUi(id = "anthropic/claude-sonnet-4-5", provider = "anthropic", providerLabel = "Anthropic", modelId = "claude-sonnet-4-5", label = "Claude Sonnet 4.5"),
        )
        val fleetBots = listOf(
            BotSummaryUi(id = "default", name = "Orbis Bot", isDefault = true, runtimeId = "orbis-bot", engineKind = "orbis"),
            BotSummaryUi(id = "codex-bot", name = "Codex 助手", isDefault = false, runtimeId = "orbis-bot:codex-bot", engineKind = "codex"),
            BotSummaryUi(id = "cached-bot", name = "已缓存助手", isDefault = false, runtimeId = "orbis-bot:cached-bot", engineKind = "orbis"),
        )
        val currentSnap = HostBotSnapshotUi(
            revision = 7,
            enabled = true,
            botId = "default",
            isDefault = true,
            name = "Orbis Bot",
            homeDir = "/tmp/default",
            runtimeId = "orbis-bot",
            sessionId = "orbis-bot",
            soul = "# Default Soul",
            memory = "# Default Memory",
            memoryTopics = listOf(HostBotMemoryTopicUi("ops", "keep private")),
            modelId = "anthropic/claude-sonnet-4-5",
            modelLabel = "Claude Sonnet 4.5",
            modelReady = false,
            thinkingLevel = "high",
            availableModels = fleetModels,
            availableEngines = fleetEngines,
            bots = fleetBots,
        )
        val cachedSnap = HostBotSnapshotUi(
            revision = 4,
            enabled = true,
            botId = "cached-bot",
            isDefault = false,
            name = "已缓存助手",
            homeDir = "/tmp/cached",
            runtimeId = "orbis-bot:cached-bot",
            sessionId = "orbis-bot:cached-bot",
            soul = "# Cached Soul",
            memory = "# Cached Memory",
            memoryTopics = listOf(HostBotMemoryTopicUi("cached-topic", "cached notes")),
            modelId = "openai/gpt-5",
            modelLabel = "GPT-5",
            modelReady = true,
            thinkingLevel = "low",
            engineKind = "orbis",
        )
        val initialState = RemoteState(
            botSnapshot = currentSnap,
            botSnapshotsById = mapOf("default" to currentSnap, "cached-bot" to cachedSnap),
        )

        val uncached = projectOptimisticBotSelection(initialState, "codex-bot")
        val uncachedSnap = uncached.nextState.botSnapshot!!
        assertEquals("codex-bot", uncachedSnap.botId)
        assertEquals("codex", uncachedSnap.engineKind)
        assertEquals(0, uncachedSnap.revision)
        assertEquals("", uncachedSnap.soul)
        assertEquals("", uncachedSnap.memory)
        assertTrue(uncachedSnap.memoryTopics.isEmpty())
        assertNull(uncachedSnap.modelId)
        assertNull(uncachedSnap.modelLabel)
        assertTrue(uncachedSnap.modelReady)
        assertEquals("medium", uncachedSnap.thinkingLevel)
        assertEquals(fleetEngines, uncachedSnap.availableEngines)
        assertEquals(fleetModels, uncachedSnap.availableModels)
        val provisionalCodex = uncached.nextState.runtimes["orbis-bot:codex-bot"]!!
        assertEquals("pi", provisionalCodex.agentKind)
        assertEquals(true, provisionalCodex.steerSupported)
        assertEquals(false, provisionalCodex.currentTurnConfigurationSupported)

        val cached = projectOptimisticBotSelection(initialState, "cached-bot")
        val selectedCached = cached.nextState.botSnapshot!!
        assertEquals("# Cached Soul", selectedCached.soul)
        assertEquals("# Cached Memory", selectedCached.memory)
        assertEquals(listOf(HostBotMemoryTopicUi("cached-topic", "cached notes")), selectedCached.memoryTopics)
        assertEquals("openai/gpt-5", selectedCached.modelId)
        assertEquals("GPT-5", selectedCached.modelLabel)
        assertTrue(selectedCached.modelReady)
        assertEquals("low", selectedCached.thinkingLevel)
    }

    @Test
    fun botSessionProfileCapabilitiesCompactionAndContextUsageFlowThroughStandardUiHelpers() {
        val modelCmd = RuntimeSlashCommand(name = "model", description = "Switch model", source = "builtin")
        val treeCmd = RuntimeSlashCommand(name = "tree", description = "History tree", source = "builtin")

        // Normal sessions always use the standard history tree page, while linear-only geminiWeb uses linear transcript search.
        assertFalse(usesLinearTranscriptHistory(isBotMainChat = false, commands = null))
        assertFalse(usesLinearTranscriptHistory(isBotMainChat = false, commands = listOf(modelCmd)))
        assertTrue(usesLinearTranscriptHistory(isBotMainChat = false, commands = listOf(modelCmd), agentKind = GEMINI_WEB_KIND))
        assertFalse(usesLinearTranscriptHistory(isBotMainChat = false, commands = listOf(modelCmd, treeCmd), agentKind = GEMINI_WEB_KIND))
        assertTrue(isBotInternalWorkspacePath("C:\\Users\\alice\\.orbis\\bot\\home"))
        assertTrue(isBotInternalWorkspacePath("/Users/dev/.orbis/bots/alpha/home"))
        assertFalse(isBotInternalWorkspacePath("C:\\Users\\alice\\Projects\\demo"))
        // Bot main chat defaults to linear transcript when /tree is not advertised, and unlocks tree when advertised.
        assertTrue(usesLinearTranscriptHistory(isBotMainChat = true, commands = null))
        assertTrue(usesLinearTranscriptHistory(isBotMainChat = true, commands = listOf(modelCmd)))
        assertFalse(usesLinearTranscriptHistory(isBotMainChat = true, commands = listOf(modelCmd, treeCmd)))

        val botRuntime = RuntimeSummary(
            runtimeId = "orbis-bot",
            name = "Orbis Bot",
            cwd = "/Users/dev/.orbis/bot/home",
            status = "running",
            sessionId = "orbis-bot",
            agentKind = "pi",
            botRole = "foreman",
            compactionPhase = "running",
            contextUsage = RuntimeContextUsage(tokens = 150_000, contextWindow = 200_000, percent = 75.0),
            domainAvailability = mapOf("context" to "ready"),
        )
        assertEquals(botRuntime.presentationTitle, botTopBarRuntimeTitle(botRuntime, "待命"))
        val idleBot = botRuntime.copy(compactionPhase = "idle")
        assertEquals("待命", botTopBarRuntimeTitle(idleBot, "待命"))

        val status = composerStatus(botRuntime)
        assertEquals(0.75f, status.contextProgress)
        assertEquals(ContextUsageSeverity.Elevated, status.severity)
        assertNotNull(status.contextLabel)
    }

    @Test
    fun parsesAsyncDecisionsAndBuildsRespondPayloads() {
        val raw = Json.parseToJsonElement(
            """
            {
              "revision": 15,
              "enabled": true,
              "botId": "default",
              "name": "Orbis Bot",
              "homeDir": "/tmp/bot",
              "status": "running",
              "soul": "Rule",
              "memory": "",
              "items": [],
              "asyncDecisions": [
                {
                  "decisionId": "dec-1",
                  "title": "是否同步修改 Android",
                  "prompt": "我先修 iOS，你顺手定一下要不要一起改 Android",
                  "selectionMode": "multi",
                  "allowCustomInput": true,
                  "defaultHint": "默认先修 iOS",
                  "createdAt": 1000,
                  "updatedAt": 1002,
                  "options": [
                    {"id": "both", "label": "双端一起改", "description": "保持一致", "recommended": true, "tone": "primary"},
                    {"id": "ios_only", "label": "先只改 iOS"}
                  ]
                }
              ],
              "bots": [
                {"id": "default", "name": "Orbis Bot", "enabled": true, "status": "running", "runtimeId": "orbis-bot", "asyncDecisionCount": 1},
                {"id": "coder", "name": "Coder", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:coder"}
              ]
            }
            """.trimIndent(),
        ).jsonObject

        val snap = parseHostBotSnapshot(raw)
        assertNotNull(snap)
        assertEquals(1, snap!!.asyncDecisions.size)
        val card = snap.asyncDecisions.first()
        assertEquals("dec-1", card.decisionId)
        assertTrue(card.isMultiSelect)
        assertEquals("默认先修 iOS", card.defaultHint)
        assertEquals(2, card.options.size)
        assertTrue(card.options[0].recommended)
        assertEquals(1, snap.bots.first().asyncDecisionCount)

        // Switching to an uncached Bot clears asyncDecisions
        val switched = projectOptimisticBotSelection(RemoteState(botSnapshot = snap), "coder")
        assertTrue(switched.nextState.botSnapshot!!.asyncDecisions.isEmpty())

        val selectPayload = buildHostBotDecisionRespondPayload(
            v = PROTOCOL_VERSION,
            reqId = "req-1",
            decisionId = "dec-1",
            action = "select",
            optionIds = listOf("both", "ios_only"),
            botId = "default",
        )
        assertEquals("host.bot.decision.respond", selectPayload["type"]?.jsonPrimitive?.content)
        assertEquals("dec-1", selectPayload["decisionId"]?.jsonPrimitive?.content)
        assertEquals("select", selectPayload["action"]?.jsonPrimitive?.content)
        assertEquals(2, selectPayload["optionIds"]?.jsonArray?.size)

        val customPayload = buildHostBotDecisionRespondPayload(
            v = PROTOCOL_VERSION,
            reqId = "req-2",
            decisionId = "dec-1",
            action = "custom",
            note = "顺便检查桌面端",
            botId = "default",
        )
        assertEquals("custom", customPayload["action"]?.jsonPrimitive?.content)
        assertEquals("顺便检查桌面端", customPayload["note"]?.jsonPrimitive?.content)
        assertNull(customPayload["optionIds"])

        val dismissPayload = buildHostBotDecisionRespondPayload(
            v = PROTOCOL_VERSION,
            reqId = "req-3",
            decisionId = "dec-1",
            action = "dismiss",
        )
        assertEquals("dismiss", dismissPayload["action"]?.jsonPrimitive?.content)
        assertNull(dismissPayload["optionIds"])
    }

    @Test
    fun resolveBotTopBarModelAndThinkingSuppressesStandbyExternalAndUnreadyFallbacks() {
        val engines = listOf(
            BotEngineOptionUi(kind = "orbis", label = "Orbis Bot", ready = true),
            BotEngineOptionUi(kind = "codex", label = "Codex", ready = true),
            BotEngineOptionUi(kind = "claude", label = "Claude Code", ready = false, reason = "未安装 CLI"),
        )
        val codexStandbySnap = HostBotSnapshotUi(
            revision = 2,
            enabled = true,
            name = "Orbis Bot",
            engineKind = "codex",
            availableEngines = engines,
            modelLabel = "Codex",
            modelReady = true,
            // Simulates both omitted wire thinkingLevel (parsed default "medium") and old Host v0.1.34 ("off").
            thinkingLevel = "off",
        )
        assertEquals(
            "Codex" to null,
            resolveBotTopBarModelAndThinking(codexStandbySnap, liveModelLabel = null, liveThinkingLevel = null),
        )
        assertEquals(
            "Codex" to null,
            resolveBotTopBarModelAndThinking(
                codexStandbySnap.copy(thinkingLevel = "medium"),
                liveModelLabel = null,
                liveThinkingLevel = null,
            ),
        )
        // Live runtime sessionModel overrides once Codex session starts and reports actual model + effort.
        assertEquals(
            "gpt-5.4" to "high",
            resolveBotTopBarModelAndThinking(codexStandbySnap, liveModelLabel = "gpt-5.4", liveThinkingLevel = "high"),
        )

        // Unready external engine hides snapshot modelLabel & thinkingLevel next to unavailability summary.
        val unreadyClaudeSnap = codexStandbySnap.copy(engineKind = "claude", modelLabel = "Claude Code", modelReady = false)
        assertEquals(
            null to null,
            resolveBotTopBarModelAndThinking(unreadyClaudeSnap, liveModelLabel = null, liveThinkingLevel = null),
        )

        // Unready Orbis engine (no provider credentials configured) never leaks dummy "off" or stale modelLabel.
        val unreadyOrbisSnap = codexStandbySnap.copy(
            engineKind = "orbis",
            modelLabel = "stale/model",
            modelReady = false,
            thinkingLevel = "off",
        )
        assertEquals(
            null to null,
            resolveBotTopBarModelAndThinking(unreadyOrbisSnap, liveModelLabel = null, liveThinkingLevel = null),
        )

        // Ready Orbis engine displays configured modelLabel + thinkingLevel even before live sessionModel arrives,
        // while optimistic uncached switch (modelLabel == null) avoids flashing a bare thinking badge.
        val readyOrbisSnap = codexStandbySnap.copy(
            engineKind = "orbis",
            modelLabel = "Claude Sonnet 4.5",
            modelReady = true,
            thinkingLevel = "medium",
        )
        assertEquals(
            "Claude Sonnet 4.5" to "medium",
            resolveBotTopBarModelAndThinking(readyOrbisSnap, liveModelLabel = null, liveThinkingLevel = null),
        )
        assertEquals(
            null to null,
            resolveBotTopBarModelAndThinking(readyOrbisSnap.copy(modelLabel = null), liveModelLabel = null, liveThinkingLevel = null),
        )
    }

    // ADR-0118 BOT-SCHED-06: Negotiates host.bot.schedules.v1 without breaking v0.1.34 Hosts,
    // and tracks/resets supportsHostBotSchedules across device.ready, disconnect, and host.offline.
    @Test
    fun negotiatesHostBotSchedulesFeatureAndTracksRemoteStateSupport() {
        assertEquals("host.bot.schedules.v1", HOST_FEATURE_BOT_SCHEDULES)

        val oldHostV0134 = buildJsonObject {
            put("type", "device.ready")
            put("protocolVersion", PROTOCOL_VERSION)
            put("dshDesktop", JsonNull)
            put("hostFeatures", buildJsonArray { add("device.features"); add("host.bot.v2") })
            put("deviceFeatures", buildJsonArray { add("device.features"); add("host.bot.v2") })
        }
        assertTrue(readyAdmitsHostBot(oldHostV0134))
        assertFalse(readyAdmitsHostBotSchedules(oldHostV0134))
        assertFalse(HOST_FEATURE_BOT_SCHEDULES in deviceAgentFeatures(oldHostV0134))
        assertTrue(requestedAgentFeatures(oldHostV0134).isEmpty())

        val unnegotiatedNewHost = buildJsonObject {
            put("type", "device.ready")
            put("protocolVersion", PROTOCOL_VERSION)
            put("dshDesktop", JsonNull)
            put("hostFeatures", buildJsonArray {
                add("device.features")
                add("host.bot.v2")
                add("host.bot.schedules.v1")
            })
            put("deviceFeatures", buildJsonArray {
                add("device.features")
                add("host.bot.v2")
            })
        }
        assertFalse(readyAdmitsHostBotSchedules(unnegotiatedNewHost))
        assertTrue(HOST_FEATURE_BOT_SCHEDULES in deviceAgentFeatures(unnegotiatedNewHost))
        assertTrue(HOST_FEATURE_BOT_SCHEDULES in requestedAgentFeatures(unnegotiatedNewHost))

        val negotiatedNewHost = buildJsonObject {
            put("type", "device.ready")
            put("protocolVersion", PROTOCOL_VERSION)
            put("dshDesktop", JsonNull)
            put("hostFeatures", buildJsonArray {
                add("device.features")
                add("host.bot.v2")
                add("host.bot.schedules.v1")
            })
            put("deviceFeatures", buildJsonArray {
                add("device.features")
                add("host.bot.v2")
                add("host.bot.schedules.v1")
            })
        }
        assertTrue(readyAdmitsHostBot(negotiatedNewHost))
        assertTrue(readyAdmitsHostBotSchedules(negotiatedNewHost))
        assertTrue(requestedAgentFeatures(negotiatedNewHost).isEmpty())

        val reducer = RelayReducer(publishHome = false)
        val admittedState = reducer.reduce(
            RemoteState(hostId = "h1", e2eReady = true),
            negotiatedNewHost.toString(),
            negotiatedNewHost,
            channel = "e2e",
        )
        assertTrue(admittedState.supportsHostBot)
        assertTrue(admittedState.supportsHostBotSchedules)

        val reconnecting = admittedState.markReconnecting()
        assertFalse(reconnecting.supportsHostBot)
        assertFalse(reconnecting.supportsHostBotSchedules)

        val offlineMsg = buildJsonObject {
            put("type", "host.offline")
            put("protocolVersion", PROTOCOL_VERSION)
        }
        val offlineState = reducer.reduce(admittedState, offlineMsg.toString(), offlineMsg, channel = "e2e")
        assertFalse(offlineState.supportsHostBot)
        assertFalse(offlineState.supportsHostBotSchedules)

        val legacyReduced = reducer.reduce(admittedState, oldHostV0134.toString(), oldHostV0134, channel = "e2e")
        assertTrue(legacyReduced.supportsHostBot)
        assertFalse(legacyReduced.supportsHostBotSchedules)
    }

    // ADR-0118: Parses BotSchedule & recentRuns, preserves schedules across non-selected Bot pushes,
    // formats schedule summaries with zero middle dots, and serializes strict host.bot.control payloads.
    @Test
    fun parsesBotSchedulesPreservesNonSelectedMergesFormatsWithoutMiddleDotsAndBuildsControlPayloads() {
        val snapJson = Json.parseToJsonElement(
            """
            {
              "revision": 12,
              "enabled": true,
              "botId": "default",
              "name": "Orbis Bot",
              "homeDir": "/Users/test/.orbis/bot/home",
              "status": "idle",
              "items": [],
              "bots": [
                { "id": "default", "name": "Orbis Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot", "isDefault": true },
                { "id": "ops", "name": "巡检专员", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:ops", "isDefault": false }
              ],
              "schedules": [
                {
                  "id": "sched-morning",
                  "name": "晨间单测巡检",
                  "enabled": true,
                  "triggerKind": "recurring",
                  "expression": "0 9 * * 1-5",
                  "onceAt": null,
                  "timezone": "America/Los_Angeles",
                  "preset": "weekdays",
                  "hour": 9,
                  "minute": 0,
                  "actionKind": "foreman",
                  "prompt": "检查 main 分支单测与脏工作树",
                  "precheckCommand": "git status --porcelain | grep -q .",
                  "precheckTimeoutSeconds": 60,
                  "missedRunGraceMinutes": 120,
                  "nextRunAt": 1797699600000,
                  "lastRunAt": 1797613200000,
                  "lastRunStatus": "skipped_precheck",
                  "consecutiveFailures": 0,
                  "recentRuns": [
                    {
                      "runId": "run-1",
                      "trigger": "scheduled",
                      "status": "skipped_precheck",
                      "scheduledFor": 1797613200000,
                      "startedAt": 1797613201000,
                      "finishedAt": 1797613201200,
                      "summary": "干净工作树跳过",
                      "exitCode": 1
                    },
                    {
                      "runId": "run-0",
                      "trigger": "manual",
                      "status": "succeeded",
                      "scheduledFor": 1797526800000,
                      "startedAt": 1797526800500,
                      "finishedAt": 1797526810000,
                      "itemId": "item-9",
                      "sessionId": "sess-9"
                    }
                  ],
                  "createdAt": 1797000000000,
                  "updatedAt": 1797613201200
                }
              ]
            }
            """.trimIndent(),
        ).jsonObject

        val parsed = requireNotNull(parseHostBotSnapshot(snapJson))
        assertEquals(1, parsed.schedules.size)
        val sched = parsed.schedules.single()
        assertEquals("sched-morning", sched.id)
        assertEquals("晨间单测巡检", sched.name)
        assertEquals("weekdays", sched.preset)
        assertEquals(9, sched.hour)
        assertEquals(0, sched.minute)
        assertEquals("America/Los_Angeles", sched.timezone)
        assertEquals("foreman", sched.actionKind)
        assertEquals("git status --porcelain | grep -q .", sched.precheckCommand)
        assertEquals("skipped_precheck", sched.lastRunStatus)
        assertEquals(2, sched.recentRuns.size)
        assertEquals("scheduled", sched.recentRuns[0].trigger)
        assertEquals(1, sched.recentRuns[0].exitCode)
        assertEquals("manual", sched.recentRuns[1].trigger)
        assertEquals("succeeded", sched.recentRuns[1].status)
        assertEquals("item-9", sched.recentRuns[1].itemId)

        // Formatting across presets and paused/auto-disabled states: strictly zero '·' middle dots!
        val refNowMs = 1797613200000L
        val samples = listOf(
            sched,
            sched.copy(preset = "hourly", minute = 5),
            sched.copy(preset = "daily", hour = 21, minute = 30),
            sched.copy(preset = "weekly", dayOfWeek = 0, hour = 10, minute = 15),
            sched.copy(preset = "weekly", dayOfWeek = 5, hour = 18, minute = 0),
            sched.copy(triggerKind = "once", preset = "once", onceAt = 1797699600000L),
            sched.copy(preset = "custom", expression = "*/15 * * * *"),
            sched.copy(enabled = false),
            sched.copy(enabled = false, autoDisabledReason = "consecutive_failures"),
        )
        for (sample in samples) {
            val summary = formatBotScheduleSummary(sample, nowMs = refNowMs)
            assertTrue(summary.isNotBlank())
            assertFalse("Summary must contain zero '·' separators: $summary", summary.contains("·"))
        }
        assertEquals(L10n.tr("前置跳过"), botScheduleStatusLabel("skipped_precheck"))
        assertEquals(L10n.tr("执行成功"), botScheduleStatusLabel("succeeded"))
        assertEquals(L10n.tr("执行失败"), botScheduleStatusLabel("failed"))
        assertEquals(L10n.tr("休眠错过"), botScheduleStatusLabel("missed"))
        assertEquals(L10n.tr("运行中"), botScheduleStatusLabel("running"))
        assertEquals(L10n.tr("连续失败已自动暂停"), botScheduleStatusLabel("failed", enabled = false, autoDisabledReason = "5x"))

        // Non-selected bot snapshot broadcast must preserve curSnap.schedules while caching the other bot's schedules.
        val initialState = RemoteState(
            selectedRuntimeId = "orbis-bot",
            botSnapshot = parsed,
            botSnapshotsById = mapOf("default" to parsed),
        )
        val nonSelectedPush = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "snapshot": {
                "revision": 3,
                "enabled": true,
                "botId": "ops",
                "isDefault": false,
                "name": "巡检专员",
                "homeDir": "/Users/test/.orbis/bots/ops",
                "status": "idle",
                "items": [],
                "schedules": [
                  {
                    "id": "sched-ops",
                    "name": "夜间构建",
                    "enabled": true,
                    "triggerKind": "recurring",
                    "expression": "30 2 * * *",
                    "onceAt": null,
                    "timezone": "UTC",
                    "preset": "daily",
                    "hour": 2,
                    "minute": 30,
                    "actionKind": "command",
                    "command": "pnpm test",
                    "nextRunAt": 1797720000000,
                    "createdAt": 1797000000000,
                    "updatedAt": 1797000000000
                  }
                ],
                "bots": [
                  { "id": "default", "name": "Orbis Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot", "isDefault": true },
                  { "id": "ops", "name": "巡检专员", "enabled": true, "status": "running", "runtimeId": "orbis-bot:ops", "isDefault": false }
                ]
              }
            }
            """.trimIndent(),
        ).jsonObject

        val afterPush = requireNotNull(reduceHostBotWireMessage(initialState, nonSelectedPush, null, "err", "default"))
        assertEquals("default", afterPush.nextState.botSnapshot?.botId)
        assertEquals(listOf("sched-morning"), afterPush.nextState.botSnapshot?.schedules?.map { it.id })
        assertEquals(listOf("sched-ops"), afterPush.nextState.botSnapshotsById["ops"]?.schedules?.map { it.id })

        // Switching to uncached bot clears schedules; switching to cached ops bot retains its schedules.
        val uncachedState = initialState.copy(
            botSnapshot = parsed.copy(
                bots = parsed.bots + BotSummaryUi(id = "fresh", name = "新总管", runtimeId = "orbis-bot:fresh"),
            ),
        )
        val uncachedSwitch = projectOptimisticBotSelection(uncachedState, "fresh")
        assertTrue(uncachedSwitch.nextState.botSnapshot!!.schedules.isEmpty())
        val cachedSwitch = projectOptimisticBotSelection(afterPush.nextState, "ops")
        assertEquals(listOf("sched-ops"), cachedSwitch.nextState.botSnapshot?.schedules?.map { it.id })

        // Serialization for upsert_schedule, toggle_schedule, run_schedule_now, delete_schedule:
        val upsertReq = buildBotScheduleControlPayload(
            v = PROTOCOL_VERSION,
            reqId = "req-upsert",
            action = "upsert_schedule",
            botId = "default",
            schedule = BotScheduleUpsertDraft(
                name = "晨间单测巡检",
                enabled = true,
                triggerKind = "recurring",
                preset = "weekdays",
                expression = botSchedulePresetCronExpression("weekdays", 9, 0),
                hour = 9,
                minute = 0,
                timezone = "America/Los_Angeles",
                actionKind = "worker",
                prompt = "运行回归测试",
                agentKind = "codex",
                worktreeMode = "isolated",
                cwd = "/repo/app",
                precheckCommand = "git status --porcelain | grep -q .",
            ),
        )
        assertEquals("host.bot.control", upsertReq["type"]?.jsonPrimitive?.content)
        assertEquals("upsert_schedule", upsertReq["action"]?.jsonPrimitive?.content)
        assertEquals("default", upsertReq["botId"]?.jsonPrimitive?.content)
        assertFalse("scheduleId" in upsertReq)
        assertFalse("enabled" in upsertReq)
        val schedObj = upsertReq.getValue("schedule").jsonObject
        assertFalse("id" in schedObj)
        assertEquals("晨间单测巡检", schedObj["name"]?.jsonPrimitive?.content)
        assertEquals("0 9 * * 1-5", schedObj["expression"]?.jsonPrimitive?.content)
        assertEquals("weekdays", schedObj["preset"]?.jsonPrimitive?.content)
        assertEquals("worker", schedObj["actionKind"]?.jsonPrimitive?.content)
        assertEquals("codex", schedObj["agentKind"]?.jsonPrimitive?.content)
        assertEquals("isolated", schedObj["worktreeMode"]?.jsonPrimitive?.content)

        // Updating an existing schedule to once + command clears nullable recurring/prompt/agent fields via JsonNull.
        val updateOnceReq = buildBotScheduleControlPayload(
            v = PROTOCOL_VERSION,
            reqId = "req-update-once",
            action = "upsert_schedule",
            schedule = BotScheduleUpsertDraft(
                id = "sched-morning",
                name = "一次性脚本",
                triggerKind = "once",
                preset = "once",
                onceAt = 1800000000000L,
                expression = "",
                actionKind = "command",
                command = "echo ok",
                prompt = "",
                agentKind = "",
                precheckCommand = "",
            ),
        )
        val updObj = updateOnceReq.getValue("schedule").jsonObject
        assertEquals("sched-morning", updObj["id"]?.jsonPrimitive?.content)
        assertEquals("once", updObj["triggerKind"]?.jsonPrimitive?.content)
        assertEquals(1800000000000L, updObj["onceAt"]?.jsonPrimitive?.long)
        assertTrue(updObj["expression"] is JsonNull)
        assertTrue(updObj["prompt"] is JsonNull)
        assertTrue(updObj["agentKind"] is JsonNull)
        assertTrue(updObj["precheckCommand"] is JsonNull)

        val toggleReq = buildBotScheduleControlPayload(
            v = PROTOCOL_VERSION,
            reqId = "req-toggle",
            action = "toggle_schedule",
            botId = "default",
            scheduleId = "sched-morning",
            enabled = false,
        )
        assertEquals("toggle_schedule", toggleReq["action"]?.jsonPrimitive?.content)
        assertEquals("sched-morning", toggleReq["scheduleId"]?.jsonPrimitive?.content)
        assertEquals(false, toggleReq["enabled"]?.jsonPrimitive?.boolean)
        assertFalse("schedule" in toggleReq)

        val runNowReq = buildBotScheduleControlPayload(
            v = PROTOCOL_VERSION,
            reqId = "req-run",
            action = "run_schedule_now",
            scheduleId = "sched-morning",
        )
        assertEquals("run_schedule_now", runNowReq["action"]?.jsonPrimitive?.content)
        assertEquals("sched-morning", runNowReq["scheduleId"]?.jsonPrimitive?.content)
        assertFalse("enabled" in runNowReq)
        assertFalse("schedule" in runNowReq)

        val deleteReq = buildBotScheduleControlPayload(
            v = PROTOCOL_VERSION,
            reqId = "req-del",
            action = "delete_schedule",
            botId = "ops",
            scheduleId = "sched-ops",
        )
        assertEquals("delete_schedule", deleteReq["action"]?.jsonPrimitive?.content)
        assertEquals("ops", deleteReq["botId"]?.jsonPrimitive?.content)
        assertEquals("sched-ops", deleteReq["scheduleId"]?.jsonPrimitive?.content)
        assertFalse("enabled" in deleteReq)
        assertFalse("schedule" in deleteReq)

        // Independent schedule control responses (bot-sched-*) apply snapshot & bump botResultSequence
        // even when a separate foreground pendingReqId is in flight, without clobbering pendingReqId.
        val busyState = initialState.copy(botBusy = true, botResultSequence = 4)
        val schedResultMsg = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.result",
              "requestId": "bot-sched-42",
              "status": "applied",
              "message": "已暂停「晨间单测巡检」",
              "snapshot": {
                "revision": 5,
                "enabled": true,
                "botId": "default",
                "isDefault": true,
                "name": "Orbis Bot",
                "homeDir": "/Users/test/.orbis/bot",
                "status": "idle",
                "items": [],
                "schedules": []
              }
            }
            """.trimIndent(),
        ).jsonObject
        val reducedWhileBusy = requireNotNull(
            reduceHostBotWireMessage(busyState, schedResultMsg, "host-bot:cfg-inflight", "err", "default"),
        )
        assertEquals("host-bot:cfg-inflight", reducedWhileBusy.nextPendingReqId)
        assertTrue(reducedWhileBusy.nextState.botBusy)
        assertEquals("applied", reducedWhileBusy.nextState.botLastResultStatus)
        assertEquals(5, reducedWhileBusy.nextState.botResultSequence)
        assertTrue(reducedWhileBusy.nextState.botSnapshot!!.schedules.isEmpty())

        val schedProtocolErr = Json.parseToJsonElement(
            """
            {
              "type": "protocol.error",
              "requestId": "bot-sched-43",
              "code": "invalid_request",
              "message": "无效的周期表达式"
            }
            """.trimIndent(),
        ).jsonObject
        assertTrue(schedProtocolErr.isTrackedBotError())
        val reducedProtocolErr = requireNotNull(
            reduceHostBotWireMessage(reducedWhileBusy.nextState, schedProtocolErr, "host-bot:cfg-inflight", "err", "default"),
        )
        assertEquals("host-bot:cfg-inflight", reducedProtocolErr.nextPendingReqId)
        assertEquals("error", reducedProtocolErr.nextState.botLastResultStatus)
        assertEquals(6, reducedProtocolErr.nextState.botResultSequence)
        assertEquals("无效的周期表达式", reducedProtocolErr.nextState.botError)
    }
}
