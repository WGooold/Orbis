package com.orbising.orbis

import android.app.Activity
import android.content.ClipData
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Environment
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.commonmark.node.Code
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.Node
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale
import java.util.zip.Deflater
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

private const val MAX_OFFLINE_SCAN_PATHS = 128
private const val MAX_OFFLINE_RECURSIVE_FILES = 64
private const val MAX_HTML_TAG_SCAN_CHARS = 65_536
private const val MAX_OFFLINE_EXPORT_ZIP_BYTES = 64 * 1024 * 1024
private const val EXPORT_STALE_TTL_MS = 24L * 60L * 60L * 1000L

private val WIN_DRIVE_PREFIX_REGEX = Regex("""^([A-Za-z]):(?:[\\/]|$)""")
private val VIRTUAL_WIN_DRIVE_SEGMENT_REGEX = Regex("""^win-drive-([A-Za-z])$""")
private val IGNORED_WEB_SCHEME_REGEX = Regex(
    """^(?:https?:|data:|blob:|mailto:|tel:|javascript:|about:|orbis-message-file:|ftp:|wss?:|sms:|cid:|urn:)""",
    RegexOption.IGNORE_CASE,
)
private val GENERIC_URI_SCHEME_REGEX = Regex("""^[A-Za-z][A-Za-z0-9+.-]*:""")
private val FETCH_EXTENSION_REGEX = Regex("""\.[A-Za-z0-9]{1,10}$""")
private val TRAILING_LINE_SUFFIX_REGEX = Regex("""^(.+?):(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?$""")
private val SKIP_HTML_LINK_RELS = setOf("canonical", "alternate", "preconnect", "dns-prefetch")

internal fun inferSharedWorkspaceMimeType(pathOrName: String): String {
    val ext = pathOrName.substringBefore('#').substringBefore('?')
        .substringAfterLast('/')
        .substringAfterLast('\\')
        .substringAfterLast('.', "")
        .lowercase(Locale.ROOT)
    return when (ext) {
        "html", "htm" -> "text/html; charset=utf-8"
        "css" -> "text/css; charset=utf-8"
        "js", "mjs", "cjs" -> "application/javascript; charset=utf-8"
        "json", "map", "geojson" -> "application/json; charset=utf-8"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "bmp" -> "image/bmp"
        "ico" -> "image/x-icon"
        "avif" -> "image/avif"
        "heic" -> "image/heic"
        "woff2" -> "font/woff2"
        "woff" -> "font/woff"
        "ttf" -> "font/ttf"
        "otf" -> "font/otf"
        "eot" -> "application/vnd.ms-fontobject"
        "wasm" -> "application/wasm"
        "xml" -> "application/xml; charset=utf-8"
        "pdf" -> "application/pdf"
        "mp4", "m4v" -> "video/mp4"
        "webm" -> "video/webm"
        "ogg" -> "audio/ogg"
        "mp3" -> "audio/mpeg"
        "wav" -> "audio/wav"
        "m4a" -> "audio/mp4"
        "csv" -> "text/csv; charset=utf-8"
        "zip" -> "application/zip"
        "txt", "md", "markdown", "log", "yaml", "yml", "toml" -> "text/plain; charset=utf-8"
        else -> "application/octet-stream"
    }
}

private fun collapsePathSegments(raw: String): List<String> {
    val stack = ArrayDeque<String>()
    for (part in raw.split('/', '\\')) {
        when (part) {
            "", "." -> Unit
            ".." -> if (stack.isNotEmpty()) stack.removeLast()
            else -> stack.addLast(part)
        }
    }
    return stack.toList()
}

/**
 * Maps a host file path to a virtual path below the isolated preview origin root so browser
 * relative resolution (including `../`) works naturally without clamping at origin `/`.
 */
internal fun workspaceVirtualWebPath(hostPath: String): String {
    val trimmed = hostPath.trim()
    if (trimmed.isEmpty()) return "page.html"
    val winMatch = WIN_DRIVE_PREFIX_REGEX.find(trimmed)
    if (winMatch != null) {
        val drive = winMatch.groupValues[1].uppercase(Locale.ROOT)
        val rest = collapsePathSegments(trimmed.substring(2))
        return if (rest.isEmpty()) "win-drive-$drive" else "win-drive-$drive/${rest.joinToString("/")}"
    }
    val segments = collapsePathSegments(trimmed)
    return if (segments.isEmpty()) "page.html" else segments.joinToString("/")
}

/**
 * Maps a WebView virtual request path back to the corresponding host filesystem path,
 * stripping `?query` / `#hash`, decoding UTF-8 percent escapes safely, and preserving
 * Windows drive/separator conventions from [baseHostPath].
 */
internal fun workspaceHostPathFromVirtualWebPath(virtualPath: String, baseHostPath: String): String {
    val stripped = virtualPath.substringBefore('#').substringBefore('?')
    val decoded = decodePercentUtf8(stripped).trim()
    val segments = collapsePathSegments(decoded)
    val baseTrimmed = baseHostPath.trim()
    val baseWinMatch = WIN_DRIVE_PREFIX_REGEX.find(baseTrimmed)
    val baseUseForwardSlash = baseTrimmed.contains('/') && !baseTrimmed.contains('\\')
    val winSep = if (baseUseForwardSlash) "/" else "\\"

    val first = segments.firstOrNull()
    val driveSegMatch = first?.let(VIRTUAL_WIN_DRIVE_SEGMENT_REGEX::matchEntire)
    if (driveSegMatch != null) {
        val drive = driveSegMatch.groupValues[1].uppercase(Locale.ROOT)
        val rest = segments.drop(1)
        return if (rest.isEmpty()) "$drive:$winSep" else "$drive:$winSep${rest.joinToString(winSep)}"
    }

    if (baseWinMatch != null) {
        val drive = baseWinMatch.groupValues[1].uppercase(Locale.ROOT)
        return if (segments.isEmpty()) "$drive:$winSep" else "$drive:$winSep${segments.joinToString(winSep)}"
    }

    return "/" + segments.joinToString("/")
}

/**
 * Canonical path key for offline lookup: resolves `.` / `..`, normalizes separators to `/`,
 * and lowercases Windows drive paths for case-insensitive matching.
 */
internal fun normalizeOfflineSourcePath(path: String): String {
    var trimmed = path.trim()
    if (trimmed.isEmpty()) return ""
    if (trimmed.length >= 3 && trimmed[0] == '/' && trimmed[1].isLetter() && trimmed[2] == ':' &&
        (trimmed.length == 3 || trimmed[3] == '/' || trimmed[3] == '\\')
    ) {
        trimmed = trimmed.substring(1)
    }
    val winMatch = WIN_DRIVE_PREFIX_REGEX.find(trimmed)
    if (winMatch != null) {
        val drive = winMatch.groupValues[1].lowercase(Locale.ROOT)
        val rest = collapsePathSegments(trimmed.substring(2)).map { it.lowercase(Locale.ROOT) }
        return if (rest.isEmpty()) "$drive:/" else "$drive:/${rest.joinToString("/")}"
    }
    val leadingSlash = trimmed.startsWith("/")
    val segments = collapsePathSegments(trimmed)
    return if (leadingSlash) "/" + segments.joinToString("/") else segments.joinToString("/")
}

private fun ArtifactDownload.effectiveSourcePath(): String? =
    sourcePath?.trim()?.takeIf { it.isNotEmpty() }
        ?: artifact?.path?.trim()?.takeIf { it.isNotEmpty() }

/**
 * Finds the best matching completed local download for [resolvedPath] without any Host connection.
 * Prefers exact normalized `sourcePath` matches on the same `hostId`, with a path-boundary
 * multi-segment suffix fallback when needed.
 */
internal fun findMatchingOfflineDownload(
    resolvedPath: String,
    hostId: String?,
    downloads: Collection<ArtifactDownload>,
): ArtifactDownload? {
    val targetNorm = normalizeOfflineSourcePath(resolvedPath)
    if (targetNorm.isEmpty()) return null
    val wantedHost = hostId?.trim()?.takeIf { it.isNotEmpty() }

    val candidates = downloads.filter { dl ->
        dl.status == "completed" &&
            !dl.savedLocation.isNullOrBlank() &&
            (wantedHost == null || dl.hostId == null || dl.hostId == wantedHost) &&
            dl.effectiveSourcePath() != null
    }
    if (candidates.isEmpty()) return null

    fun hostPriority(dl: ArtifactDownload): Int =
        if (wantedHost != null && dl.hostId == wantedHost) 1 else 0

    val exactMatches = candidates.filter { dl ->
        normalizeOfflineSourcePath(dl.effectiveSourcePath().orEmpty()) == targetNorm
    }
    if (exactMatches.isNotEmpty()) {
        return exactMatches.maxWithOrNull(
            compareBy<ArtifactDownload> { hostPriority(it) }.thenBy { it.createdAt },
        )
    }

    val targetTrimmed = targetNorm.trimStart('/')
    val targetSegments = targetTrimmed.split('/').filter { it.isNotEmpty() }
    if (targetSegments.size < 2) return null

    var bestFallback: ArtifactDownload? = null
    var bestMatchLen = 0
    for (dl in candidates) {
        val candNorm = normalizeOfflineSourcePath(dl.effectiveSourcePath().orEmpty())
        val candTrimmed = candNorm.trimStart('/')
        val candSegments = candTrimmed.split('/').filter { it.isNotEmpty() }
        if (candSegments.size < 2) continue
        val matchesSuffix = targetNorm.endsWith("/$candTrimmed") || candNorm.endsWith("/$targetTrimmed")
        if (!matchesSuffix) continue
        val matchedLen = minOf(candTrimmed.length, targetTrimmed.length)
        val currentBest = bestFallback
        if (currentBest == null ||
            matchedLen > bestMatchLen ||
            (matchedLen == bestMatchLen &&
                (hostPriority(dl) > hostPriority(currentBest) ||
                    (hostPriority(dl) == hostPriority(currentBest) && dl.createdAt > currentBest.createdAt)))
        ) {
            bestFallback = dl
            bestMatchLen = matchedLen
        }
    }
    return bestFallback
}

