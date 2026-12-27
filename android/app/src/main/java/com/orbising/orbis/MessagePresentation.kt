package com.orbising.orbis

private val messageFileTarget = Regex("orbis-message-file:[a-f0-9]{64}")
private val messageFileLink = Regex("""\[((?:\\.|[^\\\[\]\r\n])+)\]\(<orbis-message-file:[a-f0-9]{64}>\)""")
private val escapedLabel = Regex("""\\([\\`*_{}\[\]<>!~|&$])""")

/** The renderer recognizes an Orbis link target, never a provider's private directive. */
internal fun messageFileReferenceId(target: String?): String? = target?.takeIf(messageFileTarget::matches)

internal fun copyableMessageText(text: String): String = if (!text.contains("orbis-message-file:")) text else
    messageFileLink.replace(text) { escapedLabel.replace(it.groupValues[1], "$1") }

internal fun RemoteContent.messageRenderLabel(): String = text?.takeIf(String::isNotBlank)?.let { L10n.tr(it) }
    ?: L10n.tr("内容暂不可显示")

internal fun RemoteContent.messageFileAction(): String? =
    if (type == "render" && renderKind == "file_reference") messageFileReferenceId(file?.referenceId) else null

internal fun RemoteContent.replyCopyText(): String? = when (type) {
    "text" -> text?.let(::copyableMessageText)?.takeIf(String::isNotBlank)
    "render" -> messageRenderLabel()
    else -> null
}

internal enum class ContentPresentation(val startsCollapsed: Boolean) {
    MESSAGE(false),
    THINKING(true),
    TOOL(true),
}

internal const val CHAT_CARD_PROSE_LIMIT = 4
internal const val CHAT_TOOL_PAGE_SIZE = 8

internal fun contentPresentation(role: String, contentType: String): ContentPresentation = when {
    role == "tool" -> ContentPresentation.TOOL
    contentType == "thinking" -> ContentPresentation.THINKING
    contentType == "tool_call" -> ContentPresentation.TOOL
    else -> ContentPresentation.MESSAGE
}

internal fun compactActivitySummary(value: String, maxCharacters: Int = 120): String {
    val compact = value.replace(Regex("\\s+"), " ").trim()
    if (compact.length <= maxCharacters) return compact
    if (maxCharacters <= 1) return "…"
    val candidate = compact.take(maxCharacters - 1)
    val boundary = candidate.lastIndexOf(' ').takeIf { it > 0 } ?: candidate.length
    return candidate.take(boundary).trimEnd() + "…"
}

/**
 * S31: cards follow visible reasoning/text/tool steps on every backend. Native turns
 * remain timing/execution facts and never decide the visual grouping.
 */
internal sealed interface ChatListItem {
    /** Stable local card identity; tool-only cards use the native tool identity. */
    val key: String

    data class UserMessage(val message: ChatMessage) : ChatListItem {
        override val key: String get() = message.messageId
    }

    data class AssistantTurn(
        val messages: List<ChatMessage>,
        val copyMessages: List<ChatMessage> = messages,
        override val key: String = messages.first().messageId,
        /** Only the last fragment owns source timing and file-change anchors. */
        val completedMessageIds: Set<String> = messages.mapTo(linkedSetOf()) { it.messageId },
    ) : ChatListItem
}

/** Tool groups page locally; storage message batching must not create extra card frames. */
@Suppress("UNUSED_PARAMETER")
internal fun chatViewportItems(items: List<ChatListItem>, previous: List<ChatListItem> = emptyList()): List<ChatListItem> = items

/**
 * Timings describe the native work ending in this card, independently of visual boundaries.
 * If several native turns end here, the interval spans all of them and remains live until all finish.
 */
internal fun groupTurnTiming(timings: List<TurnTiming>): TurnTiming? {
    val first = timings.minByOrNull(TurnTiming::startedAt) ?: return null
    if (timings.any { it.durationMs == null }) return first.copy(durationMs = null)
    val lastEnd = timings.maxOf { it.startedAt + (it.durationMs ?: 0L) }
    return first.copy(durationMs = maxOf(0L, lastEnd - first.startedAt))
}

internal fun isAutonomousTurnStartMessage(messageId: String): Boolean =
    messageId.startsWith("bot-notice:") ||
        messageId.startsWith("bot-entry:bot-notice:") ||
        messageId.startsWith("bot-turn:") ||
        ":bot-turn" in messageId

