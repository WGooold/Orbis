package com.orbising.orbis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class BotStartupTest {
    private val snap = HostBotSnapshotUi(runtimeId = "orbis-bot", sessionId = "main")

    // A restored native chat or a provisional runtime is not the selected Bot's first page.
    @Test fun onlyOneRevealThroughHandshakeWakeSelectionAndProjection() {
        val frames = mutableListOf<AppStartupDestination>()
        fun frame(state: RemoteState, paired: Boolean? = true, confirmed: Boolean = false,
                  pending: Boolean = false, rows: Boolean = false) {
            val runtime = resolveEffectiveBotRuntime(state.runtimes, state.botSnapshot)
            val bound = runtime != null && state.ownsBotComposer(runtime.runtimeId, runtime.sessionId)
            val phase = resolveBotChatPresentationPhase(bound, runtime != null, state.e2eReady,
                state.supportsHostBot, state.botSnapshot, state.botBusy, state.botError)
            assertNotEquals(BotChatPresentationPhase.ColdEmpty, phase)
            assertTrue(state.prefersBotHome(OrbisAppMode.Bot))
            frames += resolveAppStartupDestination(paired, OrbisAppMode.Bot, state.homeDirectoryReceived,
                state.supportsHostBot, state.botSnapshot, phase == BotChatPresentationPhase.ActiveChat &&
                    !state.botBusy && botFirstPageReady(rows, pending, confirmed, false))
        }
        frame(RemoteState(), paired = null)
        val secured = RemoteState(e2eReady = true, selectedRuntimeId = "native")
        frame(secured)
        val admitted = secured.copy(homeDirectoryReceived = true, supportsHostBot = true)
        frame(admitted)
        val wire = Json.parseToJsonElement("""{
            "type":"host.bot.snapshot", "requestId":"startup", "snapshot":{
              "revision":1,"enabled":true,"name":"Bot","homeDir":"/tmp","status":"idle",
              "runtimeId":"orbis-bot","sessionId":"main"
            }}""").jsonObject
        val warming = requireNotNull(reduceHostBotWireMessage(admitted, wire, null, "error", "default")).nextState
        frame(warming)
        frame(warming.copy(botBusy = true))
        val rt = requireNotNull(warming.runtimes["orbis-bot"])
        val bound = warming.copy(selectedRuntimeId = rt.runtimeId)
        frame(bound)
        frame(bound, confirmed = true, pending = true)
        frame(bound, confirmed = true, rows = true)
        assertEquals(List(7) { AppStartupDestination.Loading } + AppStartupDestination.Bot, frames)
    }

    @Test fun confirmedFallbacksAndEmptyPage() {
        fun route(paired: Boolean?, mode: OrbisAppMode = OrbisAppMode.Bot, known: Boolean = false,
                  supports: Boolean = false, snapshot: HostBotSnapshotUi? = null) =
            resolveAppStartupDestination(paired, mode, known, supports, snapshot, false)
        assertEquals(AppStartupDestination.Loading, route(null, OrbisAppMode.Classic))
        assertEquals(AppStartupDestination.Pairing, route(false))
        assertEquals(AppStartupDestination.Classic, route(true, OrbisAppMode.Classic))
        assertEquals(AppStartupDestination.Classic, route(true, known = true))
        assertEquals(AppStartupDestination.Classic, route(true, known = true, supports = true, snapshot = snap.copy(enabled = false)))
        assertEquals(BotChatPresentationPhase.ColdEmpty,
            resolveBotChatPresentationPhase(false, false, true, true, HostBotSnapshotUi(), false, null))
        assertFalse(botFirstPageReady(false, false, false, false))
        assertTrue(botFirstPageReady(false, false, true, false))
        assertTrue(botFirstPageReady(true, false, false, false))
        assertTrue(botFirstPageReady(false, false, false, true))
    }

    @Test fun confirmedClassicSurvivesReconnectAndReadmissionUntilFreshSnapshot() {
        val fresh = RemoteState(hostId = "one", homeDirectoryReceived = true)
        val disabled = fresh.copy(supportsHostBot = true, botSnapshot = snap.copy(enabled = false))
        for (classic in listOf(fresh, disabled)) {
            assertFalse(classic.prefersBotHome(OrbisAppMode.Bot))
            val disconnected = classic.markReconnecting()
            assertFalse(disconnected.prefersBotHome(OrbisAppMode.Bot))
            assertFalse(disconnected.supportsHostBot)
            val admitted = disconnected.copy(e2eReady = true, supportsHostBot = true,
                homeDirectoryReceived = true, botSnapshot = null)
            assertFalse(admitted.prefersBotHome(OrbisAppMode.Bot))
            val enabled = snapshotReply(HostBotRequests(), admitted, "read")
            assertTrue(enabled.prefersBotHome(OrbisAppMode.Bot))
            assertFalse(enabled.prefersBotHome(OrbisAppMode.Classic))
            assertTrue(enabled.markReconnecting().prefersBotHome(OrbisAppMode.Bot))
        }
        assertTrue(RemoteState(hostId = "two").prefersBotHome(OrbisAppMode.Bot))
    }

    private fun snapshotReply(requests: HostBotRequests, state: RemoteState, id: String): RemoteState {
        val message = Json.parseToJsonElement("""{"type":"host.bot.snapshot","requestId":"$id",
          "snapshot":{"revision":1,"enabled":true,"name":"Bot","homeDir":"/tmp","status":"idle"}}""").jsonObject
        return requests.receive(state, message, "default", "fallback") { fail() }!!.nextState
    }

    @Test fun initialReadOwnsOnlyItsSendFailureAndProtocolRejection() {
        val requests = HostBotRequests()
        val initial = RemoteState(e2eReady = true, supportsHostBot = true, homeDirectoryReceived = true)
        fun reject(state: RemoteState, id: String): RemoteState {
            val error = Json.parseToJsonElement("""{"type":"protocol.error","requestId":"$id","message":"denied"}""").jsonObject
            return requests.receive(state, error, "default", "fallback") { fail() }!!.nextState
        }
        val first = "host-bot:read:1"
        assertTrue(requests.beginInitialRead(first))
        assertFalse(requests.beginInitialRead("duplicate"))
        val failed = requests.failInitialRead(initial, first, "not sent")
        assertEquals("not sent", failed.botError)
        assertEquals(BotChatPresentationPhase.Error,
            resolveBotChatPresentationPhase(false, false, true, true, null, failed.botBusy, failed.botError))
        val retry = "host-bot:read:2"
        assertTrue(requests.beginInitialRead(retry))
        assertNull(reject(initial, first).botError)
        assertNull(reject(initial, "host-bot:read:other").botError)
        assertEquals("denied", reject(initial, retry).botError)
        val third = "host-bot:read:3"
        assertTrue(requests.beginInitialRead(third))
        val recovered = snapshotReply(requests, initial, third)
        assertNotNull(recovered.botSnapshot)
        assertNull(reject(recovered, third).botError)
        assertNull(requests.failInitialRead(recovered, third, "timeout").botError)
        assertTrue(requests.beginInitialRead("host-bot:read:4"))
        requests.reset()
        assertNull(reject(initial, "host-bot:read:4").botError)
    }

    @Test fun classicFallbackWaitsForInitialRestoreAndRecreationDoesNotRearmGate() {
        val gate = AppStartupGate()
        assertTrue(gate.pending(true, OrbisAppMode.Bot))
        fun route(restoring: Boolean) = resolveAppStartupDestination(true, OrbisAppMode.Bot, true,
            false, null, false, classicRestorePending = restoring)
        assertEquals(AppStartupDestination.Loading, route(true))
        assertEquals(AppStartupDestination.Classic, route(false))
        gate.finish()
        assertFalse(gate.pending(true, OrbisAppMode.Bot))
        assertFalse(AppStartupGate().pending(false, OrbisAppMode.Bot))
        assertFalse(AppStartupGate().pending(true, OrbisAppMode.Classic))
        assertTrue(AppStartupGate().pending(true, OrbisAppMode.Bot))
    }

    @Test fun authenticatedDirectoryAndHostOfflineKeepLastDestinationWithoutGrantingPermissions() {
        val reducer = RelayReducer()
        val ready = """{"type":"device.ready","deviceId":"phone","protocolVersion":$PROTOCOL_VERSION,
            "runtimes":[],"hostFeatures":["$HOST_FEATURE_BOT"],"deviceFeatures":["$HOST_FEATURE_BOT"]}"""
        val unsupported = reducer.reduce(RemoteState(hostId = "h", e2eReady = true),
            """{"type":"device.ready","deviceId":"phone","runtimes":[]}""", channel = "ctl")
        assertFalse(unsupported.prefersBotHome(OrbisAppMode.Bot))
        val offline = reducer.reduce(unsupported, """{"type":"host.offline","hostId":"h"}""")
        assertFalse(offline.homeDirectoryReceived)
        assertFalse(offline.supportsHostBot)
        assertFalse(offline.prefersBotHome(OrbisAppMode.Bot))
        val admitted = reducer.reduce(offline.copy(e2eReady = true), ready, channel = "ctl")
        assertTrue(admitted.supportsHostBot)
        assertFalse(admitted.prefersBotHome(OrbisAppMode.Bot))
        assertTrue(snapshotReply(HostBotRequests(), admitted, "new").prefersBotHome(OrbisAppMode.Bot))
    }

    @Test fun onlyCurrentProjectionErrorCanRevealTheErrorPage() {
        val graph = SessionGraph("main", displayVersion = 999)
        val identity = ChatPresentationIdentity("h", "bot", "main", 0)
        val messages = arrayListOf<ChatMessage>()
        fun input(source: SessionGraph = graph, rows: List<ChatMessage> = messages,
                  page: ChatPresentationIdentity = identity) = ChatPresentationRequest(
            page, rows, emptyMap(), emptyMap(), emptyMap(), source)
        val worker = ChatPresentationWorker()
        val failed = worker.peekOrResolveImmediate(input())
        val visibleError = failed.forInput(input())?.error
        assertFalse(visibleError.isNullOrBlank())
        assertTrue(botFirstPageReady(false, false, false, visibleError != null))
        assertNull(failed.forInput(input(rows = arrayListOf())))
        assertNull(failed.forInput(input(page = identity.copy(branch = 1))))
        val repaired = input(graph.copy(displayVersion = null))
        assertNull(failed.forInput(repaired))
        assertNull(worker.peekOrResolveImmediate(repaired).error)
    }
}