private enum class OfflineScanKind { HTML, MARKDOWN, CSS, JS }

private data class OfflineExtractedRef(
    val raw: String,
    val stripLineSuffix: Boolean = false,
    val baseDocumentDir: Boolean = false,
)

private fun decodeBasicHtmlEntities(value: String): String {
    if ('&' !in value) return value
    return Regex("""&(?:amp|lt|gt|quot|apos|#39|#x27);""", RegexOption.IGNORE_CASE).replace(value) { m ->
        when (m.value.lowercase(Locale.ROOT)) {
            "&amp;" -> "&"
            "&lt;" -> "<"
            "&gt;" -> ">"
            "&quot;" -> "\""
            "&apos;", "&#39;", "&#x27;" -> "'"
            else -> m.value
        }
    }
}

private fun hasControlChars(value: String): Boolean =
    value.any { it.code < 0x20 || it.code == 0x7f }

private fun parseSrcsetUrls(value: String): List<String> {
    val urls = ArrayList<String>()
    var i = 0
    val len = value.length
    while (i < len) {
        while (i < len && (value[i] == ',' || value[i].isWhitespace())) i++
        if (i >= len) break
        val start = i
        val isDataUri = value.regionMatches(i, "data:", 0, 5, ignoreCase = true)
        while (i < len) {
            val ch = value[i]
            if (ch.isWhitespace()) break
            if (!isDataUri && ch == ',') break
            i++
        }
        val candidate = value.substring(start, i).trim()
        if (candidate.isNotEmpty()) urls.add(candidate)
        while (i < len && value[i] != ',') i++
        if (i < len && value[i] == ',') i++
    }
    return urls
}

private data class HtmlAttrSpan(
    val name: String,
    val rawName: String,
    val value: String,
    val fullStart: Int,
    val fullEnd: Int,
    val quoteChar: Char?,
)

private fun parseHtmlAttributeSpans(rawAttrs: String): List<HtmlAttrSpan> {
    val result = ArrayList<HtmlAttrSpan>()
    var i = 0
    val len = rawAttrs.length
    while (i < len) {
        while (i < len && (rawAttrs[i].isWhitespace() || rawAttrs[i] == '/')) i++
        if (i >= len) break
        val nameStart = i
        while (i < len && !rawAttrs[i].isWhitespace() && rawAttrs[i] != '=' && rawAttrs[i] != '/' && rawAttrs[i] != '>') {
            i++
        }
        if (i == nameStart) {
            i++
            continue
        }
        val rawName = rawAttrs.substring(nameStart, i)
        val lowerName = rawName.lowercase(Locale.ROOT)
        var j = i
        while (j < len && rawAttrs[j].isWhitespace()) j++
        if (j < len && rawAttrs[j] == '=') {
            j++
            while (j < len && rawAttrs[j].isWhitespace()) j++
            val quote: Char?
            val valStart: Int
            val valEnd: Int
            val attrEnd: Int
            if (j < len && (rawAttrs[j] == '"' || rawAttrs[j] == '\'')) {
                quote = rawAttrs[j]
                valStart = j + 1
                var k = valStart
                while (k < len && rawAttrs[k] != quote) k++
                valEnd = k
                attrEnd = if (k < len) k + 1 else k
            } else {
                quote = null
                valStart = j
                var k = j
                while (k < len && !rawAttrs[k].isWhitespace() && rawAttrs[k] != '>') k++
                valEnd = k
                attrEnd = k
            }
            val decodedVal = decodeBasicHtmlEntities(rawAttrs.substring(valStart, valEnd))
            result.add(HtmlAttrSpan(lowerName, rawName, decodedVal, nameStart, attrEnd, quote))
            i = attrEnd
        } else {
            result.add(HtmlAttrSpan(lowerName, rawName, "", nameStart, i, null))
            i = j
        }
    }
    return result
}

private fun findHtmlTagEnd(html: String, start: Int): Int {
    val limit = minOf(html.length, start + MAX_HTML_TAG_SCAN_CHARS)
    var quote: Char? = null
    for (i in start until limit) {
        val ch = html[i]
        if (quote != null) {
            if (ch == quote) quote = null
            continue
        }
        if (ch == '"' || ch == '\'') {
            quote = ch
        } else if (ch == '>') {
            return i
        }
    }
    return -1
}

private data class ClosingTagMatch(val contentEnd: Int, val nextIndex: Int)

private fun findHtmlClosingTag(html: String, start: Int, tagName: String): ClosingTagMatch? {
    val needle = "</$tagName"
    var searchFrom = start
    while (searchFrom < html.length) {
        val idx = html.indexOf(needle, startIndex = searchFrom, ignoreCase = true)
        if (idx < 0) return null
        val afterIdx = idx + needle.length
        val after = html.getOrNull(afterIdx)
        if (after == null || after == '>' || after.isWhitespace()) {
            val gt = html.indexOf('>', startIndex = afterIdx)
            return ClosingTagMatch(idx, if (gt >= 0) gt + 1 else html.length)
        }
        searchFrom = afterIdx
    }
    return null
}

private fun isJavaScriptScriptType(typeAttr: String?): Boolean {
    if (typeAttr == null) return true
    val normalized = typeAttr.substringBefore(';').trim().lowercase(Locale.ROOT)
    return normalized.isEmpty() ||
        normalized == "module" ||
        normalized == "text/javascript" ||
        normalized == "application/javascript" ||
        normalized == "text/ecmascript" ||
        normalized == "application/ecmascript"
}

private val CSS_COMMENT_OR_STRING_REGEX = Regex(""""(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|/\*[\s\S]*?\*/""")
private val CSS_REF_REGEX = Regex(
    """@import\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')|\burl\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^)"']+?))\s*\)""",
    RegexOption.IGNORE_CASE,
)

private fun extractCssRefs(css: String): List<String> {
    val stripped = CSS_COMMENT_OR_STRING_REGEX.replace(css) { m ->
        if (m.value.startsWith("/*")) " " else m.value
    }
    val refs = ArrayList<String>()
    for (m in CSS_REF_REGEX.findAll(stripped)) {
        val raw = (1..5).firstNotNullOfOrNull { idx -> m.groupValues[idx].takeIf { it.isNotEmpty() } } ?: continue
        val cleaned = raw.trim().replace(Regex("""\\(["'\\ ])"""), "$1")
        if (cleaned.isNotEmpty()) refs.add(cleaned)
    }
    return refs
}

private val JS_COMMENT_OR_STRING_REGEX = Regex(
    """"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`|//[^\r\n]*|/\*[\s\S]*?\*/""",
)
private val JS_REF_REGEX = Regex(
    """\b(?:import|export)\s+(?:type\s+)?(?:[\w$*,\s]+|\{[^};]*\}|[\w$*,\s]*\{[^};]*\})\s*from\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')""" +
        """|\bimport\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')""" +
        """|\bimport\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`${'$'}{}\r\n]+)`)\s*[,)]""" +
        """|\bfetch\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`${'$'}{}\r\n]+)`)\s*[,)]""" +
        """|\.open\s*\(\s*(?:"(?i:GET|POST|HEAD)"|'(?i:GET|POST|HEAD)')\s*,\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`${'$'}{}\r\n]+)`)""",
)

private fun isRelativeJsModuleSpec(spec: String): Boolean =
    spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("file://", ignoreCase = true)

private fun isRelativeFetchTarget(target: String): Boolean {
    if (target.startsWith("./") || target.startsWith("../") || target.startsWith("file://", ignoreCase = true)) {
        return true
    }
    if (target.startsWith("/") || target.startsWith("#") || target.startsWith("//") || IGNORED_WEB_SCHEME_REGEX.containsMatchIn(target)) {
        return false
    }
    if (GENERIC_URI_SCHEME_REGEX.containsMatchIn(target)) return false
    val withoutQuery = target.substringBefore('#').substringBefore('?')
    return FETCH_EXTENSION_REGEX.containsMatchIn(withoutQuery)
}

private fun extractJsRefs(js: String): List<OfflineExtractedRef> {
    val stripped = JS_COMMENT_OR_STRING_REGEX.replace(js) { m ->
        if (m.value.startsWith("//") || m.value.startsWith("/*")) " " else m.value
    }
    val refs = ArrayList<OfflineExtractedRef>()
    for (m in JS_REF_REGEX.findAll(stripped)) {
        val moduleSpec = (1..7).firstNotNullOfOrNull { idx -> m.groupValues[idx].takeIf { it.isNotEmpty() } }
        if (moduleSpec != null) {
            val trimmed = moduleSpec.trim()
            if (isRelativeJsModuleSpec(trimmed)) {
                refs.add(OfflineExtractedRef(raw = trimmed, baseDocumentDir = false))
            }
            continue
        }
        val fetchTarget = (8..13).firstNotNullOfOrNull { idx -> m.groupValues[idx].takeIf { it.isNotEmpty() } }
        if (fetchTarget != null) {
            val trimmed = fetchTarget.trim()
            if (isRelativeFetchTarget(trimmed)) {
                refs.add(OfflineExtractedRef(raw = trimmed, baseDocumentDir = true))
            }
        }
    }
    return refs
}

