package com.orbising.orbis

import java.text.BreakIterator
import java.util.Locale

// Count Unicode UAX #29 extended grapheme clusters so `backspacesBefore` matches
// iOS (`Character`) and macOS (`String.index`) when applying post-commit IME revisions.
internal fun countExtendedGraphemeClusters(text: String, start: Int = 0, end: Int = text.length): Int {
    val from = start.coerceIn(0, text.length)
    val to = end.coerceIn(from, text.length)
    if (from >= to) return 0
    val slice = text.substring(from, to)
    val it = BreakIterator.getCharacterInstance(Locale.ROOT)
    it.setText(slice)
    var count = 0
    while (it.next() != BreakIterator.DONE) {
        count += 1
    }
    return count
}

internal fun dropTrailingGraphemeClusters(text: String, count: Int, minUtf16Index: Int = 0): Pair<String, Int> {
    if (count <= 0 || text.length <= minUtf16Index) return text to 0
    val safeMin = minUtf16Index.coerceIn(0, text.length)
    val editable = text.substring(safeMin)
    val it = BreakIterator.getCharacterInstance(Locale.ROOT)
    it.setText(editable)
    val boundaries = ArrayList<Int>()
    var b = it.first()
    while (b != BreakIterator.DONE) {
        boundaries.add(b)
        b = it.next()
    }
    val totalClusters = (boundaries.size - 1).coerceAtLeast(0)
    if (totalClusters == 0) return text to 0
    val removed = count.coerceAtMost(totalClusters)
    val keepEnd = boundaries[totalClusters - removed]
    return (text.substring(0, safeMin + keepEnd)) to removed
}

/** One editor per Android InputConnection. Closing/restarting the editor is NOT an IME finish. */
internal class StageImeEditor(
    private val onMarked: (String) -> Unit,
    private val onCommit: (String) -> Boolean,
) {
    var marked: String = ""
        private set
    var closed = false
        private set

    fun compose(text: String): Boolean {
        if (closed) return false
        if (marked != text) {
            marked = text
            onMarked(text)
        }
        return true
    }

    // commitText replaces the mark. An explicit finish accepts it (e.g. a Latin word);
    // a subsequent finish is a no-op. Identical consecutive real commits are still valid.
    fun commit(text: String = marked): Boolean {
        if (!compose("")) return false
        return text.isEmpty() || onCommit(text)
    }

    fun deleteMarked(count: Int, codePoints: Boolean) {
        val end = if (codePoints) {
            val drop = count.coerceIn(0, marked.codePointCount(0, marked.length))
            Character.offsetByCodePoints(marked, marked.length, -drop)
        } else {
            val index = marked.length - count.coerceIn(0, marked.length)
            if (index in 1 until marked.length && marked[index].isLowSurrogate()) index - 1 else index
        }
        compose(marked.substring(0, end))
    }

    fun close() {
        compose("")
        closed = true
    }
}

// Each segment goes down exactly one path: a Unicode commit OR a real Enter/Tab press.
// The protocol limit counts UTF-16 units; never tear a surrogate pair at a chunk boundary.
internal fun stageImeSegments(text: String): Sequence<String> = sequence {
    var start = 0
    while (start < text.length) {
        var end = start
        while (end < text.length && end - start < StageTextComposition.COMMIT_LIMIT &&
            text[end] != '\n' && text[end] != '\t'
        ) {
            end++
        }
        if (end == start) {
            end++
        } else if (end < text.length && text[end].isLowSurrogate() && text[end - 1].isHighSurrogate()) {
            end--
        }
        yield(text.substring(start, end))
        start = end
    }
}

internal data class StageTextCommitDelta(
    val backspacesBefore: Int,
    val text: String,
)

internal enum class StageTextSpecialKey(val rawChar: String, val wireKey: String) {
    ReturnKey("\n", "Enter"),
    TabKey("\t", "Tab");

    companion object {
        fun fromWireKey(wireKey: String): StageTextSpecialKey? = when (wireKey.lowercase(Locale.ROOT)) {
            "enter", "return" -> ReturnKey
            "tab" -> TabKey
            else -> null
        }
    }
}

/**
 * Bounded Android mirror of committed Stage text with a sealed Return/Tab `fence` (ADR-0139 §4.6),
 * preventing voice/IME post-commit revisions from backspacing across previously submitted commands.
 */