internal fun ChatMessage.hasAnyToolActivity(): Boolean =
    role == "tool" || toolSummary != null || content.any { it.type in setOf("tool_call", "toolCall", "process_summary") }

/**
 * Identifies non-user-separated assistant messages that start a brand-new independent turn
 * (e.g. silent scheduled/connector Bot wakeups after an earlier tool-free turn already finished),
 * while preserving multi-sub-turn tool continuations (Pi / Claude / DSH) and 4 KiB segments.
 */
internal fun detectIndependentTurnStartIds(
    messages: List<ChatMessage>,
    timingsByMessageId: Map<String, List<TurnTiming>>,
): Set<String> {
    if (messages.isEmpty() || timingsByMessageId.isEmpty()) return emptySet()
    val starts = hashSetOf<String>()
    var lastToolFreeFinished: TurnTiming? = null
    var firstCandidateAfterFinished: String? = null
    for (message in messages) {
        if (message.role == "user" || message.hasAnyToolActivity() || message.role != "assistant") {
            lastToolFreeFinished = null
            firstCandidateAfterFinished = null
            continue
        }
        val prev = lastToolFreeFinished
        if (prev != null && firstCandidateAfterFinished == null) {
            firstCandidateAfterFinished = message.messageId
        }
        val msgTimings = timingsByMessageId[message.messageId].orEmpty()
        if (prev != null && msgTimings.any { next ->
                next.turnId != prev.turnId && next.startedAt >= prev.startedAt + (prev.durationMs ?: 0L)
            }) {
            starts += firstCandidateAfterFinished ?: message.messageId
            firstCandidateAfterFinished = null
        }
        val latestFinished = msgTimings
            .filter { it.durationMs != null }
            .maxByOrNull { it.startedAt + (it.durationMs ?: 0L) }
        if (latestFinished != null) {
            lastToolFreeFinished = latestFinished
            firstCandidateAfterFinished = null
        }
    }
    return starts
}

/**
 * ADR-0136: all reasoning, prose, and tool steps within one user-prompted reply coalesce into
 * a single outer card (bounded only by CHAT_CARD_PROSE_LIMIT for extreme prose runs), while
 * all thinking + tool items inside the card merge into one unified leading activity capsule.
 */
@Suppress("UNUSED_PARAMETER")
private val SPLIT_ASSISTANT_SEGMENT_REGEX = Regex("""^(agy-desktop-msg:s\d+:a:)(\d+)$""")

internal fun isSplitAssistantContinuation(previous: ChatMessage?, current: ChatMessage): Boolean {
    if (previous == null || previous.role != "assistant" || current.role != "assistant") return false
    val prevMatch = SPLIT_ASSISTANT_SEGMENT_REGEX.matchEntire(previous.messageId) ?: return false
    val currMatch = SPLIT_ASSISTANT_SEGMENT_REGEX.matchEntire(current.messageId) ?: return false
    val prevIdx = prevMatch.groupValues[2].toIntOrNull() ?: return false
    val currIdx = currMatch.groupValues[2].toIntOrNull() ?: return false
    return prevMatch.groupValues[1] == currMatch.groupValues[1] && currIdx == prevIdx + 1
}

