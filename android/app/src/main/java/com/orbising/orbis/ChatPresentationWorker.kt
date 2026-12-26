package com.orbising.orbis

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.withContext

internal data class ChatPresentationIdentity(val host: String?, val runtime: String, val session: String?, val branch: Int)

/** Input comparison on the UI thread is constant time, including for a streamed long message. */
internal class ChatPresentationRequest(
    val identity: ChatPresentationIdentity,
    val messages: List<ChatMessage>,
    val timings: Map<String, TurnTiming>,
    val tools: Map<String, ToolActivity>,
    val pending: Map<String, PendingSend>,
    val graph: SessionGraph? = null,
    val showToolOutput: Boolean = true,
) {
    override fun equals(other: Any?): Boolean = other is ChatPresentationRequest && identity == other.identity &&
        messages === other.messages && timings === other.timings && tools === other.tools &&
        pending === other.pending && graph === other.graph && showToolOutput == other.showToolOutput
    override fun hashCode(): Int = 31 * identity.hashCode() + showToolOutput.hashCode()
}

internal class ChatPresentationProjection(
    val input: ChatPresentationRequest,
    val presentation: ConversationPresentation,
    val items: List<ChatListItem>,
    val timings: Map<String, TurnTiming>,
    val turnIds: Map<String, String>,
    val requestTools: Map<String, ToolActivity>,
    val orphanTools: List<ToolActivity>,
    questionMessages: List<ChatMessage>,
    excludedQuestions: Set<String>,
    val error: String? = null,
    val hasSourceMessages: Boolean = false,
    val allTurnIdsByMessage: Map<String, Set<String>> = emptyMap(),
    val cardTimingsByKey: Map<String, TurnTiming> = emptyMap(),
    val hasVisibleToolWork: Boolean = false,
) {
    val identity get() = input.identity
    // Cached rows may stay visible during refresh, but their error/empty result
    // cannot settle a newer request, even on the same runtime and branch.
    fun forInput(request: ChatPresentationRequest) = takeIf { input == request }
    val keys = items.map(ChatListItem::key)
    val arrivalRows = items.map { item -> item.key to when (item) {
        is ChatListItem.UserMessage -> listOf(item.message.messageId)
        is ChatListItem.AssistantTurn -> item.messages.map(ChatMessage::messageId)
    } }
    val artifactsByRow = items.associate { item ->
        val messages = when (item) {
            is ChatListItem.UserMessage -> listOf(item.message)
            is ChatListItem.AssistantTurn -> item.messages
        }
        item.key to messages.flatMap { it.content }.mapNotNull(RemoteContent::artifact)
    }
    val byKey = items.associateBy(ChatListItem::key)
    // Keep source-message lookup for actions and add identities for split card anchors.
    val indexByMessage = buildMap {
        putAll(chatListItemIndexByMessageId(items))
        items.forEachIndexed { index, row -> put(row.key, index) }
    }
    val readingQuestions = indexChatReadingQuestions(keys, questionMessages, excludedQuestions)
    val truncated = if (input.showToolOutput) {
        presentation.messages.firstNotNullOfOrNull { message ->
            message.content.firstOrNull { it.truncated }?.let { message.messageId to (it.originalBytes ?: 0L) }
        }
    } else {
        items.asSequence().flatMap { item ->
            when (item) {
                is ChatListItem.UserMessage -> sequenceOf(item.message)
                is ChatListItem.AssistantTurn -> item.messages.asSequence()
            }
        }.firstNotNullOfOrNull { message ->
            message.content.firstOrNull { it.truncated }?.let { message.messageId to (it.originalBytes ?: 0L) }
        }
    }
    val toolsByRow = items.associate { item ->
        val messages = when (item) {
            is ChatListItem.UserMessage -> listOf(item.message)
            is ChatListItem.AssistantTurn -> item.messages
        }
        val ids = messages.flatMap { it.content }.mapNotNull(RemoteContent::toolCallId).toSet()
        item.key to ids
    }
    val resultsByRow = items.associate { item ->
        val ids = toolsByRow[item.key].orEmpty()
        item.key to ids.mapNotNull { id -> presentation.toolResults[id]?.let { id to it } }.toMap()
    }
    val activitiesByRow = items.associate { item ->
        val ids = toolsByRow[item.key].orEmpty()
        item.key to ids.mapNotNull { id -> requestTools[id]?.let { id to it } }.toMap()
    }
}

