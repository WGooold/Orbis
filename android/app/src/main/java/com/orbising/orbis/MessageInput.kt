package com.orbising.orbis

internal data class FirstSessionSubmission(val commandId: String?)
internal const val MAX_USER_MESSAGE_CHARACTERS = 100_000

internal data class ComputerPathMentionInsertion(val text: String, val caretUtf16: Int)

/** CHAT-PATH-01: a newly typed @ opens the remote file browser and is replaced at its UTF-16 caret. */
internal fun insertedComputerPathTriggerIndex(
    previous: String,
    current: String,
    caretUtf16: Int,
    markedText: Boolean = false,
): Int? {
    if (markedText) return null
    var prefix = 0
    while (prefix < minOf(previous.length, current.length) && previous[prefix] == current[prefix]) prefix++
    var oldEnd = previous.length
    var newEnd = current.length
    while (oldEnd > prefix && newEnd > prefix && previous[oldEnd - 1] == current[newEnd - 1]) {
        oldEnd--
        newEnd--
    }
    return prefix.takeIf { newEnd - prefix == 1 && current[prefix] == '@' && caretUtf16 == prefix + 1 }
}

internal fun insertComputerPathMention(text: String, triggerIndex: Int, path: String): ComputerPathMentionInsertion? {
    if (triggerIndex !in text.indices || text[triggerIndex] != '@') return null
    val prefix = text.substring(0, triggerIndex)
    val suffix = text.substring(triggerIndex + 1)
    val mention = computerPathReferenceText(path)
    val leading = if (prefix.lastOrNull()?.isWhitespace() == false) " " else ""
    val trailing = if (suffix.firstOrNull()?.isWhitespace() == false) " " else if (suffix.isEmpty()) " " else ""
    val inserted = leading + mention + trailing
    return ComputerPathMentionInsertion(prefix + inserted + suffix, triggerIndex + inserted.length)
}

internal fun computerPathReferenceText(path: String): String =
    if (path.any(Char::isWhitespace) || '"' in path) "@\"${path.replace("\"", "\\\"")}\"" else "@$path"

internal data class GeminiWebMcpCandidate(val handle: String, val subtitle: String?)

private val MCP_DOT_PREFIX_RE = Regex("^Orbis\\s*[·•]\\s*(.+)$", RegexOption.IGNORE_CASE)
private val MCP_ORBIS_PREFIX_RE = Regex("^Orbis(?:\\s+|$)", RegexOption.IGNORE_CASE)
private val MCP_SPLIT_RE = Regex("[,，;]+")
private val MCP_LABEL_AT_RE = Regex("@(.+)\\)\\s*$")

internal fun geminiWebMcpComparisonKey(raw: String): String =
    raw.trim()
        .replace(Regex("^@+"), "")
        .replace(Regex("[·•\\-_:]+"), " ")
        .replace(Regex("\\s+"), " ")
        .trim()
        .lowercase()

internal fun defaultGeminiWebMcpHandle(hostName: String?): String? {
    val cleaned = hostName.orEmpty().trim().replace(Regex("^@+"), "").trim()
    if (cleaned.isEmpty()) return null
    val rawBody = MCP_DOT_PREFIX_RE.matchEntire(cleaned)?.groupValues?.getOrNull(1)?.trim() ?: cleaned
    if (MCP_ORBIS_PREFIX_RE.containsMatchIn(rawBody)) {
        return rawBody.replace(Regex("\\s+"), " ").trim().takeIf(String::isNotEmpty)
    }
    val tokens = rawBody
        .replace(Regex("[-_]+"), " ")
        .replace(Regex("\\s+"), " ")
        .trim()
        .split(" ")
        .filter(String::isNotEmpty)
        .map { token ->
            if (token.matches(Regex("^[a-z]+$"))) token.replaceFirstChar(Char::uppercaseChar) else token
        }
    return if (tokens.isNotEmpty()) "Orbis ${tokens.joinToString(" ")}" else null
}