internal fun buildChatListItems(
    messages: List<ChatMessage>,
    turnIdsByMessageId: Map<String, String> = emptyMap(),
    /**
     * 上一次的列表行（ADR-0039 §5）：内容相同的行必须复用**同一个对象**，否则每次 patch 都会
     * 让 Compose 认为所有行都变了，重新测量/重组整段会话。
     *
     * 判定只看对象身份：消息是不可变数据类，内容变化必定产生新对象。
     */
    previous: List<ChatListItem> = emptyList(),
    showToolOutput: Boolean = true,
    independentTurnStartIds: Set<String> = emptySet(),
): List<ChatListItem> {
    val items = mutableListOf<ChatListItem>()
    var assistantMessages = mutableListOf<ChatMessage>()
    var proseCount = 0
    var cardKey: String? = null
    var cardKeyFromPrevious = false
    val completed = linkedSetOf<String>()
    val orphanCompleted = linkedSetOf<String>()
    val reusableUsers = previous.filterIsInstance<ChatListItem.UserMessage>().associateBy { it.message.messageId }
    val reusableTurns = previous.filterIsInstance<ChatListItem.AssistantTurn>().groupBy { it.key }
    val previousKeys = reusableTurns.keys
    val usedCardKeys = hashSetOf<String>()

    fun considerCardKey(candidate: String) {
        if (cardKey == null) {
            cardKey = candidate
            cardKeyFromPrevious = candidate in previousKeys && candidate !in usedCardKeys
        } else if (!cardKeyFromPrevious && candidate in previousKeys && candidate !in usedCardKeys) {
            cardKey = candidate
            cardKeyFromPrevious = true
        }
    }

    fun flushAssistantMessages() {
        if (assistantMessages.isNotEmpty()) {
            val allCompleted = if (orphanCompleted.isEmpty()) completed else linkedSetOf<String>().apply {
                addAll(orphanCompleted)
                addAll(completed)
            }
            orphanCompleted.clear()
            val rawKey = requireNotNull(cardKey)
            val key = if (usedCardKeys.add(rawKey)) rawKey else "${assistantMessages.first().messageId}:dup:${items.size}".also(usedCardKeys::add)
            val reused = reusableTurns[key]?.firstOrNull { turn ->
                turn.completedMessageIds == allCompleted &&
                turn.messages.size == assistantMessages.size &&
                    turn.messages.indices.all { turn.messages[it] === assistantMessages[it] || turn.messages[it] == assistantMessages[it] }
            }
            items += reused ?: ChatListItem.AssistantTurn(assistantMessages.toList(), key = key, completedMessageIds = allCompleted.toSet())
            assistantMessages = mutableListOf()
        }
        completed.clear(); cardKey = null; cardKeyFromPrevious = false; proseCount = 0
    }

    fun drainOrphanCompletedToLastTurn() {
        if (orphanCompleted.isEmpty()) return
        val lastIndex = items.lastIndex
        val last = items.getOrNull(lastIndex) as? ChatListItem.AssistantTurn
        if (last != null) {
            val merged = linkedSetOf<String>().apply {
                addAll(last.completedMessageIds)
                addAll(orphanCompleted)
            }
            val reused = reusableTurns[last.key]?.firstOrNull { turn ->
                turn.completedMessageIds == merged &&
                    turn.messages.size == last.messages.size &&
                    turn.messages.indices.all { turn.messages[it] === last.messages[it] || turn.messages[it] == last.messages[it] }
            }
            items[lastIndex] = reused ?: last.copy(completedMessageIds = merged)
        }
        orphanCompleted.clear()
    }

    fun partKey(message: ChatMessage, start: Int): String {
        val tool = message.content.getOrNull(start)?.toolCallId?.takeIf { it.isNotEmpty() }
        return if (tool != null) "tool-card:$tool" else if (start == 0) message.messageId else "${message.messageId}:card:$start"
    }

    fun isToolBlock(message: ChatMessage, block: RemoteContent): Boolean =
        message.role == "tool" || block.type in setOf("tool_call", "toolCall")

    fun isFoldedProcessBlock(block: RemoteContent): Boolean =
        block.type == "process_summary" && block.foldedProcess != null

    fun isThinkingBlock(message: ChatMessage, block: RemoteContent): Boolean =
        !isToolBlock(message, block) && !isFoldedProcessBlock(block) && block.type == "thinking" && !block.text.isNullOrBlank()

    fun isSubstantiveProseBlock(message: ChatMessage, block: RemoteContent): Boolean =
        !isToolBlock(message, block) && !isFoldedProcessBlock(block) && block.type != "thinking" &&
            (block.artifact != null || block.type == "render" || !block.text.isNullOrBlank())

    fun isVisibleBlock(message: ChatMessage, block: RemoteContent): Boolean =
        if (showToolOutput) isToolBlock(message, block) || isFoldedProcessBlock(block) || isThinkingBlock(message, block) || isSubstantiveProseBlock(message, block)
        else isSubstantiveProseBlock(message, block)

    fun append(message: ChatMessage, start: Int, end: Int) {
        val slice = message.content.subList(start, end)
        val visible = slice.filter { isVisibleBlock(message, it) }
        if (visible.isEmpty() && (message.content.isNotEmpty() || (!showToolOutput && (message.role == "tool" || message.toolSummary != null)))) {
            if (!showToolOutput && end == message.content.size) orphanCompleted += message.messageId
            return
        }
        if (cardKey == null) {
            val firstVisible = (start until end).firstOrNull { isVisibleBlock(message, message.content[it]) } ?: start
            considerCardKey(partKey(message, firstVisible))
        }
        assistantMessages += if (visible.size == message.content.size && (showToolOutput || message.toolSummary == null)) message
            else message.copy(content = visible.toList(), toolSummary = if (showToolOutput) message.toolSummary else null)
        if (end == message.content.size) completed += message.messageId
    }

    for (message in messages) {
        if (message.role == "user") {
            flushAssistantMessages()
            drainOrphanCompletedToLastTurn()
            orphanCompleted.clear()
            val cached = reusableUsers[message.messageId]
            items += if (cached != null && cached.message === message) cached else ChatListItem.UserMessage(message)
            continue
        }
        val isPureToolCarrier = message.role == "tool" ||
            (message.content.isNotEmpty() && message.content.all { isToolBlock(message, it) })
        if (message.role !in setOf("assistant", "tool") || (message.isError == true && !isPureToolCarrier)) {
            flushAssistantMessages()
            append(message, 0, message.content.size)
            flushAssistantMessages()
            continue
        }
        if (assistantMessages.isNotEmpty() &&
            message.role == "assistant" &&
            (isAutonomousTurnStartMessage(message.messageId) || message.messageId in independentTurnStartIds)
        ) {
            flushAssistantMessages()
        }
        val isContinuationSegment = isSplitAssistantContinuation(assistantMessages.lastOrNull(), message)
        var start = 0
        message.content.forEachIndexed { index, block ->
            if (!isVisibleBlock(message, block)) return@forEachIndexed
            val tool = isToolBlock(message, block) || isFoldedProcessBlock(block)
            val thinking = isThinkingBlock(message, block)
            val attachment = (block.type == "render" && block.renderKind == "file_reference") || block.type == "artifact"
            val substantiveProse = !tool && !thinking && !attachment
            val blockKey = partKey(message, index)
            val knownProseStart = !isContinuationSegment && substantiveProse && proseCount > 0 && blockKey in previousKeys
            if (knownProseStart || (!isContinuationSegment && substantiveProse && proseCount >= CHAT_CARD_PROSE_LIMIT)) {
                if (start < index) append(message, start, index)
                flushAssistantMessages()
                start = index
            }
            considerCardKey(blockKey)
            if (substantiveProse && !isContinuationSegment) {
                proseCount++
            }
        }
        append(message, start, message.content.size)
    }
    flushAssistantMessages()
    drainOrphanCompletedToLastTurn()
    return items
}