private fun extractHtmlRefs(html: String, markdownHtmlMode: Boolean): List<OfflineExtractedRef> {
    val refs = ArrayList<OfflineExtractedRef>()
    var i = 0
    val len = html.length
    while (i < len) {
        val lt = html.indexOf('<', startIndex = i)
        if (lt < 0) break
        if (html.startsWith("<!--", lt)) {
            val commentEnd = html.indexOf("-->", startIndex = lt + 4)
            if (commentEnd < 0) break
            i = commentEnd + 3
            continue
        }
        val nextCh = html.getOrNull(lt + 1)
        if (nextCh == null || !nextCh.isLetter()) {
            i = lt + 1
            continue
        }
        var nameEnd = lt + 1
        while (nameEnd < len && (html[nameEnd].isLetterOrDigit() || html[nameEnd] == ':' || html[nameEnd] == '-')) {
            nameEnd++
        }
        val tagName = html.substring(lt + 1, nameEnd).lowercase(Locale.ROOT)
        val gt = findHtmlTagEnd(html, nameEnd)
        if (gt < 0) {
            i = nameEnd
            continue
        }
        val rawAttrs = html.substring(nameEnd, gt)
        val selfClosing = rawAttrs.trimEnd().endsWith("/")
        val attrs = parseHtmlAttributeSpans(rawAttrs).associateBy({ it.name }, { it.value })
        i = gt + 1

        if (markdownHtmlMode && (tagName == "code" || tagName == "pre") && !selfClosing) {
            val closed = findHtmlClosingTag(html, i, tagName)
            if (closed != null) i = closed.nextIndex
            continue
        }

        if (tagName == "script") {
            attrs["src"]?.takeIf { it.isNotBlank() }?.let { refs.add(OfflineExtractedRef(it)) }
            if (!selfClosing) {
                val closed = findHtmlClosingTag(html, i, "script")
                val body = if (closed != null) html.substring(i, closed.contentEnd) else html.substring(i)
                i = closed?.nextIndex ?: len
                if (!markdownHtmlMode && body.isNotBlank() && isJavaScriptScriptType(attrs["type"])) {
                    refs.addAll(extractJsRefs(body))
                }
            }
            continue
        }

        if (tagName == "style") {
            if (!selfClosing) {
                val closed = findHtmlClosingTag(html, i, "style")
                val body = if (closed != null) html.substring(i, closed.contentEnd) else html.substring(i)
                i = closed?.nextIndex ?: len
                if (!markdownHtmlMode && body.isNotBlank()) {
                    extractCssRefs(body).forEach { refs.add(OfflineExtractedRef(it)) }
                }
            }
            continue
        }

        attrs["style"]?.takeIf { it.isNotBlank() }?.let { inlineStyle ->
            extractCssRefs(inlineStyle).forEach { refs.add(OfflineExtractedRef(it)) }
        }

        when (tagName) {
            "img", "source" -> {
                attrs["src"]?.takeIf { it.isNotBlank() }?.let { refs.add(OfflineExtractedRef(it)) }
                attrs["srcset"]?.takeIf { it.isNotBlank() }?.let { srcset ->
                    parseSrcsetUrls(srcset).forEach { refs.add(OfflineExtractedRef(it)) }
                }
            }
            "video" -> {
                attrs["src"]?.takeIf { it.isNotBlank() }?.let { refs.add(OfflineExtractedRef(it)) }
                attrs["poster"]?.takeIf { it.isNotBlank() }?.let { refs.add(OfflineExtractedRef(it)) }
            }
            "audio" -> {
                attrs["src"]?.takeIf { it.isNotBlank() }?.let { refs.add(OfflineExtractedRef(it)) }
            }
            "link" -> if (!markdownHtmlMode) {
                val relTokens = attrs["rel"].orEmpty().lowercase(Locale.ROOT).split(Regex("""\s+""")).filter { it.isNotEmpty() }
                val shouldSkip = relTokens.any { it in SKIP_HTML_LINK_RELS } &&
                    "stylesheet" !in relTokens &&
                    "icon" !in relTokens &&
                    "preload" !in relTokens &&
                    "modulepreload" !in relTokens
                if (!shouldSkip) {
                    attrs["href"]?.takeIf { it.isNotBlank() }?.let { refs.add(OfflineExtractedRef(it)) }
                    attrs["imagesrcset"]?.takeIf { it.isNotBlank() }?.let { srcset ->
                        parseSrcsetUrls(srcset).forEach { refs.add(OfflineExtractedRef(it)) }
                    }
                }
            }
            "iframe", "embed", "track" -> if (!markdownHtmlMode) {
                attrs["src"]?.takeIf { it.isNotBlank() }?.let { refs.add(OfflineExtractedRef(it)) }
            }
            "object" -> if (!markdownHtmlMode) {
                attrs["data"]?.takeIf { it.isNotBlank() }?.let { refs.add(OfflineExtractedRef(it)) }
            }
            "a" -> if (markdownHtmlMode) {
                attrs["href"]?.takeIf { it.isNotBlank() }?.let {
                    refs.add(OfflineExtractedRef(it, stripLineSuffix = true))
                }
            }
        }
    }
    return refs
}

private val INLINE_CODE_HTML_TAG_REGEX = Regex("""^<(/?)(code|pre)\b[^>]*>$""", RegexOption.IGNORE_CASE)

private fun extractMarkdownRefs(markdown: String): List<OfflineExtractedRef> {
    val refs = ArrayList<OfflineExtractedRef>()
    val roots = runCatching { parseMarkdown(markdown) }.getOrDefault(emptyList())

    fun walk(nodes: List<Node>) {
        var codeHtmlDepth = 0
        for (node in nodes) {
            when (node) {
                is FencedCodeBlock, is IndentedCodeBlock, is Code -> continue
                is HtmlBlock -> {
                    val raw = node.literal.orEmpty()
                    if (codeHtmlDepth == 0) {
                        refs.addAll(extractHtmlRefs(raw, markdownHtmlMode = true))
                    }
                    continue
                }
                is HtmlInline -> {
                    val raw = node.literal.orEmpty().trim()
                    val codeTag = INLINE_CODE_HTML_TAG_REGEX.matchEntire(raw)
                    if (codeTag != null) {
                        if (codeTag.groupValues[1] == "/") {
                            codeHtmlDepth = maxOf(0, codeHtmlDepth - 1)
                        } else if (!raw.endsWith("/>")) {
                            codeHtmlDepth++
                        }
                        continue
                    }
                    if (codeHtmlDepth == 0) {
                        refs.addAll(extractHtmlRefs(raw, markdownHtmlMode = true))
                    }
                    continue
                }
            }
            if (codeHtmlDepth > 0) continue
            when (node) {
                is Image -> {
                    val dest = node.destination.orEmpty().trim()
                    if (dest.isNotEmpty()) refs.add(OfflineExtractedRef(dest, stripLineSuffix = false))
                }
                is Link -> {
                    val dest = node.destination.orEmpty().trim()
                    if (dest.isNotEmpty()) refs.add(OfflineExtractedRef(dest, stripLineSuffix = true))
                }
            }
            val children = markdownChildren(node)
            if (children.isNotEmpty()) walk(children)
        }
    }

    walk(roots)
    return refs
}

private fun stripOfflineLineSuffix(path: String): String {
    val match = TRAILING_LINE_SUFFIX_REGEX.matchEntire(path) ?: return path
    val base = match.groupValues[1]
    if (base.isEmpty() || (base.length == 1 && base[0].isLetter())) return path
    return base
}

private fun resolveOfflineLocalReference(
    rawRef: String,
    baseDir: String,
    stripLineSuffix: Boolean,
): String? {
    var trimmed = rawRef.trim()
    if (trimmed.startsWith("<") && trimmed.endsWith(">") && trimmed.length > 2) {
        trimmed = trimmed.substring(1, trimmed.length - 1).trim()
    }
    if (trimmed.isEmpty() || trimmed.length > 2048 || hasControlChars(trimmed)) return null
    if (trimmed.startsWith("#") || trimmed.startsWith("//") || IGNORED_WEB_SCHEME_REGEX.containsMatchIn(trimmed)) {
        return null
    }

    val localTarget = if (trimmed.startsWith("file://", ignoreCase = true)) {
        val parsed = markdownFileLinkPath(trimmed) ?: return null
        if (stripLineSuffix) stripOfflineLineSuffix(parsed) else parsed
    } else {
        val stripped = trimmed.substringBefore('#').substringBefore('?').trim()
        if (stripped.isEmpty()) return null
        val decoded = decodePercentUtf8(stripped).trim()
        if (decoded.isEmpty() || hasControlChars(decoded)) return null
        val withoutLine = if (stripLineSuffix) stripOfflineLineSuffix(decoded) else decoded
        if (withoutLine.isEmpty()) return null
        if (GENERIC_URI_SCHEME_REGEX.containsMatchIn(withoutLine) && !WIN_DRIVE_PREFIX_REGEX.containsMatchIn(withoutLine)) {
            return null
        }
        withoutLine
    }

    if (localTarget.isEmpty() || hasControlChars(localTarget)) return null
    if (localTarget == "." || localTarget == ".." || localTarget.endsWith("/") || localTarget.endsWith("\\")) {
        return null
    }
    val baseIsWindows = WIN_DRIVE_PREFIX_REGEX.containsMatchIn(baseDir.trim())
    val targetIsWindows = WIN_DRIVE_PREFIX_REGEX.containsMatchIn(localTarget)
    if (!baseIsWindows && targetIsWindows) return null

    val resolved = sharedWorkspaceResolveRelativePath(baseDir, localTarget)
    if (resolved.isBlank() || resolved == "/" || resolved.endsWith("/") || resolved.endsWith("\\") || resolved.length > 4096) {
        return null
    }
    return resolved
}

/**
 * Offline dependency scanner for HTML and Markdown documents. Resolves local references
 * against [baseSourcePath], optionally recursing into referenced `.css`/`.js`/`.mjs` files
 * up to [maxDepth] with cycle protection and a hard cap of 128 paths.
 */
