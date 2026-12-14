package com.orbising.orbis

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import org.commonmark.ext.autolink.AutolinkExtension
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.ext.task.list.items.TaskListItemMarker
import org.commonmark.ext.task.list.items.TaskListItemsExtension
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.Node
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text
import org.commonmark.parser.Parser

// Parse the whole message once: reference definitions may follow the blocks that use them.
// The same tree drives both the Compose renderer and inline links.
private val markdownParser = Parser.builder().extensions(
    listOf(
        TablesExtension.create(),
        StrikethroughExtension.create(),
        TaskListItemsExtension.create(),
        AutolinkExtension.create(),
    ),
).build()

internal fun parseMarkdown(markdown: String): List<Node> = markdownChildren(markdownParser.parse(markdown))

internal fun markdownChildren(node: Node): List<Node> = generateSequence(node.firstChild) { it.next }.toList()

internal fun markdownDescendants(nodes: List<Node>): Sequence<Node> = sequence {
    for (node in nodes) {
        yield(node)
        yieldAll(markdownDescendants(markdownChildren(node)))
    }
}

internal fun markdownTableRows(table: TableBlock): List<List<TableCell>> =
    markdownDescendants(markdownChildren(table)).filterIsInstance<TableRow>()
        .map { row -> markdownChildren(row).filterIsInstance<TableCell>() }.toList()

internal const val MARKDOWN_FILE_LINK_ANNOTATION = "computer-file-link"
internal const val MARKDOWN_URL_LINK_ANNOTATION = "url-link"

private val windowsDrivePathRegex = Regex("""^[A-Za-z]:[\\/].*""")
private val uriSchemePrefixRegex = Regex("""^([A-Za-z][A-Za-z0-9+.-]*):(.*)$""")
private val lineAnchorSuffixRegex = Regex("""^(.+?)(:\d+(?:[:\-]\d+)?)$""")
private val lineRangeOnlyRegex = Regex("""^\d+(?:[:\-]\d+)?$""")

internal fun decodePercentUtf8(raw: String): String {
    if ('%' !in raw) return raw
    val out = StringBuilder(raw.length)
    val bytes = java.io.ByteArrayOutputStream()
    var i = 0
    fun flushBytes() {
        if (bytes.size() > 0) {
            out.append(String(bytes.toByteArray(), Charsets.UTF_8))
            bytes.reset()
        }
    }
    while (i < raw.length) {
        if (raw[i] == '%' && i + 2 < raw.length) {
            val hi = Character.digit(raw[i + 1], 16)
            val lo = Character.digit(raw[i + 2], 16)
            if (hi >= 0 && lo >= 0) {
                bytes.write((hi shl 4) or lo)
                i += 3
                continue
            }
        }
        flushBytes()
        out.append(raw[i])
        i++
    }
    flushBytes()
    return out.toString()
}

private fun stripTrailingLineAnchor(path: String): String {
    val match = lineAnchorSuffixRegex.matchEntire(path) ?: return path
    val base = match.groupValues[1]
    if (base.isEmpty() || (base.length == 1 && base[0].isLetter())) return path
    return base
}

internal fun isLegacyDownloadableFilePath(path: String): Boolean =
    messageFileReferenceId(path) != null ||
        (path.startsWith("/") && !path.startsWith("//")) ||
        path.matches(Regex("""^[A-Za-z]:[\\/].+"""))

internal fun markdownFileLinkPath(value: String): String? {
    val candidate = value.trim().removeSurrounding("<", ">").trim()
    if (candidate.isBlank() || candidate.any { it.code < 0x20 || it.code == 0x7f }) return null
    messageFileReferenceId(candidate)?.let { return it }
    if (candidate.startsWith("orbis-message-file:", ignoreCase = true)) return null
    // Protocol-relative web URLs must not become local paths.
    if (candidate.startsWith("//")) return null

    if (candidate.startsWith("file://", ignoreCase = true)) {
        val afterScheme = candidate.substring("file://".length)
        val noFrag = afterScheme.substringBefore('#').substringBefore('?')
        val rawPath = when {
            noFrag.startsWith("/") -> noFrag
            noFrag.startsWith("localhost/", ignoreCase = true) -> noFrag.substring("localhost".length)
            else -> return null
        }
        val decoded = decodePercentUtf8(rawPath)
        if (decoded.isBlank() || decoded.any { it.code < 0x20 || it.code == 0x7f }) return null
        val normalizedDrive = if (decoded.matches(Regex("""^/[A-Za-z]:[\\/].*"""))) decoded.drop(1) else decoded
        return stripTrailingLineAnchor(normalizedDrive).trim().takeIf { it.isNotEmpty() }
    }

    val stripped = candidate.substringBefore('#').substringBefore('?').trim()
    if (stripped.isEmpty() || stripped.startsWith("//")) return null

    if (!windowsDrivePathRegex.matches(stripped)) {
        val schemeMatch = uriSchemePrefixRegex.matchEntire(stripped)
        if (schemeMatch != null) {
            val prefix = schemeMatch.groupValues[1]
            val rest = schemeMatch.groupValues[2]
            val isFilenameWithLine = '.' in prefix &&
                !prefix.startsWith('.') &&
                !prefix.endsWith('.') &&
                lineRangeOnlyRegex.matches(rest)
            if (!isFilenameWithLine) return null
        }
    }

    val withoutLine = stripTrailingLineAnchor(stripped)
    val decoded = decodePercentUtf8(withoutLine).trim()
    if (decoded.isEmpty() || decoded.any { it.code < 0x20 || it.code == 0x7f }) return null
    return decoded
}

