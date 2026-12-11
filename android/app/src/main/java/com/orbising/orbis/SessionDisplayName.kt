package com.orbising.orbis

private const val SESSION_FALLBACK_NAME_MAX_LENGTH = 40
private val sessionFallbackWhitespace = Regex("\\s+")

internal fun RemoteState.runtimeDisplayName(runtime: RuntimeSummary): String =
    sessionDisplayName(runtime.directorySessionId ?: runtime.sessionId, runtime)

/** Shared by runtime cards, the session drawer, chat headers and offline history. */
internal fun RemoteState.sessionDisplayName(
    sessionId: String?,
    runtime: RuntimeSummary? = runtimes.values.firstOrNull {
        sessionId != null && (it.directorySessionId == sessionId || it.sessionId == sessionId)
    },
): String = resolveSessionDisplayName(
    sessionId,
    runtime,
    SessionGraph::firstUserMessageTitle,
    ::firstUserMessageTitle,
    L10n.tr("Session 已离线"),
)

private fun RemoteState.resolveSessionDisplayName(
    sessionId: String?,
    runtime: RuntimeSummary?,
    graphTitle: (SessionGraph) -> String?,
    liveTitle: (List<ChatMessage>) -> String?,
    unavailable: String,
): String {
    val catalogKey = runtime?.directorySessionId ?: sessionId
    val session = catalogKey?.let(sessions::get) ?: sessionId?.let(sessions::get)
    val explicitTitleClear = runtime?.sessionName == "" || session?.name == ""
    val nativeTitle = if (explicitTitleClear) null else {
        runtime?.sessionName?.trim()?.takeIf {
            it.isNotEmpty() && it != sessionId && it != runtime.sessionId &&
                it != runtime.directorySessionId && it != session?.sessionId
        } ?: session?.name?.trim()?.takeIf {
            it.isNotEmpty() && it != sessionId && it != session.sessionId &&
                it != runtime?.sessionId && it != runtime?.directorySessionId
        }
    }
    if (nativeTitle != null) return nativeTitle
    val unreconciledRuntimeClear = runtime?.sessionName == "" && session?.name != ""
    if (!unreconciledRuntimeClear) {
        session?.cachedDisplayName?.trim()?.takeIf(String::isNotEmpty)?.let { return it }
    }
    return session?.firstMessage?.let(::sessionMessagePreview)
        ?: catalogKey?.let { key ->
            if (runtime != null && (sessionId == runtime.sessionId || sessionId == runtime.directorySessionId)) {
                sessionGraphForRuntime(runtime.runtimeId)
            } else {
                sessionGraphForSession(key)
            }
        }?.let(graphTitle)
        ?: runtime?.let { active ->
            conversations[active.runtimeId]
                ?.takeIf { conv ->
                    conv.streamingSessionId == null ||
                        conv.streamingSessionId == active.sessionId ||
                        conv.streamingSessionId == active.directorySessionId
                }
                ?.let { conv -> liveTitle(conv.messages) }
        }
        ?: session?.sessionId?.trim()?.takeIf(String::isNotEmpty)
        ?: sessionId?.trim()?.takeIf(String::isNotEmpty)
        ?: runtime?.runtimeId
        ?: unavailable
}