internal fun scanOfflineReferencedPaths(
    text: String,
    baseSourcePath: String,
    isMarkdown: Boolean,
    maxDepth: Int = 3,
    readText: ((String) -> String?)? = null,
): List<String> {
    if (text.isBlank() || baseSourcePath.isBlank()) return emptyList()
    val safeMaxDepth = maxDepth.coerceAtLeast(0)
    val rootNorm = normalizeOfflineSourcePath(baseSourcePath)
    val rootDir = sharedWorkspaceParentDirectory(baseSourcePath)

    val visitedRecursive = HashSet<String>().apply {
        if (rootNorm.isNotEmpty()) add(rootNorm)
    }
    val seenResultNorms = LinkedHashSet<String>()
    val results = ArrayList<String>()
    var recursiveFilesQueued = 0

    data class QueueItem(
        val filePath: String,
        val kind: OfflineScanKind,
        val depth: Int,
        val content: String,
    )

    val queue = ArrayDeque<QueueItem>()
    queue.addLast(
        QueueItem(
            filePath = baseSourcePath,
            kind = if (isMarkdown) OfflineScanKind.MARKDOWN else OfflineScanKind.HTML,
            depth = 0,
            content = text,
        ),
    )

    while (queue.isNotEmpty() && results.size < MAX_OFFLINE_SCAN_PATHS) {
        val current = queue.removeFirst()
        val extracted = when (current.kind) {
            OfflineScanKind.HTML -> extractHtmlRefs(current.content, markdownHtmlMode = false)
            OfflineScanKind.MARKDOWN -> extractMarkdownRefs(current.content)
            OfflineScanKind.CSS -> extractCssRefs(current.content).map { OfflineExtractedRef(it) }
            OfflineScanKind.JS -> extractJsRefs(current.content)
        }
        val currentDir = sharedWorkspaceParentDirectory(current.filePath)

        for (item in extracted) {
            if (results.size >= MAX_OFFLINE_SCAN_PATHS) break
            val baseDir = if (item.baseDocumentDir) rootDir else currentDir
            val resolved = resolveOfflineLocalReference(item.raw, baseDir, item.stripLineSuffix) ?: continue
            val norm = normalizeOfflineSourcePath(resolved)
            if (norm.isEmpty() || norm == rootNorm) continue
            if (seenResultNorms.add(norm)) {
                results.add(resolved)
            }

            if (!isMarkdown && current.depth < safeMaxDepth && readText != null && recursiveFilesQueued < MAX_OFFLINE_RECURSIVE_FILES) {
                val ext = resolved.substringAfterLast('/').substringAfterLast('\\')
                    .substringAfterLast('.', "")
                    .lowercase(Locale.ROOT)
                if (ext == "css" || ext == "js" || ext == "mjs") {
                    if (visitedRecursive.add(norm)) {
                        val childText = readText(resolved)
                        if (!childText.isNullOrBlank()) {
                            recursiveFilesQueued++
                            queue.addLast(
                                QueueItem(
                                    filePath = resolved,
                                    kind = if (ext == "css") OfflineScanKind.CSS else OfflineScanKind.JS,
                                    depth = current.depth + 1,
                                    content = childText,
                                ),
                            )
                        }
                    }
                }
            }
        }
    }

    return results
}

/**
 * Collects deduplicated same-host completed downloads referenced by [mainText], excluding [mainTask].
 */
internal fun collectOfflineDownloadedDependencies(
    mainTask: ArtifactDownload,
    mainText: String,
    isMarkdown: Boolean,
    downloads: Collection<ArtifactDownload>,
    readText: ((ArtifactDownload) -> String?)? = null,
): List<ArtifactDownload> {
    val mainSourcePath = mainTask.effectiveSourcePath() ?: return emptyList()
    val hostId = mainTask.hostId
    val referencedPaths = scanOfflineReferencedPaths(
        text = mainText,
        baseSourcePath = mainSourcePath,
        isMarkdown = isMarkdown,
        maxDepth = 3,
        readText = if (readText != null) { path ->
            val match = findMatchingOfflineDownload(path, hostId, downloads)
            if (match != null && match.taskId != mainTask.taskId) readText(match) else null
        } else null,
    )
    val seenTaskIds = LinkedHashSet<String>()
    val seenNormPaths = LinkedHashSet<String>()
    val deps = ArrayList<ArtifactDownload>()
    for (refPath in referencedPaths) {
        val match = findMatchingOfflineDownload(refPath, hostId, downloads) ?: continue
        if (match.taskId == mainTask.taskId) continue
        val norm = normalizeOfflineSourcePath(match.effectiveSourcePath().orEmpty())
        if (seenTaskIds.add(match.taskId) && (norm.isEmpty() || seenNormPaths.add(norm))) {
            deps.add(match)
        }
    }
    return deps
}

/**
 * Bundles an HTML document and its locally resolved CSS, JS, images, fonts, and fetchable data
 * assets into a standalone single-file HTML payload under [maxTotalBytes].
 */
internal object OfflineHtmlBundler {
    private class ByteBudget(val maxBytes: Int, initialUsed: Int) {
        var used: Int = initialUsed
            private set

        fun tryConsume(additionalBytes: Int): Boolean {
            if (additionalBytes <= 0) return true
            if (used.toLong() + additionalBytes.toLong() > maxBytes.toLong()) return false
            used += additionalBytes
            return true
        }
    }

    private val CLOSING_SCRIPT_REGEX = Regex("</script", RegexOption.IGNORE_CASE)
    private val CLOSING_STYLE_REGEX = Regex("</style", RegexOption.IGNORE_CASE)
    private val HEAD_OPEN_REGEX = Regex("<head(?:\\s[^>]*)?>", RegexOption.IGNORE_CASE)
    private val BODY_CLOSE_REGEX = Regex("</body\\s*>", RegexOption.IGNORE_CASE)