internal data class ChatCardTool(val message: ChatMessage, val block: RemoteContent, val index: Int) {
    val key: String get() = block.toolCallId?.takeIf { it.isNotEmpty() } ?: "${message.messageId}:tool:$index"
}

internal data class AssistantCardContent(val prose: List<ChatMessage>, val tools: List<ChatCardTool>)

/** Group tools across native message boundaries. */
internal fun assistantCardContent(messages: List<ChatMessage>): AssistantCardContent {
    val tools = mutableListOf<ChatCardTool>()
    val prose = messages.mapNotNull { message ->
        val content = message.content.filterIndexed { index, block ->
            val tool = block.type in setOf("tool_call", "toolCall")
            if (tool) tools += ChatCardTool(message, block, index)
            !tool && block.type != "process_summary"
        }
        if (content.isEmpty()) null else if (content.size == message.content.size) message else message.copy(content = content)
    }
    return AssistantCardContent(prose, tools)
}

internal sealed interface ChatProcessItem {
    val key: String
    data class Thinking(override val key: String, val text: String) : ChatProcessItem
    data class Tool(val call: ChatCardTool) : ChatProcessItem {
        override val key: String get() = call.key
    }
    data class Folded(override val key: String, val span: SessionFoldedProcessSpan) : ChatProcessItem
}

internal sealed interface AssistantCardSegment {
    val key: String
    data class Process(override val key: String, val items: List<ChatProcessItem>) : AssistantCardSegment
    data class Prose(override val key: String, val messages: List<ChatMessage>) : AssistantCardSegment
}