/** One background drawer worker owns these bounded, content-dependent title results. */
internal class SessionTitleCache(
    private val projectGraph: (SessionGraph) -> String? = SessionGraph::firstUserMessageTitle,
) {
    private class GraphTitle(val graph: SessionGraph, val title: String?)
    private class LiveTitle(val messages: List<ChatMessage>, val title: String?)
    private val graphs = mutableMapOf<String, GraphTitle>()
    private val live = mutableMapOf<String, LiveTitle>()

    fun resolve(state: RemoteState, sessionId: String?, runtime: RuntimeSummary?, language: AppLanguage = AppLocalization.language): String {
        var usedGraph = false
        var usedLive = false
        val graphKey = runtime?.directorySessionId ?: sessionId?.let { state.sessionGraphKey(runtime?.runtimeId, it) }
        val result = state.resolveSessionDisplayName(sessionId, runtime, { graph ->
            usedGraph = true
            val key = graphKey ?: graph.sessionId
            val old = graphs[key]
            if (old != null && old.graph.entries === graph.entries && old.graph.display === graph.display &&
                old.graph.cursor.leafId == graph.cursor.leafId && old.graph.displayWindowStart == graph.displayWindowStart) {
                old.title.also { graphs[key] = GraphTitle(graph, it) }
            } else {
                projectGraph(graph).also { graphs[key] = GraphTitle(graph, it) }
            }
        }, { messages ->
            usedLive = true
            val key = requireNotNull(runtime).runtimeId
            val old = live[key]
            if (old != null && old.messages === messages) old.title
            else firstUserMessageTitle(messages).also { live[key] = LiveTitle(messages, it) }
        }, L10n.format("Session 已离线", language = language))
        if (!usedGraph) graphKey?.let(graphs::remove)
        if (!usedLive) runtime?.runtimeId?.let(live::remove)
        return result
    }

    fun retain(state: RemoteState?) {
        graphs.keys.retainAll(state?.sessionGraphs?.keys.orEmpty())
        live.keys.retainAll(state?.runtimes?.keys.orEmpty())
    }

    fun clear() { graphs.clear(); live.clear() }
}

/** Only title corrections (and optionally row counts) can make a transcript affect a catalog. */
internal fun catalogTranscriptChanged(previous: RemoteState, current: RemoteState,
                                      titles: SessionTitleCache, counts: Boolean): Boolean {
    if (previous.conversations === current.conversations && previous.sessionGraphs === current.sessionGraphs) return false
    if (previous.conversations !== current.conversations) current.runtimes.values.forEach { runtime ->
        val old = previous.conversations[runtime.runtimeId]
        val next = current.conversations[runtime.runtimeId]
        if (old !== next) {
            if (counts && old?.messages?.size != next?.messages?.size) return true
            val key = runtime.directorySessionId ?: runtime.sessionId
            if (titles.resolve(previous, key, runtime) != titles.resolve(current, key, runtime)) return true
        }
    }
    if (previous.sessionGraphs !== current.sessionGraphs) {
        val runtimes = current.runtimes.values.groupBy { it.directorySessionId ?: it.sessionId }
        (previous.sessionGraphs.keys + current.sessionGraphs.keys).forEach { id ->
            if (previous.sessionGraphs[id] !== current.sessionGraphs[id]) {
                val candidates = runtimes[id].orEmpty()
                if (candidates.isEmpty()) {
                    if (titles.resolve(previous, id, null) != titles.resolve(current, id, null)) return true
                } else candidates.forEach { runtime ->
                    if (titles.resolve(previous, id, runtime) != titles.resolve(current, id, runtime)) return true
                }
            }
        }
    }
    return false
}

/**
 * Populate missing client-local fallback titles across all agents and synchronize explicit
 * runtime title clears onto the catalog entry so cleared titles never resurrect offline.
 * Authoritative native titles always take precedence directly on read without scanning history.
 */