    fun buildStandaloneHtml(
        mainSourcePath: String,
        mainHtmlBytes: ByteArray,
        resolveAsset: (resolvedSourcePath: String) -> Pair<ByteArray, String>?,
        maxTotalBytes: Int = 32 * 1024 * 1024,
    ): ByteArray {
        if (mainHtmlBytes.isEmpty() || mainHtmlBytes.size > maxTotalBytes) {
            return mainHtmlBytes
        }
        val originalHtml = mainHtmlBytes.toString(Charsets.UTF_8)
        val mainDir = sharedWorkspaceParentDirectory(mainSourcePath)
        val budget = ByteBudget(maxTotalBytes, mainHtmlBytes.size)
        val directlyInlinedNorms = HashSet<String>()
        val jsFetchCandidateNorms = HashSet<String>()
        val cachedAssets = HashMap<String, Pair<ByteArray, String>?>()

        fun loadAsset(resolvedPath: String): Pair<ByteArray, String>? {
            val norm = normalizeOfflineSourcePath(resolvedPath)
            if (norm.isEmpty()) return null
            if (cachedAssets.containsKey(norm)) return cachedAssets[norm]
            val fetched = resolveAsset(resolvedPath)
            cachedAssets[norm] = fetched
            return fetched
        }

        fun toDataUri(resolvedPath: String, bytes: ByteArray, mimeType: String?): String? {
            val baseMime = mimeType?.substringBefore(';')?.trim()?.takeIf { it.isNotEmpty() }
                ?: inferSharedWorkspaceMimeType(resolvedPath).substringBefore(';').trim()
            val estimatedEncodedLen = ((bytes.size + 2) / 3) * 4 + baseMime.length + 14
            if (!budget.tryConsume(estimatedEncodedLen)) return null
            val b64 = Base64.getEncoder().encodeToString(bytes)
            return "data:$baseMime;base64,$b64"
        }

        fun escapeHtmlAttr(value: String): String =
            value.replace("&", "&amp;").replace("\"", "&quot;").replace("<", "&lt;").replace(">", "&gt;")

        fun rewriteCss(
            css: String,
            cssSourcePath: String,
            depth: Int,
            visitedCssNorms: Set<String>,
            allowImports: Boolean,
        ): String {
            val cssDir = sharedWorkspaceParentDirectory(cssSourcePath)
            val out = StringBuilder(css.length)
            var i = 0
            val len = css.length
            while (i < len) {
                if (css.startsWith("/*", i)) {
                    val end = css.indexOf("*/", startIndex = i + 2)
                    val next = if (end >= 0) end + 2 else len
                    out.append(css, i, next)
                    i = next
                    continue
                }
                val ch = css[i]
                if (ch == '"' || ch == '\'') {
                    val end = scanCssStringEnd(css, i)
                    out.append(css, i, end)
                    i = end
                    continue
                }
                if (allowImports &&
                    css.regionMatches(i, "@import", 0, 7, ignoreCase = true) &&
                    (i == 0 || (!css[i - 1].isLetterOrDigit() && css[i - 1] != '-' && css[i - 1] != '_'))
                ) {
                    val stmtEnd = scanCssImportStatementEnd(css, i + 7)
                    val stmtBody = css.substring(i + 7, stmtEnd).trim()
                    val parsed = parseCssImportTarget(stmtBody)
                    val nextIdx = if (stmtEnd < len && css[stmtEnd] == ';') stmtEnd + 1 else stmtEnd
                    if (parsed != null && depth < 3) {
                        val (target, media) = parsed
                        val resolved = resolveOfflineLocalReference(target, cssDir, stripLineSuffix = false)
                        val norm = resolved?.let(::normalizeOfflineSourcePath).orEmpty()
                        if (resolved != null && norm.isNotEmpty() && norm !in visitedCssNorms) {
                            val asset = loadAsset(resolved)
                            if (asset != null && budget.tryConsume(asset.first.size)) {
                                directlyInlinedNorms.add(norm)
                                val childCss = asset.first.toString(Charsets.UTF_8)
                                val inlined = rewriteCss(
                                    css = childCss,
                                    cssSourcePath = resolved,
                                    depth = depth + 1,
                                    visitedCssNorms = visitedCssNorms + norm,
                                    allowImports = true,
                                )
                                if (media.isNotEmpty()) {
                                    out.append("@media ").append(media).append(" {\n").append(inlined).append("\n}")
                                } else {
                                    out.append(inlined)
                                }
                                i = nextIdx
                                continue
                            }
                        }
                    }
                    out.append(css, i, nextIdx)
                    i = nextIdx
                    continue
                }
                if (css.regionMatches(i, "url(", 0, 4, ignoreCase = true) &&
                    (i == 0 || (!css[i - 1].isLetterOrDigit() && css[i - 1] != '-' && css[i - 1] != '_'))
                ) {
                    val closeParen = scanCssUrlCloseParen(css, i + 4)
                    if (closeParen >= 0) {
                        val rawInner = css.substring(i + 4, closeParen).trim()
                        val target = unquoteCssValue(rawInner)
                        val resolved = resolveOfflineLocalReference(target, cssDir, stripLineSuffix = false)
                        if (resolved != null) {
                            val asset = loadAsset(resolved)
                            val dataUri = asset?.let { (bytes, mime) -> toDataUri(resolved, bytes, mime) }
                            if (dataUri != null) {
                                directlyInlinedNorms.add(normalizeOfflineSourcePath(resolved))
                                out.append("url(").append(dataUri).append(')')
                                i = closeParen + 1
                                continue
                            }
                        }
                        out.append(css, i, closeParen + 1)
                        i = closeParen + 1
                        continue
                    }
                }
                out.append(ch)
                i++
            }
            return out.toString()
        }

        fun rewriteSrcset(rawSrcset: String): String {
            val out = StringBuilder(rawSrcset.length)
            var i = 0
            val len = rawSrcset.length
            var first = true
            while (i < len) {
                while (i < len && (rawSrcset[i] == ',' || rawSrcset[i].isWhitespace())) i++
                if (i >= len) break
                val urlStart = i
                val isDataUri = rawSrcset.regionMatches(i, "data:", 0, 5, ignoreCase = true)
                while (i < len) {
                    val ch = rawSrcset[i]
                    if (ch.isWhitespace()) break
                    if (!isDataUri && ch == ',') break
                    i++
                }
                val rawUrl = rawSrcset.substring(urlStart, i).trim()
                val descStart = i
                while (i < len && rawSrcset[i] != ',') i++
                val descriptor = rawSrcset.substring(descStart, i).trim()
                if (i < len && rawSrcset[i] == ',') i++

                val resolved = resolveOfflineLocalReference(rawUrl, mainDir, stripLineSuffix = false)
                val replacementUrl = if (resolved != null) {
                    val asset = loadAsset(resolved)
                    val uri = asset?.let { (bytes, mime) -> toDataUri(resolved, bytes, mime) }
                    if (uri != null) {
                        directlyInlinedNorms.add(normalizeOfflineSourcePath(resolved))
                        uri
                    } else rawUrl
                } else rawUrl

                if (!first) out.append(", ")
                first = false
                out.append(replacementUrl)
                if (descriptor.isNotEmpty()) {
                    out.append(' ').append(descriptor)
                }
            }
            return out.toString()
        }

        fun rebuildTagAttrs(rawAttrs: String, spans: List<HtmlAttrSpan>, replacements: Map<Int, String?>): String {
            if (replacements.isEmpty()) return rawAttrs
            val out = StringBuilder(rawAttrs.length)
            var cursor = 0
            spans.forEachIndexed { idx, span ->
                if (!replacements.containsKey(idx)) return@forEachIndexed
                out.append(rawAttrs, cursor, span.fullStart)
                val replacement = replacements[idx]
                if (replacement != null) {
                    out.append(span.rawName).append("=\"").append(escapeHtmlAttr(replacement)).append('"')
                }
                cursor = span.fullEnd
            }
            out.append(rawAttrs, cursor, rawAttrs.length)
            return out.toString()
        }

        val htmlOut = StringBuilder(originalHtml.length)
        var i = 0
        val len = originalHtml.length
        while (i < len) {
            val lt = originalHtml.indexOf('<', startIndex = i)
            if (lt < 0) {
                htmlOut.append(originalHtml, i, len)
                break
            }
            htmlOut.append(originalHtml, i, lt)

            if (originalHtml.startsWith("<!--", lt)) {
                val commentEnd = originalHtml.indexOf("-->", startIndex = lt + 4)
                val next = if (commentEnd >= 0) commentEnd + 3 else len
                htmlOut.append(originalHtml, lt, next)
                i = next
                continue
            }

            val nextCh = originalHtml.getOrNull(lt + 1)
            if (nextCh == null || !nextCh.isLetter()) {
                htmlOut.append('<')
                i = lt + 1
                continue
            }

            var nameEnd = lt + 1
            while (nameEnd < len && (originalHtml[nameEnd].isLetterOrDigit() || originalHtml[nameEnd] == ':' || originalHtml[nameEnd] == '-')) {
                nameEnd++
            }
            val rawTagName = originalHtml.substring(lt + 1, nameEnd)
            val tagName = rawTagName.lowercase(Locale.ROOT)
            val gt = findHtmlTagEnd(originalHtml, nameEnd)
            if (gt < 0) {
                htmlOut.append(originalHtml, lt, len)
                break
            }
            val rawAttrs = originalHtml.substring(nameEnd, gt)
            val selfClosing = rawAttrs.trimEnd().endsWith("/")
            val spans = parseHtmlAttributeSpans(rawAttrs)
            val attrsByName = spans.associateBy { it.name }
            i = gt + 1

            when (tagName) {
                "link" -> {
                    val relTokens = attrsByName["rel"]?.value.orEmpty()
                        .lowercase(Locale.ROOT)
                        .split(Regex("""\s+"""))
                        .filter { it.isNotEmpty() }
                    val hrefSpan = attrsByName["href"]
                    if ("stylesheet" in relTokens && hrefSpan != null && hrefSpan.value.isNotBlank()) {
                        val resolved = resolveOfflineLocalReference(hrefSpan.value, mainDir, stripLineSuffix = false)
                        val asset = resolved?.let(::loadAsset)
                        if (resolved != null && asset != null && budget.tryConsume(asset.first.size)) {
                            val norm = normalizeOfflineSourcePath(resolved)
                            directlyInlinedNorms.add(norm)
                            val cssText = asset.first.toString(Charsets.UTF_8)
                            val rewrittenCss = rewriteCss(
                                css = cssText,
                                cssSourcePath = resolved,
                                depth = 0,
                                visitedCssNorms = setOf(norm),
                                allowImports = true,
                            )
                            val safeCss = CLOSING_STYLE_REGEX.replace(rewrittenCss) { "<\\/" + it.value.substring(2) }
                            val media = attrsByName["media"]?.value?.trim().orEmpty()
                            htmlOut.append("<style")
                            if (media.isNotEmpty()) {
                                htmlOut.append(" media=\"").append(escapeHtmlAttr(media)).append('"')
                            }
                            htmlOut.append(">\n").append(safeCss).append("\n</style>")
                            continue
                        }
                    }

                    val replacements = HashMap<Int, String?>()
                    if (hrefSpan != null && hrefSpan.value.isNotBlank() &&
                        ("icon" in relTokens || "apple-touch-icon" in relTokens || "shortcut" in relTokens || "mask-icon" in relTokens)
                    ) {
                        val resolved = resolveOfflineLocalReference(hrefSpan.value, mainDir, stripLineSuffix = false)
                        val dataUri = resolved?.let { r -> loadAsset(r)?.let { toDataUri(r, it.first, it.second) } }
                        if (resolved != null && dataUri != null) {
                            directlyInlinedNorms.add(normalizeOfflineSourcePath(resolved))
                            replacements[spans.indexOf(hrefSpan)] = dataUri
                        }
                    }
                    attrsByName["imagesrcset"]?.takeIf { it.value.isNotBlank() }?.let { span ->
                        val rewritten = rewriteSrcset(span.value)
                        if (rewritten != span.value) replacements[spans.indexOf(span)] = rewritten
                    }
                    htmlOut.append('<').append(rawTagName).append(rebuildTagAttrs(rawAttrs, spans, replacements)).append('>')
                }

                "script" -> {
                    val closed = if (selfClosing) null else findHtmlClosingTag(originalHtml, i, "script")
                    val body = if (selfClosing) "" else if (closed != null) originalHtml.substring(i, closed.contentEnd) else originalHtml.substring(i)
                    val endIdx = if (selfClosing) i else closed?.nextIndex ?: len
                    val srcSpan = attrsByName["src"]
                    if (srcSpan != null && srcSpan.value.isNotBlank()) {
                        val resolved = resolveOfflineLocalReference(srcSpan.value, mainDir, stripLineSuffix = false)
                        val asset = resolved?.let(::loadAsset)
                        if (resolved != null && asset != null && budget.tryConsume(asset.first.size)) {
                            directlyInlinedNorms.add(normalizeOfflineSourcePath(resolved))
                            val jsText = asset.first.toString(Charsets.UTF_8)
                            collectJsFetchNorms(jsText, mainDir, jsFetchCandidateNorms)
                            val safeJs = CLOSING_SCRIPT_REGEX.replace(jsText) { "<\\/" + it.value.substring(2) }
                            val removals = HashMap<Int, String?>()
                            spans.forEachIndexed { idx, sp ->
                                if (sp.name == "src" || sp.name == "integrity" || sp.name == "crossorigin") {
                                    removals[idx] = null
                                }
                            }
                            val cleanedAttrs = rebuildTagAttrs(rawAttrs, spans, removals)
                                .trimEnd()
                                .removeSuffix("/")
                                .trimEnd()
                            htmlOut.append("<script").append(cleanedAttrs).append(">\n")
                                .append(safeJs)
                                .append("\n</script>")
                            i = endIdx
                            continue
                        }
                    } else if (body.isNotBlank() && isJavaScriptScriptType(attrsByName["type"]?.value)) {
                        collectJsFetchNorms(body, mainDir, jsFetchCandidateNorms)
                    }
                    htmlOut.append(originalHtml, lt, endIdx)
                    i = endIdx
                }

                "style" -> {
                    val closed = if (selfClosing) null else findHtmlClosingTag(originalHtml, i, "style")
                    val body = if (selfClosing) "" else if (closed != null) originalHtml.substring(i, closed.contentEnd) else originalHtml.substring(i)
                    val endIdx = if (selfClosing) i else closed?.nextIndex ?: len
                    if (!selfClosing && body.isNotBlank()) {
                        val rewritten = rewriteCss(
                            css = body,
                            cssSourcePath = mainSourcePath,
                            depth = 0,
                            visitedCssNorms = setOf(normalizeOfflineSourcePath(mainSourcePath)),
                            allowImports = true,
                        )
                        val safeCss = CLOSING_STYLE_REGEX.replace(rewritten) { "<\\/" + it.value.substring(2) }
                        htmlOut.append('<').append(rawTagName).append(rawAttrs).append('>')
                            .append(safeCss)
                            .append("</style>")
                    } else {
                        htmlOut.append(originalHtml, lt, endIdx)
                    }
                    i = endIdx
                }

                else -> {
                    val replacements = HashMap<Int, String?>()
                    if (tagName in setOf("img", "source", "video", "audio", "embed", "track")) {
                        attrsByName["src"]?.takeIf { it.value.isNotBlank() }?.let { span ->
                            val resolved = resolveOfflineLocalReference(span.value, mainDir, stripLineSuffix = false)
                            val dataUri = resolved?.let { r -> loadAsset(r)?.let { toDataUri(r, it.first, it.second) } }
                            if (resolved != null && dataUri != null) {
                                directlyInlinedNorms.add(normalizeOfflineSourcePath(resolved))
                                replacements[spans.indexOf(span)] = dataUri
                            }
                        }
                    }
                    if (tagName == "video") {
                        attrsByName["poster"]?.takeIf { it.value.isNotBlank() }?.let { span ->
                            val resolved = resolveOfflineLocalReference(span.value, mainDir, stripLineSuffix = false)
                            val dataUri = resolved?.let { r -> loadAsset(r)?.let { toDataUri(r, it.first, it.second) } }
                            if (resolved != null && dataUri != null) {
                                directlyInlinedNorms.add(normalizeOfflineSourcePath(resolved))
                                replacements[spans.indexOf(span)] = dataUri
                            }
                        }
                    }
                    if (tagName == "img" || tagName == "source") {
                        attrsByName["srcset"]?.takeIf { it.value.isNotBlank() }?.let { span ->
                            val rewritten = rewriteSrcset(span.value)
                            if (rewritten != span.value) replacements[spans.indexOf(span)] = rewritten
                        }
                    }
                    attrsByName["style"]?.takeIf { it.value.isNotBlank() }?.let { span ->
                        val rewrittenStyle = rewriteCss(
                            css = span.value,
                            cssSourcePath = mainSourcePath,
                            depth = 0,
                            visitedCssNorms = emptySet(),
                            allowImports = false,
                        )
                        if (rewrittenStyle != span.value) {
                            replacements[spans.indexOf(span)] = rewrittenStyle
                        }
                    }
                    htmlOut.append('<').append(rawTagName).append(rebuildTagAttrs(rawAttrs, spans, replacements)).append('>')
                }
            }
        }

        // Collect remaining local data/asset references (e.g. JSON/CSV/TXT/XML loaded via fetch or XHR).
        val scannedPaths = scanOfflineReferencedPaths(
            text = originalHtml,
            baseSourcePath = mainSourcePath,
            isMarkdown = false,
            maxDepth = 3,
            readText = { path ->
                val bytes = loadAsset(path)?.first ?: return@scanOfflineReferencedPaths null
                if (bytes.size > 2 * 1024 * 1024 || bytes.any { it == 0.toByte() }) null
                else bytes.toString(Charsets.UTF_8)
            },
        )

        val shimEntries = LinkedHashMap<String, Pair<String, String>>()
        for (resolvedPath in scannedPaths) {
            val norm = normalizeOfflineSourcePath(resolvedPath)
            if (norm.isEmpty()) continue
            if (norm in directlyInlinedNorms && norm !in jsFetchCandidateNorms) continue
            val asset = loadAsset(resolvedPath) ?: continue
            val (bytes, rawMime) = asset
            val relKey = computeRelativePosixPath(mainDir, resolvedPath) ?: continue
            val mime = rawMime.takeIf { it.isNotBlank() } ?: inferSharedWorkspaceMimeType(resolvedPath)
            val estimatedEntryBytes = ((bytes.size + 2) / 3) * 4 + relKey.length + mime.length + 48
            if (!budget.tryConsume(estimatedEntryBytes)) continue
            val b64 = Base64.getEncoder().encodeToString(bytes)
            shimEntries[relKey] = mime to b64
        }

        val finalHtml = if (shimEntries.isEmpty()) {
            htmlOut.toString()
        } else {
            val shimScript = buildOfflineAssetShimScript(shimEntries)
            injectScriptIntoHtml(htmlOut.toString(), shimScript)
        }
        return finalHtml.toByteArray(Charsets.UTF_8)
    }