/**
 * ADR-0136 §2: merges all thinking and tool items across the entire card into one leading Process
 * capsule above all prose messages, eliminating separate scattered "思考过程" bars and deduplicating
 * process keys across transient live/persisted snapshots.
 */
internal fun assistantCardSegments(messages: List<ChatMessage>): List<AssistantCardSegment> {
    val processItems = mutableListOf<ChatProcessItem>()
    val proseMessages = mutableListOf<ChatMessage>()
    val seenProseIds = hashSetOf<String>()
    val seenProcessKeys = hashSetOf<String>()
    val toolIndexByCallId = hashMapOf<String, Int>()

    fun addTool(call: ChatCardTool) {
        val callId = call.block.toolCallId?.takeIf { it.isNotEmpty() }
        if (callId != null) {
            val existingIdx = toolIndexByCallId[callId]
            if (existingIdx != null) {
                val existing = processItems[existingIdx] as ChatProcessItem.Tool
                if (call.block.summary != null || existing.call.block.summary == null) {
                    processItems[existingIdx] = ChatProcessItem.Tool(call)
                }
                return
            }
            toolIndexByCallId[callId] = processItems.size
            seenProcessKeys += call.key
            processItems += ChatProcessItem.Tool(call)
        } else {
            val uniqueCall = if (seenProcessKeys.add(call.key)) call
            else ChatCardTool(
                call.message.copy(messageId = "${call.message.messageId}:proc:${processItems.size}"),
                call.block,
                call.index,
            ).also { seenProcessKeys += it.key }
            processItems += ChatProcessItem.Tool(uniqueCall)
        }
    }

    for (message in messages) {
        val summary = message.toolSummary
        if (summary != null && message.content.none { it.type in setOf("tool_call", "toolCall") }) {
            val synthetic = RemoteContent(
                type = "tool_call",
                toolCallId = message.toolCallId ?: summary.tool.toolCallId,
                toolName = message.toolName ?: summary.toolName,
                summary = summary,
            )
            addTool(ChatCardTool(message, synthetic, 0))
        }
        val currentProseBlocks = mutableListOf<RemoteContent>()
        message.content.forEachIndexed { index, block ->
            when {
                block.type in setOf("tool_call", "toolCall") -> {
                    addTool(ChatCardTool(message, block, index))
                }
                block.type == "process_summary" && block.foldedProcess != null -> {
                    val span = block.foldedProcess
                    val rawKey = "folded:${span.anchorEntryId}"
                    val uniqueKey = if (seenProcessKeys.add(rawKey)) rawKey
                    else "$rawKey:dup:${processItems.size}".also(seenProcessKeys::add)
                    processItems += ChatProcessItem.Folded(uniqueKey, span)
                }
                block.type == "thinking" -> {
                    val text = block.text?.trim().orEmpty()
                    if (text.isNotEmpty()) {
                        val rawKey = "${message.messageId}:thinking:$index"
                        val uniqueKey = if (seenProcessKeys.add(rawKey)) rawKey
                        else "$rawKey:dup:${processItems.size}".also(seenProcessKeys::add)
                        processItems += ChatProcessItem.Thinking(uniqueKey, block.text ?: text)
                    }
                }
                else -> {
                    currentProseBlocks += block
                }
            }
        }
        if (currentProseBlocks.isNotEmpty()) {
            val uniqueId = if (seenProseIds.add(message.messageId)) message.messageId
            else "${message.messageId}:prose:${proseMessages.size}"
            proseMessages += if (currentProseBlocks.size == message.content.size && message.toolSummary == null && uniqueId == message.messageId) {
                message
            } else {
                message.copy(
                    messageId = uniqueId,
                    content = currentProseBlocks,
                    toolSummary = null,
                )
            }
        }
    }
    val segments = mutableListOf<AssistantCardSegment>()
    if (processItems.isNotEmpty()) {
        segments += AssistantCardSegment.Process("process", processItems)
    }
    if (proseMessages.isNotEmpty()) {
        segments += AssistantCardSegment.Prose("prose", proseMessages)
    }
    return segments
}

internal enum class ChatToolCategory {
    READ, EDIT, WRITE, SEARCH, LIST, COMMAND, WEB, SUBAGENT, OTHER
}