internal fun RemoteState.reconcileSessionTitleCache(previous: RemoteState? = null): RemoteState {
    val candidates = mutableSetOf<String>()
    if (previous == null) {
        candidates += sessions.keys
        runtimes.values.mapNotNullTo(candidates, RuntimeSummary::directorySessionId)
        candidates += sessionGraphs.keys
    } else {
        if (sessions !== previous.sessions) {
            sessions.forEach { (id, entry) -> if (entry !== previous.sessions[id]) candidates += id }
        }
        if (runtimes !== previous.runtimes || conversations !== previous.conversations) {
            runtimes.values.forEach { runtime ->
                if (runtime !== previous.runtimes[runtime.runtimeId] ||
                    conversations[runtime.runtimeId] !== previous.conversations[runtime.runtimeId]) {
                    runtime.directorySessionId?.let(candidates::add)
                    runtime.sessionId?.takeIf { sessions[it]?.agentKind != null }?.let(candidates::add)
                }
            }
        }
        if (sessionGraphs !== previous.sessionGraphs) {
            sessionGraphs.forEach { (id, graph) -> if (graph !== previous.sessionGraphs[id]) candidates += id }
        }
    }
    if (candidates.isEmpty()) return this
    val runtimeByKey = mutableMapOf<String, MutableList<RuntimeSummary>>()
    for (runtime in runtimes.values) {
        runtime.directorySessionId?.let { runtimeByKey.getOrPut(it, ::mutableListOf).add(runtime) }
        val wireId = runtime.sessionId
        if (wireId != null && wireId != runtime.directorySessionId && sessions[wireId]?.agentKind != null) {
            runtimeByKey.getOrPut(wireId, ::mutableListOf).add(runtime)
        }
    }
    var updated: MutableMap<String, SessionCatalogEntry>? = null
    for (id in candidates) {
        if (id.isBlank()) continue
        val windows = runtimeByKey[id].orEmpty()
        val existing = sessions[id]
        val entry = existing ?: windows.firstOrNull()?.catalogEntry()?.takeIf {
            it.sessionId == id && it.agentKind != null &&
                (!unifiedCodexHistory || it.agentKind !in setOf("codex", "codexDesktop") || isCodexCatalogId(id))
        } ?: continue
        val runtimeClearedNative = windows.any { it.sessionName == "" } && entry.name != ""
        if (!runtimeClearedNative && !entry.cachedDisplayName.isNullOrBlank()) continue

        val explicitTitleClear = runtimeClearedNative || entry.name == "" || windows.any { it.sessionName == "" }
        val nativeTitle = if (explicitTitleClear) null else {
            windows.firstNotNullOfOrNull { runtime ->
                runtime.sessionName?.trim()?.takeIf { name ->
                    name.isNotEmpty() && name != id && name != runtime.sessionId && name != runtime.directorySessionId
                }
            } ?: entry.name?.trim()?.takeIf { it.isNotEmpty() && it != id }
        }
        val resolved = nativeTitle
            ?: entry.firstMessage?.let(::sessionMessagePreview)
            ?: sessionGraphs[id]?.firstUserMessageTitle()
            ?: windows.firstNotNullOfOrNull { runtime ->
                conversations[runtime.runtimeId]
                    ?.takeIf { conv ->
                        conv.streamingSessionId == null ||
                            conv.streamingSessionId == runtime.sessionId ||
                            conv.streamingSessionId == id
                    }
                    ?.let { conv -> firstUserMessageTitle(conv.messages) }
            }
        val nextEntry = when {
            runtimeClearedNative -> entry.copy(name = "", cachedDisplayName = resolved)
            resolved != null -> entry.copy(cachedDisplayName = resolved)
            else -> continue
        }
        if (nextEntry != existing) {
            if (updated == null) updated = sessions.toMutableMap()
            updated[entry.sessionId] = nextEntry
        }
    }
    return updated?.let { copy(sessions = it) } ?: this
}

internal fun RemoteState.cachePiSessionNames(previous: RemoteState? = null): RemoteState =
    reconcileSessionTitleCache(previous)

internal fun RuntimeSummary.runtimeDisplayPath(): String {
    // Older Relay versions strip the hostname field, in which case only the directory is known.
    val host = hostname?.trim()?.takeIf(String::isNotEmpty) ?: return cwd
    return "$host-$cwd"
}

internal fun firstUserMessageTitle(messages: List<ChatMessage>): String? =
    messages.asSequence()
        .filter { it.role == "user" }
        .flatMap { message -> message.content.asSequence() }
        .filter { content -> content.type == "text" }
        .mapNotNull(RemoteContent::text)
        .mapNotNull(::sessionMessagePreview)
        .firstOrNull()

internal fun sessionMessagePreview(value: String): String? {
    val text = value.trim().takeIf(String::isNotEmpty) ?: return null
    val firstSentence = text.split(Regex("(?<=[。！？.!?])|\\r?\\n"), limit = 2)
        .first()
        .replace(sessionFallbackWhitespace, " ")
        .trim()
    if (firstSentence.length <= SESSION_FALLBACK_NAME_MAX_LENGTH) return firstSentence
    return firstSentence.take(SESSION_FALLBACK_NAME_MAX_LENGTH - 1).trimEnd() + "…"
}