    private fun collectJsFetchNorms(js: String, docDir: String, out: MutableSet<String>) {
        for (ref in extractJsRefs(js)) {
            if (!ref.baseDocumentDir) continue
            val resolved = resolveOfflineLocalReference(ref.raw, docDir, stripLineSuffix = false) ?: continue
            val norm = normalizeOfflineSourcePath(resolved)
            if (norm.isNotEmpty()) out.add(norm)
        }
    }

    private fun scanCssStringEnd(css: String, start: Int): Int {
        val quote = css[start]
        var i = start + 1
        while (i < css.length) {
            val ch = css[i]
            if (ch == '\\' && i + 1 < css.length) {
                i += 2
                continue
            }
            if (ch == quote) return i + 1
            i++
        }
        return css.length
    }

    private fun scanCssImportStatementEnd(css: String, start: Int): Int {
        var i = start
        var parenDepth = 0
        while (i < css.length) {
            val ch = css[i]
            if (ch == '"' || ch == '\'') {
                i = scanCssStringEnd(css, i)
                continue
            }
            if (ch == '(') parenDepth++
            else if (ch == ')' && parenDepth > 0) parenDepth--
            else if (ch == ';' && parenDepth == 0) return i
            else if (ch == '{' && parenDepth == 0) return i
            i++
        }
        return css.length
    }

    private fun parseCssImportTarget(stmtBody: String): Pair<String, String>? {
        val trimmed = stmtBody.trim()
        if (trimmed.isEmpty()) return null
        return if (trimmed.startsWith("url(", ignoreCase = true)) {
            val close = scanCssUrlCloseParen(trimmed, 4)
            if (close < 0) return null
            val target = unquoteCssValue(trimmed.substring(4, close).trim())
            if (target.isEmpty()) null else target to trimmed.substring(close + 1).trim()
        } else if (trimmed[0] == '"' || trimmed[0] == '\'') {
            val end = scanCssStringEnd(trimmed, 0)
            val target = unquoteCssValue(trimmed.substring(0, end))
            if (target.isEmpty()) null else target to trimmed.substring(end).trim()
        } else {
            null
        }
    }

    private fun scanCssUrlCloseParen(css: String, start: Int): Int {
        var i = start
        while (i < css.length) {
            val ch = css[i]
            if (ch == '"' || ch == '\'') {
                i = scanCssStringEnd(css, i)
                continue
            }
            if (ch == '\\' && i + 1 < css.length) {
                i += 2
                continue
            }
            if (ch == ')') return i
            i++
        }
        return -1
    }