internal data class ChatToolDescriptor(
    val category: ChatToolCategory,
    val baseName: String,
    val verb: String,
    val target: String?,
) {
    val singleLineTitle: String
        get() = if (!target.isNullOrBlank()) "$verb $target" else baseName.ifBlank { L10n.tr("工具") }
}

private val PRIORITIZED_TOOL_INPUT_KEYS = listOf(
    "path", "file_path", "TargetFile", "AbsolutePath", "filename", "file",
    "command", "cmd", "CommandLine", "content_pattern", "pattern", "query", "Query",
    "DirectoryPath", "SearchDirectory", "SearchPath", "url", "description", "role",
)

private fun cleanBaseToolName(raw: String): String {
    var name = raw.trim()
    val colon = name.lastIndexOf(':')
    if (colon >= 0 && colon + 1 < name.length) name = name.substring(colon + 1)
    if (name.startsWith("mcp__")) {
        val lastSep = name.lastIndexOf("__")
        if (lastSep >= 0 && lastSep + 2 < name.length) name = name.substring(lastSep + 2)
    }
    return name
}

private fun extractPrimaryToolTarget(arguments: kotlinx.serialization.json.JsonElement?, inputText: String?): String? {
    val obj = arguments as? kotlinx.serialization.json.JsonObject
    if (obj != null) {
        for (key in PRIORITIZED_TOOL_INPUT_KEYS) {
            val prim = obj[key] as? kotlinx.serialization.json.JsonPrimitive
            val str = prim?.takeIf { it.isString }?.content?.trim()
            if (!str.isNullOrEmpty()) return str
        }
        for (key in obj.keys.sorted()) {
            val prim = obj[key] as? kotlinx.serialization.json.JsonPrimitive
            val str = prim?.takeIf { it.isString }?.content?.trim()
            if (!str.isNullOrEmpty()) return str
        }
    }
    val raw = inputText?.trim().orEmpty()
    if (raw.isEmpty()) return null
    if (raw.startsWith("{")) {
        val parsed = runCatching { toolJson.parseToJsonElement(raw) as? kotlinx.serialization.json.JsonObject }.getOrNull()
        if (parsed != null) {
            for (key in PRIORITIZED_TOOL_INPUT_KEYS) {
                val prim = parsed[key] as? kotlinx.serialization.json.JsonPrimitive
                val str = prim?.takeIf { it.isString }?.content?.trim()
                if (!str.isNullOrEmpty()) return str
            }
            for (key in parsed.keys.sorted()) {
                val prim = parsed[key] as? kotlinx.serialization.json.JsonPrimitive
                val str = prim?.takeIf { it.isString }?.content?.trim()
                if (!str.isNullOrEmpty()) return str
            }
        }
    }
    return raw.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() }
}

private fun concisePathTarget(raw: String?): String? {
    val value = raw?.trim().orEmpty()
    if (value.isEmpty()) return null
    val normalized = value.replace('\\', '/').trim('/')
    if (normalized.isEmpty()) return value
    return normalized.substringAfterLast('/').ifEmpty { normalized }
}

private fun singleLineClipped(raw: String?, limit: Int = 48): String? {
    val first = raw?.lineSequence()?.map { it.trim() }?.firstOrNull { it.isNotEmpty() } ?: return null
    return if (first.length <= limit) first else first.take(limit - 1) + "…"
}