internal data class StageTextComposition(
    val committedBuffer: String = "",
    val markedText: String = "",
    val fenceUtf16: Int = 0,
) {
    val previewText: String get() = committedBuffer + markedText

    fun withMarkedText(marked: String): StageTextComposition =
        copy(markedText = marked.take(1024))

    fun applyExternalTextEdit(newFullText: String): Pair<StageTextComposition, StageTextCommitDelta?> {
        val (loc, len, rep) = replacementRange(committedBuffer, newFullText)
        return replace(loc, len, rep)
    }

    fun replace(
        location: Int,
        length: Int,
        replacement: String,
    ): Pair<StageTextComposition, StageTextCommitDelta?> {
        val cleared = copy(markedText = "")
        if (length < 0 || location < fenceUtf16 || location > committedBuffer.length ||
            length > committedBuffer.length - location
        ) {
            return cleared to null
        }
        val end = location + length
        if ((location in 1 until committedBuffer.length && committedBuffer[location].isLowSurrogate()) ||
            (end in 1 until committedBuffer.length && committedBuffer[end].isLowSurrogate())
        ) {
            return cleared to null
        }
        val insertion = replacement.replace("\r\n", "\n").replace("\r", "\n")
        val oldSuffix = committedBuffer.substring(location)
        val replay = insertion + committedBuffer.substring(end)
        if (oldSuffix == replay || replay.length > COMMIT_LIMIT) {
            return cleared to null
        }
        val backspaces = countExtendedGraphemeClusters(committedBuffer, location, committedBuffer.length)
        val nextBuffer = committedBuffer.substring(0, location) + replay
        val nextFence = if (insertion.contains('\n') || insertion.contains('\t')) nextBuffer.length else fenceUtf16
        val nextState = if (nextBuffer.length > DOCUMENT_LIMIT) {
            StageTextComposition()
        } else {
            cleared.copy(committedBuffer = nextBuffer, fenceUtf16 = nextFence)
        }
        return nextState to StageTextCommitDelta(backspacesBefore = backspaces, text = replay)
    }

    fun commitText(text: String): Pair<StageTextComposition, StageTextCommitDelta?> =
        replace(location = committedBuffer.length, length = 0, replacement = text)

    fun commitSpecialKey(key: StageTextSpecialKey): Pair<StageTextComposition, StageTextCommitDelta> {
        val nextBuffer = committedBuffer + key.rawChar
        val nextState = if (nextBuffer.length > DOCUMENT_LIMIT) {
            StageTextComposition()
        } else {
            copy(
                committedBuffer = nextBuffer,
                markedText = "",
                fenceUtf16 = nextBuffer.length,
            )
        }
        return nextState to StageTextCommitDelta(backspacesBefore = 0, text = key.rawChar)
    }

    /**
     * Deletes up to [graphemeCount] trailing clusters behind the cursor without crossing [fenceUtf16].
     * Returns the updated composition and how many clusters were absorbed from the local buffer;
     * callers can dispatch any remaining `graphemeCount - absorbed` as raw Backspace key presses.
     */
    fun deleteBeforeCursor(graphemeCount: Int): Pair<StageTextComposition, Int> {
        if (graphemeCount <= 0) return copy(markedText = "") to 0
        val (trimmed, removed) = dropTrailingGraphemeClusters(committedBuffer, graphemeCount, fenceUtf16)
        return copy(committedBuffer = trimmed, markedText = "") to removed
    }

    companion object {
        const val DOCUMENT_LIMIT = 4096
        const val COMMIT_LIMIT = 8192

        fun replacementRange(old: String, new: String): Triple<Int, Int, String> {
            var prefix = 0
            val minLen = minOf(old.length, new.length)
            while (prefix < minLen && old[prefix] == new[prefix]) {
                prefix += 1
            }
            if (prefix > 0 && prefix < minLen && old[prefix - 1].isHighSurrogate() &&
                (old[prefix].isLowSurrogate() || new[prefix].isLowSurrogate())
            ) {
                prefix -= 1
            }
            var oldEnd = old.length
            var newEnd = new.length
            while (oldEnd > prefix && newEnd > prefix && old[oldEnd - 1] == new[newEnd - 1]) {
                oldEnd -= 1
                newEnd -= 1
            }
            if (oldEnd < old.length && old[oldEnd].isLowSurrogate()) {
                oldEnd += 1
                newEnd += 1
            }
            return Triple(prefix, oldEnd - prefix, new.substring(prefix, newEnd))
        }
    }
}
