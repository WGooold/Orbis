package com.orbising.orbis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class BotStartupTest {
    private val snap = HostBotSnapshotUi(runtimeId = "orbis-bot", sessionId = "main")

    // Local-first launch routing never blocks the shell on network handshakes,
    // while keeping phase != ColdEmpty until connected + confirmed so the welcome
    // screen never flashes before active chat.
    @Test fun localFirstLaunchNeverBlocksOnNetworkAndNeverFlashesColdEmpty() {
        val destinations = mutableListOf<AppStartupDestination>()
        fun step(state: RemoteState, paired: Boolean? = true): BotChatPresentationPhase {
            val runtime = resolveEffectiveBotRuntime(state.runtimes, state.botSnapshot)
            val bound = runtime != null && state.ownsBotComposer(runtime.runtimeId, runtime.sessionId)
            val phase = resolveBotChatPresentationPhase(
                bound, runtime != null, state.e2eReady, state.supportsHostBot, state.botSnapshot,
                state.botBusy, state.botError, disconnected = state.connection == RelayConnection.OFFLINE,
            )
            assertNotEquals(BotChatPresentationPhase.ColdEmpty, phase)
            assertTrue(state.prefersBotHome(OrbisAppMode.Bot))
            destinations += resolveAppStartupDestination(paired, OrbisAppMode.Bot, state.homeDirectoryReceived,
                state.supportsHostBot, state.botSnapshot)
            return phase
        }
        assertEquals(BotChatPresentationPhase.Disconnected, step(RemoteState(), paired = null))
        assertEquals(BotChatPresentationPhase.Disconnected, step(RemoteState(connection = RelayConnection.OFFLINE)))
        assertEquals(BotChatPresentationPhase.Loading, step(RemoteState(connection = RelayConnection.CONNECTING)))
        val secured = RemoteState(connection = RelayConnection.ONLINE, e2eReady = true, selectedRuntimeId = "native")
        assertEquals(BotChatPresentationPhase.Loading, step(secured))
        val admitted = secured.copy(homeDirectoryReceived = true, supportsHostBot = true)
        assertEquals(BotChatPresentationPhase.Loading, step(admitted))
        val wire = Json.parseToJsonElement("""{
            "type":"host.bot.snapshot", "requestId":"startup", "snapshot":{
              "revision":1,"enabled":true,"name":"Bot","homeDir":"/tmp","status":"idle",
              "runtimeId":"orbis-bot","sessionId":"main"
            }}""").jsonObject
        val warming = requireNotNull(reduceHostBotWireMessage(admitted, wire, null, "error", "default")).nextState
        assertEquals(BotChatPresentationPhase.Loading, step(warming))
        assertEquals(BotChatPresentationPhase.Loading, step(warming.copy(botBusy = true)))
        val rt = requireNotNull(warming.runtimes["orbis-bot"])
        val bound = warming.copy(selectedRuntimeId = rt.runtimeId)
        assertEquals(BotChatPresentationPhase.ActiveChat, step(bound))
        assertEquals(listOf(AppStartupDestination.Loading) + List(7) { AppStartupDestination.Bot }, destinations)
    }

    @Test fun confirmedFallbacksAndEmptyPage() {
        fun route(paired: Boolean?, mode: OrbisAppMode = OrbisAppMode.Bot, known: Boolean = false,
                  supports: Boolean = false, snapshot: HostBotSnapshotUi? = null) =
            resolveAppStartupDestination(paired, mode, known, supports, snapshot, false)
        assertEquals(AppStartupDestination.Loading, route(null, OrbisAppMode.Classic))
        assertEquals(AppStartupDestination.Pairing, route(false))
        assertEquals(AppStartupDestination.Classic, route(true, OrbisAppMode.Classic))
        assertEquals(AppStartupDestination.Bot, route(true, OrbisAppMode.Bot))
        assertEquals(AppStartupDestination.Classic, route(true, known = true))
        assertEquals(AppStartupDestination.Classic, route(true, known = true, supports = true, snapshot = snap.copy(enabled = false)))
        assertEquals(BotChatPresentationPhase.Disconnected,
            resolveBotChatPresentationPhase(false, false, false, false, null, false, null, disconnected = true))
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

    @Test fun classicFallbackResolvesDirectlyWithoutBlockingCover() {
        assertEquals(AppStartupDestination.Classic,
            resolveAppStartupDestination(true, OrbisAppMode.Bot, true, false, null, false))
        assertEquals(AppStartupDestination.Classic,
            resolveAppStartupDestination(true, OrbisAppMode.Classic, false, false, null, false))
        assertEquals(AppStartupDestination.Bot,
            resolveAppStartupDestination(true, OrbisAppMode.Bot, false, false, null, false))
        assertEquals(AppStartupDestination.Pairing,
            resolveAppStartupDestination(false, OrbisAppMode.Bot, false, false, null, false))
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