internal fun geminiWebMcpCandidates(
    currentHostName: String?,
    pairedHostNames: List<String>,
    slashCommands: List<RuntimeSlashCommand>,
    permissionManagement: RuntimePermissionManagement?,
): List<GeminiWebMcpCandidate> {
    val result = mutableListOf<GeminiWebMcpCandidate>()
    val seen = mutableSetOf<String>()
    fun add(raw: String?, subtitle: String?) {
        val cleaned = raw.orEmpty().trim().replace(Regex("^@+"), "").replace(Regex("\\s+"), " ").trim()
        val key = geminiWebMcpComparisonKey(cleaned)
        if (cleaned.isEmpty() || key.isEmpty() || key == "current" || key == "none" || key == "all" || !seen.add(key)) return
        result.add(GeminiWebMcpCandidate(cleaned, subtitle))
    }

    val cmdOptions = slashCommands.firstOrNull { it.name == "mcp" }?.argument?.options.orEmpty()
    val permOptions = permissionManagement?.settings?.firstOrNull { it.id == "geminiWeb.mcp" }?.options.orEmpty()
        .map { RuntimeSlashCommandOption(value = it.value, label = it.label, description = it.description) }
    val allOptions = cmdOptions + permOptions

    val currentLabelHandle = allOptions.firstOrNull { it.value == "current" }
        ?.let { MCP_LABEL_AT_RE.find(it.label)?.groupValues?.getOrNull(1)?.trim() }
        ?.takeIf(String::isNotEmpty)
    if (currentLabelHandle != null) {
        add(currentLabelHandle, L10n.tr("当前电脑 MCP"))
    } else {
        add(defaultGeminiWebMcpHandle(currentHostName), L10n.tr("当前电脑 MCP"))
    }

    for (option in allOptions) {
        if (option.value == "current" || option.value == "none") continue
        if (option.value == "all") {
            val start = option.label.indexOf('(')
            val end = option.label.lastIndexOf(')')
            if (start >= 0 && end > start) {
                for (part in option.label.substring(start + 1, end).split(MCP_SPLIT_RE)) {
                    add(part, L10n.tr("网页已发现 MCP"))
                }
            }
            continue
        }
        for (part in option.value.split(MCP_SPLIT_RE)) {
            add(part, L10n.tr("网页已发现 MCP"))
        }
    }

    for (hostName in pairedHostNames) {
        add(defaultGeminiWebMcpHandle(hostName), L10n.tr("已配对电脑 MCP"))
    }
    return result
}

internal fun insertGeminiWebMcpMention(text: String, triggerIndex: Int, handle: String): ComputerPathMentionInsertion? {
    if (triggerIndex !in text.indices || text[triggerIndex] != '@') return null
    val cleanHandle = handle.trim().replace(Regex("^@+"), "").replace(Regex("\\s+"), " ").trim()
    if (cleanHandle.isEmpty()) return null
    val prefix = text.substring(0, triggerIndex)
    val suffix = text.substring(triggerIndex + 1)
    val mention = "@$cleanHandle"
    val leading = if (prefix.lastOrNull()?.isWhitespace() == false) " " else ""
    val trailing = if (suffix.firstOrNull()?.isWhitespace() == false) " " else if (suffix.isEmpty()) " " else ""
    val inserted = leading + mention + trailing
    return ComputerPathMentionInsertion(prefix + inserted + suffix, triggerIndex + inserted.length)
}

internal fun appendGeminiWebMcpMention(text: String, handle: String): ComputerPathMentionInsertion {
    val cleanHandle = handle.trim().replace(Regex("^@+"), "").replace(Regex("\\s+"), " ").trim()
    if (cleanHandle.isEmpty()) return ComputerPathMentionInsertion(text, text.length)
    val leading = if (text.lastOrNull()?.isWhitespace() == false) " " else ""
    val result = "$text$leading@$cleanHandle "
    return ComputerPathMentionInsertion(result, result.length)
}

/** Same UTF-16 length limit as the deployed user_message schema. */
internal fun userMessageInputError(text: String): String? = when {
    text.trimStart().startsWith("/") -> L10n.tr("斜杠命令只能从当前会话提供的菜单中选择")
    text.trim().length > MAX_USER_MESSAGE_CHARACTERS -> L10n.tr("消息超过 {0} 个字符，请缩短后重试", MAX_USER_MESSAGE_CHARACTERS)
    else -> null
}