data class WorkspaceDirectoryGroup(
    val directoryPath: String,
    val displayName: String,
    val fileCount: Int,
)

internal fun extractMessageWorkspaceDirectoryGroups(
    markdownTexts: List<String>,
    cwd: String,
): List<WorkspaceDirectoryGroup> {
    if (markdownTexts.none { it.contains("](") || it.contains("][") || it.contains("]:") }) {
        return emptyList()
    }
    val trimmedCwd = cwd.trim()
    val uniqueFiles = LinkedHashSet<String>()

    fun walkNonCode(node: Node) {
        when (node) {
            is FencedCodeBlock, is IndentedCodeBlock, is Code -> return
            is Link -> collectTarget(node.destination, trimmedCwd, uniqueFiles)
            is Image -> collectTarget(node.destination, trimmedCwd, uniqueFiles)
        }
        var child = node.firstChild
        while (child != null) {
            walkNonCode(child)
            child = child.next
        }
    }

    for (text in markdownTexts) {
        if (text.isBlank()) continue
        parseMarkdown(text).forEach(::walkNonCode)
    }
    if (uniqueFiles.size < 2) return emptyList()

    val countsByDir = LinkedHashMap<String, Int>()
    for (filePath in uniqueFiles) {
        val dir = sharedWorkspaceParentDirectory(filePath)
        if (dir.isBlank()) continue
        countsByDir[dir] = (countsByDir[dir] ?: 0) + 1
    }

    return countsByDir.entries
        .asSequence()
        .filter { it.value >= 2 }
        .sortedWith(compareByDescending<Map.Entry<String, Int>> { it.value }.thenBy { it.key })
        .take(3)
        .map { (dir, count) ->
            WorkspaceDirectoryGroup(
                directoryPath = dir,
                displayName = sharedWorkspaceFolderDisplayName(dir),
                fileCount = count,
            )
        }
        .toList()
}

private fun collectTarget(destination: String, cwd: String, sink: MutableSet<String>) {
    val parsed = markdownFileLinkPath(destination) ?: return
    if (messageFileReferenceId(parsed) != null) return
    if (parsed.endsWith("/") || parsed.endsWith("\\") || parsed == "." || parsed == "..") return
    val isAbsolute = parsed.startsWith("/") || windowsDrivePathRegex.matches(parsed)
    val resolved = when {
        isAbsolute -> sharedWorkspaceResolveRelativePath("", parsed)
        cwd.isNotEmpty() -> sharedWorkspaceResolveRelativePath(cwd, parsed)
        else -> return
    }
    if (resolved.isNotBlank() && resolved != "/" && !resolved.endsWith("/") && !resolved.endsWith("\\")) {
        sink.add(resolved)
    }
}

internal fun markdownHttpLinkUrl(value: String): String? {
    val candidate = value.trim().removeSurrounding("<", ">")
    return candidate.takeIf { it.matches(Regex("""https?://[^\s<>]+""", RegexOption.IGNORE_CASE)) }
}

internal fun markdownExternalLinkUrl(value: String): String? = markdownHttpLinkUrl(value)
    ?: value.takeIf { it.matches(Regex("""mailto:[^\s<>]+""", RegexOption.IGNORE_CASE)) }

internal fun inlineMarkdown(
    markdown: String,
    linkInteractionListener: LinkInteractionListener? = null,
): AnnotatedString = buildAnnotatedString {
    parseMarkdown(markdown).forEachIndexed { index, node ->
        if (index > 0) append("\n\n")
        append(renderMarkdownInline(node, linkInteractionListener))
    }
}

/** Nested spans are applied to the same text range instead of reparsing substrings with regexes. */
internal fun renderMarkdownInline(
    node: Node,
    linkInteractionListener: LinkInteractionListener? = null,
    linkColor: Color = Color.Unspecified,
): AnnotatedString = buildAnnotatedString {
    fun appendNode(current: Node) {
        fun children() = markdownChildren(current).forEach { appendNode(it) }
        fun linked(destination: String, image: Boolean = false) {
            val start = length
            children()
            if (image && length == start) append(L10n.tr("图片"))
            val filePath = markdownFileLinkPath(destination)
            val target = filePath ?: markdownExternalLinkUrl(destination)
            if (target != null && start < length) {
                addStyle(SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline), start, length)
                addLink(LinkAnnotation.Clickable(target, linkInteractionListener = linkInteractionListener), start, length)
                addStringAnnotation(
                    if (filePath != null) MARKDOWN_FILE_LINK_ANNOTATION else MARKDOWN_URL_LINK_ANNOTATION,
                    target, start, length,
                )
            }
        }
        when (current) {
            is Text -> append(current.literal)
            is Code -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = Color(0x14808080))) {
                append(current.literal)
            }
            is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { children() }
            is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { children() }
            is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { children() }
            is Link -> linked(current.destination)
            is Image -> linked(current.destination, image = true)
            is SoftLineBreak -> append(" ")
            is HardLineBreak -> append('\n')
            is HtmlInline -> if (current.literal.matches(Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE))) {
                append('\n')
            } else {
                append(current.literal)
            }
            is FencedCodeBlock -> append(current.literal.removeSuffix("\n"))
            is IndentedCodeBlock -> append(current.literal.removeSuffix("\n"))
            is HtmlBlock -> append(current.literal.removeSuffix("\n"))
            is TaskListItemMarker -> Unit
            else -> markdownChildren(current).forEachIndexed { index, child ->
                if (index > 0 && child is org.commonmark.node.Block) append('\n')
                appendNode(child)
            }
        }
    }
    appendNode(node)
}