/** One serial collector owns reuse. Only derived views are conflated; business events are not. */
internal class ChatPresentationWorker {
    private class CachedEntry(
        val request: ChatPresentationRequest,
        val projection: ChatPresentationProjection,
        val grouped: List<ChatListItem>,
    )

    private data class IdentityCacheKey(val identity: ChatPresentationIdentity, val showToolOutput: Boolean)

    private val lock = Any()
    private val cacheByIdentity = object : LinkedHashMap<IdentityCacheKey, CachedEntry>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<IdentityCacheKey, CachedEntry>?): Boolean = size > 16
    }
    private val cacheByRuntime = object : LinkedHashMap<String, CachedEntry>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CachedEntry>?): Boolean = size > 16
    }

    private fun runtimeCacheKey(identity: ChatPresentationIdentity, showToolOutput: Boolean): String =
        "${identity.host.orEmpty()}\u0000${identity.runtime}\u0000${identity.branch}\u0000${if (showToolOutput) 1 else 0}"

    fun peekOrResolveImmediate(request: ChatPresentationRequest): ChatPresentationProjection {
        val idKey = IdentityCacheKey(request.identity, request.showToolOutput)
        synchronized(lock) {
            val exact = cacheByIdentity[idKey]
            if (exact != null && exact.request == request) return exact.projection
        }
        return computeAndCache(request)
    }

    private fun computeAndCache(request: ChatPresentationRequest): ChatPresentationProjection {
        val idKey = IdentityCacheKey(request.identity, request.showToolOutput)
        val rtKey = runtimeCacheKey(request.identity, request.showToolOutput)
        val old = synchronized(lock) {
            cacheByIdentity[idKey] ?: cacheByRuntime[rtKey]
        }
        val source = request.graph?.let(::projectSessionGraph)
        val base = source?.messages ?: request.messages
        val timings = if (source == null) request.timings else source.turnTimings.associateBy(TurnTiming::turnId)
        val timingsByMessage = timings.values
            .filter { it.messageId != null }
            .groupBy { requireNotNull(it.messageId) }
            .toMutableMap()
        for (msg in base) {
            val spanTurns = msg.content.mapNotNull { it.foldedProcess }.flatMap { it.turnIds.orEmpty() }
            if (spanTurns.isNotEmpty()) {
                val matched = spanTurns.mapNotNull(timings::get)
                if (matched.isNotEmpty()) {
                    timingsByMessage[msg.messageId] = (timingsByMessage[msg.messageId].orEmpty() + matched).distinctBy(TurnTiming::turnId)
                }
            }
        }
        val byMessage = timingsByMessage.mapValues { (_, list) ->
            list.maxWith(compareBy<TurnTiming> { it.durationMs == null }.thenBy { it.startedAt })
        }
        val turns = byMessage.mapValues { it.value.turnId }
        val allTurnIds = timingsByMessage.mapValues { (_, list) ->
            list.mapTo(linkedSetOf(), TurnTiming::turnId)
        }
        val merged = mergePendingSends(base, request.pending.chatRows(request.identity.session, request.identity.runtime.takeUnless { it.startsWith("offline:") }))
        val independentStarts = detectIndependentTurnStartIds(merged, timingsByMessage)
        val presentation = buildConversationPresentation(merged, showToolOutput = request.showToolOutput)
        val grouped = buildChatListItems(
            presentation.messages,
            turns,
            old?.grouped.orEmpty(),
            showToolOutput = request.showToolOutput,
            independentTurnStartIds = independentStarts,
        )
        val items = chatViewportItems(grouped, old?.projection?.items.orEmpty())
        val rawById = merged.associateBy(ChatMessage::messageId)
        val allCompletedIds = items.filterIsInstance<ChatListItem.AssistantTurn>()
            .flatMapTo(hashSetOf()) { it.completedMessageIds }
        val unboundLive = timings.values.filter {
            it.durationMs == null && (it.messageId == null || it.messageId !in allCompletedIds)
        }
        val hasRunningTool = request.tools.values.any { it.state != "finished" }
        val tailAssistant = items.lastOrNull() as? ChatListItem.AssistantTurn
        val cardTimings = buildMap<String, TurnTiming> {
            for (item in items) {
                if (item !is ChatListItem.AssistantTurn) continue
                val matched = item.completedMessageIds.flatMap { timingsByMessage[it].orEmpty() }.toMutableList()
                if (item === tailAssistant && unboundLive.isNotEmpty()) {
                    val minLiveStart = unboundLive.minOf(TurnTiming::startedAt)
                    val hasPriorFinished = matched.any { it.durationMs != null }
                    val shouldAttach = if (hasPriorFinished) {
                        val hasTerminalOutcome = matched.any {
                            it.durationMs != null && it.outcome in setOf("completed", "failed", "cancelled")
                        }
                        if (hasTerminalOutcome) {
                            false
                        } else {
                            val hasNonTerminalSubTurn = matched.any { it.durationMs != null && it.outcome == "unknown" }
                            val lastEnd = matched.mapNotNull { t -> t.durationMs?.let { t.startedAt + it } }.maxOrNull()
                            val cardHasTools = (item.completedMessageIds + item.messages.map(ChatMessage::messageId))
                                .any { id -> rawById[id]?.hasAnyToolActivity() == true }
                            hasNonTerminalSubTurn ||
                                ((cardHasTools || hasRunningTool) && lastEnd != null && minLiveStart <= lastEnd + 5_000L)
                        }
                    } else {
                        matched.isNotEmpty() || run {
                            val maxCardTs = (item.completedMessageIds + item.messages.map(ChatMessage::messageId))
                                .mapNotNull { id -> rawById[id]?.timestamp }
                                .maxOrNull()
                            maxCardTs != null && maxCardTs >= minLiveStart - 5_000L
                        }
                    }
                    if (shouldAttach) {
                        val seenTurns = matched.mapTo(hashSetOf(), TurnTiming::turnId)
                        for (live in unboundLive) {
                            if (seenTurns.add(live.turnId)) matched += live
                        }
                    }
                }
                groupTurnTiming(matched)?.let { put(item.key, it) }
            }
        }
        val represented = presentation.messages.flatMap { it.content }.mapNotNull(RemoteContent::toolCallId).toSet()
        val orphan = if (request.showToolOutput) orphanToolActivities(request.tools.values, represented) else emptyList()
        val next = ChatPresentationProjection(
            request, presentation, items, byMessage, turns,
            if (request.showToolOutput) request.tools else emptyMap(),
            orphan, base, request.pending.keys, source?.error,
            hasSourceMessages = merged.isNotEmpty(),
            hasVisibleToolWork = request.showToolOutput && hasRunningTool &&
                request.tools.values.any { it.state != "finished" && it.state != "cancelled" },
            allTurnIdsByMessage = allTurnIds,
            cardTimingsByKey = cardTimings,
        )
        synchronized(lock) {
            val entry = CachedEntry(request, next, grouped)
            cacheByIdentity[idKey] = entry
            cacheByRuntime[rtKey] = entry
        }
        return next
    }

    suspend fun resolve(request: ChatPresentationRequest): ChatPresentationProjection = withContext(Dispatchers.Default) {
        peekOrResolveImmediate(request)
    }
}

@Composable
internal fun rememberChatPresentation(request: ChatPresentationRequest): ChatPresentationProjection? {
    val current by rememberUpdatedState(request)
    val worker = remember { ChatPresentationWorker() }
    var result by remember { mutableStateOf<ChatPresentationProjection?>(null, referentialEqualityPolicy()) }
    val active = result?.takeIf { it.identity == request.identity && it.input.showToolOutput == request.showToolOutput }
        ?: worker.peekOrResolveImmediate(request)
    LaunchedEffect(worker) {
        snapshotFlow { current }.conflate().collect { input ->
            val next = worker.resolve(input)
            if (next.identity == current.identity && next.input.showToolOutput == current.showToolOutput) result = next
        }
    }
    return active
}