internal fun describeChatTool(
    rawName: String?,
    arguments: kotlinx.serialization.json.JsonElement? = null,
    inputText: String? = null,
): ChatToolDescriptor {
    val base = cleanBaseToolName(rawName.orEmpty())
    val extracted = extractPrimaryToolTarget(arguments, inputText)
    return when (base.lowercase()) {
        "read", "read_file", "view_file", "read_image", "load_file", "cat", "head", "tail" ->
            ChatToolDescriptor(ChatToolCategory.READ, base, L10n.tr("读取"), concisePathTarget(extracted) ?: singleLineClipped(extracted))
        "edit", "edit_file", "replace_file_content", "multi_replace_file_content", "apply_patch", "filechange", "patch" ->
            ChatToolDescriptor(ChatToolCategory.EDIT, base, L10n.tr("编辑"), concisePathTarget(extracted) ?: singleLineClipped(extracted))
        "write", "write_file", "write_to_file" ->
            ChatToolDescriptor(ChatToolCategory.WRITE, base, L10n.tr("写入"), concisePathTarget(extracted) ?: singleLineClipped(extracted))
        "search", "search_files", "grep", "grep_search", "find", "find_by_name", "glob" ->
            ChatToolDescriptor(ChatToolCategory.SEARCH, base, L10n.tr("搜索"), singleLineClipped(extracted, 44))
        "list_dir", "list_directory", "ls" ->
            ChatToolDescriptor(ChatToolCategory.LIST, base, L10n.tr("浏览目录"), concisePathTarget(extracted) ?: singleLineClipped(extracted, 36))
        "bash", "exec", "commandexecution", "run_command", "execute_bash", "shell", "terminal" ->
            ChatToolDescriptor(ChatToolCategory.COMMAND, base, L10n.tr("执行"), singleLineClipped(extracted, 52))
        "web_search", "google_search", "browse", "fetch", "webfetch", "websearch" ->
            ChatToolDescriptor(ChatToolCategory.WEB, base, L10n.tr("检索"), singleLineClipped(extracted, 44))
        "collabagenttoolcall", "subagent", "invoke_subagent", "task", "agent" ->
            ChatToolDescriptor(ChatToolCategory.SUBAGENT, base, L10n.tr("子任务"), singleLineClipped(extracted, 44))
        else -> {
            val fallback = base.ifBlank { L10n.tr("工具") }
            ChatToolDescriptor(ChatToolCategory.OTHER, fallback, fallback, singleLineClipped(extracted, 40))
        }
    }
}

internal fun summarizeChatToolBreakdown(
    descriptors: List<ChatToolDescriptor>,
    foldedSpans: List<SessionFoldedProcessSpan> = emptyList(),
): String {
    var reads = 0; var edits = 0; var writes = 0; var searches = 0; var commands = 0; var others = 0
    for (d in descriptors) {
        when (d.category) {
            ChatToolCategory.READ, ChatToolCategory.LIST -> reads++
            ChatToolCategory.EDIT -> edits++
            ChatToolCategory.WRITE -> writes++
            ChatToolCategory.SEARCH, ChatToolCategory.WEB -> searches++
            ChatToolCategory.COMMAND -> commands++
            ChatToolCategory.SUBAGENT, ChatToolCategory.OTHER -> others++
        }
    }
    for (span in foldedSpans) {
        for (item in span.breakdown) {
            when (item.category) {
                "read", "list" -> reads += item.count
                "edit" -> edits += item.count
                "write" -> writes += item.count
                "search", "web" -> searches += item.count
                "command" -> commands += item.count
                else -> others += item.count
            }
        }
    }
    val parts = mutableListOf<String>()
    if (reads > 0) parts += L10n.tr("读 {0} 文件", reads)
    if (searches > 0) parts += L10n.tr("搜 {0} 处", searches)
    if (edits > 0) parts += L10n.tr("改 {0} 文件", edits)
    if (writes > 0) parts += L10n.tr("写 {0} 文件", writes)
    if (commands > 0) parts += L10n.tr("跑 {0} 命令", commands)
    if (others > 0) parts += L10n.tr("调 {0} 项", others)
    return parts.joinToString(" · ")
}

internal fun preferredToolDetailPart(summary: ToolSummary): String? {
    val available = summary.contents.filter {
        it.availability != "absent" && it.readCapability != "none" && it.availability in setOf("readable", "pending")
    }
    for (candidate in listOf("output", "result", "arguments")) {
        if (available.any { it.part == candidate }) return candidate
    }
    return available.firstOrNull()?.part
}

internal fun assistantCardWorkspaceDirectoryGroups(
    prose: List<ChatMessage>,
    streamingMessageIds: Set<String>,
    cwd: String,
): List<WorkspaceDirectoryGroup> {
    if (prose.any { it.messageId in streamingMessageIds }) return emptyList()
    val markdownTexts = prose.filter { it.role == "assistant" }.flatMap { it.content }.mapNotNull { block ->
        when (block.type) {
            "thinking", "tool_call", "toolCall", "artifact", "render" -> null
            else -> block.text
        }
    }
    return extractMessageWorkspaceDirectoryGroups(markdownTexts, cwd)
}

/**
 * messageId → 该消息所在列表行的下标。滚动锚定（历史翻页/刷新回位）以消息 ID 记忆
 * 视口，恢复时必须换算回「列表行」下标——分组后行数少于消息数。
 */