    private fun unquoteCssValue(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.length >= 2 &&
            ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) ||
                (trimmed.startsWith("'") && trimmed.endsWith("'")))
        ) {
            return trimmed.substring(1, trimmed.length - 1).replace(Regex("""\\(["'\\ ])"""), "$1").trim()
        }
        return trimmed
    }

    private fun jsonQuoteSafe(value: String): String {
        val sb = StringBuilder(value.length + 2)
        sb.append('"')
        for (ch in value) {
            when (ch) {
                '\\' -> sb.append("\\\\")
                '"' -> sb.append("\\\"")
                '/' -> sb.append("\\/")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> if (ch.code < 0x20) sb.append(String.format(Locale.ROOT, "\\u%04x", ch.code)) else sb.append(ch)
            }
        }
        sb.append('"')
        return sb.toString()
    }

    private fun buildOfflineAssetShimScript(entries: Map<String, Pair<String, String>>): String {
        val sortedKeys = entries.keys.sorted()
        val assetsJson = buildString {
            append('{')
            sortedKeys.forEachIndexed { idx, key ->
                if (idx > 0) append(',')
                val (mime, b64) = entries.getValue(key)
                append(jsonQuoteSafe(key))
                append(":{\"mime\":")
                append(jsonQuoteSafe(mime))
                append(",\"base64\":")
                append(jsonQuoteSafe(b64))
                append('}')
            }
            append('}')
        }
        return "<script>(function(){" +
            "var A=window.__ORBIS_OFFLINE_ASSETS__=" + assetsJson + ";" +
            "function N(u){if(typeof u!==\"string\")return null;var s=u.trim();" +
            "if(!s||/^(?:https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(s))return null;" +
            "s=s.split(\"#\")[0].split(\"?\")[0];try{s=decodeURIComponent(s);}catch(_){}" +
            "s=s.replace(/\\\\/g,\"/\");var p=s.split(\"/\"),o=[];" +
            "for(var i=0;i<p.length;i++){var c=p[i];if(!c||c===\".\")continue;" +
            "if(c===\"..\"){if(o.length&&o[o.length-1]!==\"..\")o.pop();else o.push(\"..\");}else o.push(c);}" +
            "return o.join(\"/\");}" +
            "function L(u){var k=N(u);if(!k)return null;" +
            "if(Object.prototype.hasOwnProperty.call(A,k))return A[k];" +
            "var k2=k.replace(/^\\/+/g,\"\");" +
            "if(Object.prototype.hasOwnProperty.call(A,k2))return A[k2];return null;}" +
            "function D(b){var r=atob(b),a=new Uint8Array(r.length);" +
            "for(var i=0;i<r.length;i++)a[i]=r.charCodeAt(i);return a;}" +
            "var F=window.fetch;if(typeof F===\"function\"){window.fetch=function(input,init){" +
            "var u=typeof input===\"string\"?input:(input&&typeof input.url===\"string\"?input.url:null);" +
            "var m=u?L(u):null;if(m){var bytes=D(m.base64);" +
            "return Promise.resolve(new Response(bytes,{status:200,headers:{\"Content-Type\":m.mime||\"application/octet-stream\"}}));}" +
            "return F.apply(this,arguments);};}" +
            "var X=window.XMLHttpRequest;if(typeof X===\"function\"){var O=X.prototype.open,S=X.prototype.send;" +
            "X.prototype.open=function(method,url){this.__orbisOfflineUrl=typeof url===\"string\"?url:null;return O.apply(this,arguments);};" +
            "X.prototype.send=function(){var m=this.__orbisOfflineUrl?L(this.__orbisOfflineUrl):null;" +
            "if(m){var self=this,bytes=D(m.base64);setTimeout(function(){var txt=\"\";" +
            "try{txt=new TextDecoder(\"utf-8\").decode(bytes);}catch(_){}" +
            "var resp=self.responseType===\"arraybuffer\"?bytes.buffer:(self.responseType===\"blob\"?new Blob([bytes],{type:m.mime}):(self.responseType===\"json\"?JSON.parse(txt):txt));" +
            "try{Object.defineProperty(self,\"status\",{configurable:true,value:200});" +
            "Object.defineProperty(self,\"statusText\",{configurable:true,value:\"OK\"});" +
            "Object.defineProperty(self,\"readyState\",{configurable:true,value:4});" +
            "Object.defineProperty(self,\"responseText\",{configurable:true,value:txt});" +
            "Object.defineProperty(self,\"response\",{configurable:true,value:resp});}catch(_){}" +
            "if(typeof self.onreadystatechange===\"function\")self.onreadystatechange();" +
            "if(typeof self.onload===\"function\")self.onload();" +
            "if(typeof self.onloadend===\"function\")self.onloadend();},0);return;}" +
            "return S.apply(this,arguments);};}" +
            "})();</script>"
    }

    private fun injectScriptIntoHtml(html: String, scriptTag: String): String {
        val headMatch = HEAD_OPEN_REGEX.find(html)
        if (headMatch != null) {
            val pos = headMatch.range.last + 1
            return html.substring(0, pos) + "\n" + scriptTag + "\n" + html.substring(pos)
        }
        val bodyClose = BODY_CLOSE_REGEX.find(html)
        if (bodyClose != null) {
            val pos = bodyClose.range.first
            return html.substring(0, pos) + "\n" + scriptTag + "\n" + html.substring(pos)
        }
        return scriptTag + "\n" + html
    }
}

private data class ParsedBundlePath(
    val original: String,
    val rootKey: String,
    val caseInsensitive: Boolean,
    val dirSegments: List<String>,
    val fileName: String,
)

private fun parseBundlePath(path: String): ParsedBundlePath? {
    val trimmed = path.trim()
    if (trimmed.isEmpty()) return null
    val winMatch = WIN_DRIVE_PREFIX_REGEX.find(trimmed)
    val rootKey: String
    val caseInsensitive: Boolean
    val allSegments: List<String>
    if (winMatch != null) {
        val drive = winMatch.groupValues[1].lowercase(Locale.ROOT)
        rootKey = "win:$drive"
        caseInsensitive = true
        allSegments = collapsePathSegments(trimmed.substring(2))
    } else if (trimmed.startsWith("/")) {
        rootKey = "posix:/"
        caseInsensitive = false
        allSegments = collapsePathSegments(trimmed)
    } else {
        rootKey = "rel:"
        caseInsensitive = false
        allSegments = collapsePathSegments(trimmed)
    }
    if (allSegments.isEmpty()) return null
    return ParsedBundlePath(
        original = path,
        rootKey = rootKey,
        caseInsensitive = caseInsensitive,
        dirSegments = allSegments.dropLast(1),
        fileName = allSegments.last(),
    )
}

private fun computeRelativePosixPath(baseDirPath: String, targetFilePath: String): String? {
    val baseWin = WIN_DRIVE_PREFIX_REGEX.find(baseDirPath.trim())
    val targetWin = WIN_DRIVE_PREFIX_REGEX.find(targetFilePath.trim())
    val baseRoot = when {
        baseWin != null -> "win:${baseWin.groupValues[1].lowercase(Locale.ROOT)}"
        baseDirPath.trim().startsWith("/") -> "posix:/"
        else -> "rel:"
    }
    val targetParsed = parseBundlePath(targetFilePath) ?: return null
    if (baseRoot != targetParsed.rootKey) return null
    val baseSegments = if (baseWin != null) collapsePathSegments(baseDirPath.trim().substring(2))
    else collapsePathSegments(baseDirPath.trim())
    val targetSegments = targetParsed.dirSegments + targetParsed.fileName

    var common = 0
    val maxCommon = minOf(baseSegments.size, targetParsed.dirSegments.size)
    while (common < maxCommon) {
        val a = baseSegments[common]
        val b = targetSegments[common]
        val eq = if (targetParsed.caseInsensitive) a.equals(b, ignoreCase = true) else a == b
        if (!eq) break
        common++
    }
    val rel = ArrayList<String>()
    repeat(baseSegments.size - common) { rel.add("..") }
    for (idx in common until targetSegments.size) {
        rel.add(targetSegments[idx])
    }
    return rel.joinToString("/").takeIf { it.isNotEmpty() }
}

/**
 * Computes clean relative POSIX paths from the longest common ancestor directory and packages
 * entries into a standard UTF-8 DEFLATED ZIP archive with zero `..` traversal.
 */
internal object OfflineZipBundler {
    fun computeRelativeBundlePaths(
        mainSourcePath: String,
        dependencySourcePaths: List<String>,
    ): Map<String, String> {
        val mainParsed = parseBundlePath(mainSourcePath) ?: return emptyMap()
        val ordered = LinkedHashMap<String, ParsedBundlePath>()
        ordered[mainSourcePath] = mainParsed
        for (dep in dependencySourcePaths) {
            if (dep.isBlank() || ordered.containsKey(dep)) continue
            parseBundlePath(dep)?.let { ordered[dep] = it }
        }

        val sameRootItems = ordered.values.filter { it.rootKey == mainParsed.rootKey }
        var commonLen = mainParsed.dirSegments.size
        for (item in sameRootItems) {
            commonLen = minOf(commonLen, item.dirSegments.size)
            var matched = 0
            while (matched < commonLen) {
                val a = mainParsed.dirSegments[matched]
                val b = item.dirSegments[matched]
                val eq = if (mainParsed.caseInsensitive) a.equals(b, ignoreCase = true) else a == b
                if (!eq) break
                matched++
            }
            commonLen = matched
        }

        val result = LinkedHashMap<String, String>()
        val usedZipPaths = HashSet<String>()
        for ((original, parsed) in ordered) {
            val rawParts = if (parsed.rootKey == mainParsed.rootKey) {
                parsed.dirSegments.drop(commonLen) + parsed.fileName
            } else {
                val externalPrefix = parsed.rootKey.replace(':', '_').trim('_').ifEmpty { "external" }
                listOf("external", externalPrefix) + parsed.dirSegments + parsed.fileName
            }
            val safeParts = rawParts.filter { it.isNotEmpty() && it != "." && it != ".." }
            val candidate = safeParts.joinToString("/").ifEmpty { sanitizeExportFileName(parsed.fileName, "file.dat") }
            val unique = makeUniqueZipPath(candidate, usedZipPaths)
            usedZipPaths.add(unique.lowercase(Locale.ROOT))
            result[original] = unique
        }
        return result
    }

    private fun makeUniqueZipPath(candidate: String, usedLower: Set<String>): String {
        if (candidate.lowercase(Locale.ROOT) !in usedLower) return candidate
        val dir = candidate.substringBeforeLast('/', "")
        val name = candidate.substringAfterLast('/')
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        var counter = 2
        while (true) {
            val nextName = "$stem-$counter$ext"
            val full = if (dir.isEmpty()) nextName else "$dir/$nextName"
            if (full.lowercase(Locale.ROOT) !in usedLower) return full
            counter++
        }
    }

    fun buildZip(entries: List<Pair<String, ByteArray>>): ByteArray {
        val out = ByteArrayOutputStream()
        val seen = HashSet<String>()
        ZipOutputStream(out, Charsets.UTF_8).use { zos ->
            zos.setLevel(Deflater.DEFAULT_COMPRESSION)
            for ((rawName, bytes) in entries) {
                val safeName = rawName.replace('\\', '/')
                    .split('/')
                    .filter { it.isNotEmpty() && it != "." && it != ".." }
                    .joinToString("/")
                if (safeName.isEmpty() || !seen.add(safeName)) continue
                val entry = ZipEntry(safeName).apply {
                    method = ZipEntry.DEFLATED
                }
                zos.putNextEntry(entry)
                zos.write(bytes)
                zos.closeEntry()
            }
        }
        return out.toByteArray()
    }
}