internal fun chatListItemIndexByMessageId(items: List<ChatListItem>): Map<String, Int> = buildMap {
    items.forEachIndexed { index, item ->
        when (item) {
            is ChatListItem.UserMessage -> put(item.message.messageId, index)
            is ChatListItem.AssistantTurn -> item.messages.forEach { message ->
                put(message.messageId, index)
            }
        }
    }
}

internal data class ConversationPresentation(
    val messages: List<ChatMessage>,
    val toolResults: Map<String, ChatMessage>,
)

internal fun buildConversationPresentation(
    messages: List<ChatMessage>,
    showToolOutput: Boolean = true,
): ConversationPresentation {
    // LazyColumn keys must identify one stable row. A graph refresh can briefly contain the
    // lifecycle row and its persisted replacement, so keep the latest value at the first ID slot.
    val byId = linkedMapOf<String, ChatMessage>()
    messages.forEach { message -> byId[message.messageId] = message }
    val normalized = byId.values.filter(ChatMessage::hasRenderableContent)
    if (!showToolOutput) {
        return ConversationPresentation(
            messages = normalized.filter { it.role != "tool" },
            toolResults = emptyMap(),
        )
    }
    val toolResults = normalized
        .filter { it.role == "tool" && it.toolCallId != null }
        .associateBy { requireNotNull(it.toolCallId) }
    val represented = normalized.flatMap { it.content }.mapNotNull { it.toolCallId }.toSet()
    return ConversationPresentation(
        messages = normalized.mapNotNull { message ->
            if (message.role != "tool") message
            else message.toolSummary?.takeIf { message.toolCallId !in represented }?.let { summary ->
                message.copy(
                    role = "assistant",
                    isError = false,
                    content = listOf(RemoteContent(
                        type = "tool_call",
                        toolCallId = message.toolCallId ?: summary.tool.toolCallId,
                        toolName = message.toolName ?: summary.toolName,
                        summary = summary,
                    )),
                )
            }
        },
        toolResults = toolResults,
    )
}

private fun ChatMessage.hasRenderableContent(): Boolean = toolSummary != null || content.any { block ->
    when (block.type) {
        "artifact" -> block.artifact != null
        "process_summary" -> block.foldedProcess != null
        "tool_call" -> !block.toolCallId.isNullOrBlank() || !block.toolName.isNullOrBlank() ||
            block.arguments != null || !block.text.isNullOrBlank()
        else -> !block.text.isNullOrBlank()
    }
}

internal fun hasVisibleNonToolMessages(messages: List<ChatMessage>): Boolean {
    if (messages.isEmpty()) return false
    val presentation = buildConversationPresentation(messages, showToolOutput = false)
    return buildChatListItems(presentation.messages, showToolOutput = false).isNotEmpty()
}

/**
 * Tool cards rendered after the conversation are only a live fallback for tool calls the projected
 * messages do not show yet. A finished tool whose call is absent from the rendered messages has
 * nothing left to stand in for, so showing it would pin a stale result card below the chat until an
 * unrelated session/chat snapshot happens to reconcile it.
 */
internal fun orphanToolActivities(
    tools: Collection<ToolActivity>,
    representedToolIds: Set<String>,
): List<ToolActivity> = tools.filterNot { tool ->
    tool.toolCallId in representedToolIds || tool.state == "finished"
}

internal fun deliveryChoicesVisible(requested: Boolean, runtimeStatus: String?): Boolean =
    requested && runtimeStatus == "running"

/**
 * The composer button shares one slot for three states:
 * - runtime idle (or offline): send
 * - runtime working with an empty input: abort the running turn
 * - runtime working with typed input: send (choosing steer/follow-up)
 */
internal enum class ComposerAction { Send, Abort }

internal fun composerAction(
    isWorking: Boolean,
    input: String,
    hasAttachments: Boolean = false,
): ComposerAction =
    if (isWorking && input.isBlank() && !hasAttachments) ComposerAction.Abort else ComposerAction.Send

internal fun shouldShowPendingStatus(
    state: PendingSendState?,
    submissionConfirmed: Boolean = false,
): Boolean = state != null && !(state == PendingSendState.Accepted && submissionConfirmed)