private fun sanitizeExportFileName(raw: String, fallback: String): String {
    val cleaned = raw.trim()
        .substringAfterLast('/')
        .substringAfterLast('\\')
        .replace(Regex("""[\\/:*?"<>|\u0000-\u001f\u007f]"""), "_")
        .trim('.')
        .trim()
    return cleaned.takeIf { it.isNotEmpty() && it != "." && it != ".." } ?: fallback
}

private fun ownedDownloadUriSync(context: Context, task: ArtifactDownload): Uri? {
    if (task.status != "completed") return null
    val location = task.savedLocation ?: return null
    return runCatching {
        val uri = if (location.startsWith("content://")) {
            Uri.parse(location).also {
                val parts = it.pathSegments
                check(
                    it.authority == "media" &&
                        it.query == null &&
                        parts.size == 3 &&
                        parts[1] == "downloads" &&
                        parts[2].toLongOrNull()?.let { id -> id >= 0 } == true,
                )
            }
        } else {
            val file = File(location)
            val roots = listOfNotNull(
                context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS),
                File(context.filesDir, Environment.DIRECTORY_DOWNLOADS),
            )
            check(file.isFile && roots.any { file.canonicalFile.parentFile == it.canonicalFile })
            FileProvider.getUriForFile(context, "${context.packageName}.downloaded-files", file)
        }
        checkNotNull(context.contentResolver.openFileDescriptor(uri, "r")).close()
        uri
    }.getOrNull()
}

private fun readBoundedStreamBytes(context: Context, uri: Uri, maxBytes: Int): ByteArray? = runCatching {
    context.contentResolver.openInputStream(uri)?.use { stream ->
        val out = ByteArrayOutputStream()
        val buf = ByteArray(64 * 1024)
        var total = 0
        while (true) {
            val n = stream.read(buf)
            if (n < 0) break
            if (n == 0) continue
            total += n
            if (total > maxBytes) return@use null
            out.write(buf, 0, n)
        }
        out.toByteArray()
    }
}.getOrNull()

private fun sha256HexLower(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

/**
 * Synchronous IO-thread helper: reads a completed download via owned URI validation, enforces
 * [maxBytes], and checks SHA-256 digest when present. Must never be called on the main thread.
 */
internal fun readVerifiedDownloadBytesBlocking(
    context: Context,
    task: ArtifactDownload,
    maxBytes: Int = 16 * 1024 * 1024,
): ByteArray? {
    val uri = ownedDownloadUriSync(context, task) ?: return null
    val bytes = readBoundedStreamBytes(context, uri, maxBytes) ?: return null
    val expected = task.artifact?.sha256?.trim().orEmpty()
    if (expected.isNotEmpty() && !sha256HexLower(bytes).equals(expected, ignoreCase = true)) {
        return null
    }
    return bytes
}

/**
 * FILE-PREVIEW-03: reads a completed download on [Dispatchers.IO] via [ownedDownloadUri],
 * enforces [maxBytes], and verifies `task.artifact?.sha256` when present.
 */
internal suspend fun readVerifiedDownloadBytes(
    context: Context,
    task: ArtifactDownload,
    maxBytes: Int = 16 * 1024 * 1024,
): ByteArray? = withContext(Dispatchers.IO) {
    val uri = ownedDownloadUri(context, task) ?: return@withContext null
    val bytes = readBoundedStreamBytes(context, uri, maxBytes) ?: return@withContext null
    val expected = task.artifact?.sha256?.trim().orEmpty()
    if (expected.isNotEmpty() && !sha256HexLower(bytes).equals(expected, ignoreCase = true)) {
        return@withContext null
    }
    bytes
}

/**
 * Writes exported bytes into `cacheDir/exports` (pruning files older than 24h) and returns
 * a FileProvider share URI backed by `<cache-path name="exports" path="exports/" />`.
 * Must be called off the main thread.
 */
internal fun writeExportFileAndShareUri(
    context: Context,
    fileName: String,
    bytes: ByteArray,
): Uri? = runCatching {
    val exportDir = File(context.cacheDir, "exports")
    if (!exportDir.exists()) exportDir.mkdirs()
    val now = System.currentTimeMillis()
    exportDir.listFiles()?.forEach { child ->
        if (child.isFile && now - child.lastModified() > EXPORT_STALE_TTL_MS) {
            child.delete()
        }
    }
    val safeName = sanitizeExportFileName(fileName, "export.dat")
    val target = File(exportDir, safeName)
    target.writeBytes(bytes)
    FileProvider.getUriForFile(context, "${context.packageName}.downloaded-files", target)
}.getOrNull()

internal suspend fun buildOfflineStandaloneHtmlExport(
    context: Context,
    mainTask: ArtifactDownload,
    downloads: Collection<ArtifactDownload>,
): Pair<String, Uri>? = withContext(Dispatchers.IO) {
    val mainSourcePath = mainTask.effectiveSourcePath() ?: return@withContext null
    val mainBytes = readVerifiedDownloadBytesBlocking(context, mainTask) ?: return@withContext null
    val assetCache = HashMap<String, Pair<ByteArray, String>?>()
    val standaloneBytes = OfflineHtmlBundler.buildStandaloneHtml(
        mainSourcePath = mainSourcePath,
        mainHtmlBytes = mainBytes,
        resolveAsset = { resolvedPath ->
            val norm = normalizeOfflineSourcePath(resolvedPath)
            if (norm.isEmpty()) return@buildStandaloneHtml null
            if (assetCache.containsKey(norm)) return@buildStandaloneHtml assetCache[norm]
            val match = findMatchingOfflineDownload(resolvedPath, mainTask.hostId, downloads)
            val loaded = if (match != null) {
                val depBytes = readVerifiedDownloadBytesBlocking(context, match)
                if (depBytes != null) {
                    val mime = match.artifact?.mimeType?.takeIf { it.isNotBlank() && it != "application/octet-stream" }
                        ?: inferSharedWorkspaceMimeType(match.effectiveSourcePath() ?: match.displayName)
                    depBytes to mime
                } else null
            } else null
            assetCache[norm] = loaded
            loaded
        },
    )
    val baseName = mainTask.displayName.substringBeforeLast('.').ifBlank { "export" }
    val exportName = sanitizeExportFileName("$baseName-standalone.html", "export-standalone.html")
    val uri = writeExportFileAndShareUri(context, exportName, standaloneBytes) ?: return@withContext null
    exportName to uri
}

internal suspend fun buildOfflineZipExport(
    context: Context,
    mainTask: ArtifactDownload,
    dependencyTasks: List<ArtifactDownload>,
): Pair<String, Uri>? = withContext(Dispatchers.IO) {
    val mainSourcePath = mainTask.effectiveSourcePath() ?: return@withContext null
    val mainBytes = readVerifiedDownloadBytesBlocking(context, mainTask) ?: return@withContext null
    val depTasksByPath = LinkedHashMap<String, ArtifactDownload>()
    val mainNorm = normalizeOfflineSourcePath(mainSourcePath)
    for (dep in dependencyTasks) {
        if (dep.taskId == mainTask.taskId) continue
        val depPath = dep.effectiveSourcePath() ?: continue
        val depNorm = normalizeOfflineSourcePath(depPath)
        if (depNorm.isEmpty() || depNorm == mainNorm) continue
        depTasksByPath.putIfAbsent(depPath, dep)
    }
    val relativePaths = OfflineZipBundler.computeRelativeBundlePaths(
        mainSourcePath = mainSourcePath,
        dependencySourcePaths = depTasksByPath.keys.toList(),
    )
    val entries = ArrayList<Pair<String, ByteArray>>()
    var totalBytes = mainBytes.size
    if (totalBytes > MAX_OFFLINE_EXPORT_ZIP_BYTES) return@withContext null
    entries.add((relativePaths[mainSourcePath] ?: sanitizeExportFileName(mainTask.displayName, "index.html")) to mainBytes)
    for ((depPath, depTask) in depTasksByPath) {
        val relPath = relativePaths[depPath] ?: continue
        val remaining = MAX_OFFLINE_EXPORT_ZIP_BYTES - totalBytes
        if (remaining <= 0) break
        val depBytes = readVerifiedDownloadBytesBlocking(context, depTask, maxBytes = minOf(16 * 1024 * 1024, remaining))
            ?: continue
        totalBytes += depBytes.size
        entries.add(relPath to depBytes)
    }
    val zipBytes = OfflineZipBundler.buildZip(entries)
    val baseName = mainTask.displayName.substringBeforeLast('.').ifBlank { "bundle" }
    val exportName = sanitizeExportFileName("$baseName.zip", "bundle.zip")
    val uri = writeExportFileAndShareUri(context, exportName, zipBytes) ?: return@withContext null
    exportName to uri
}

internal fun shareExportedFile(
    context: Context,
    uri: Uri,
    displayName: String,
    mimeType: String,
): Boolean = runCatching {
    val intent = Intent(Intent.ACTION_SEND).apply {
        type = mimeType
        putExtra(Intent.EXTRA_STREAM, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        clipData = ClipData.newRawUri(displayName, uri)
    }
    check(
        context.packageManager.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)
            .any { it.activityInfo.packageName != context.packageName },
    )
    val chooser = Intent.createChooser(intent, null).apply {
        putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(ComponentName(context, MainActivity::class.java)))
        if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    context.startActivity(chooser)
}.isSuccess
