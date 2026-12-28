package com.orbising.orbis

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.input.InputMode
import androidx.compose.foundation.layout.offset
import java.text.BreakIterator
import java.util.Locale
import kotlin.math.sqrt

internal object OrbisMotion {
    // Compose expresses damping as a ratio: c / (2 * sqrt(k * mass)).
    fun drag() = spring<Float>(stiffness = 1200f, dampingRatio = 80f / (2f * sqrt(1200f)))
    fun swipeBack() = spring<Float>(stiffness = 260f, dampingRatio = 24f / (2f * sqrt(260f)))
    fun pop() = spring<Float>(stiffness = 380f, dampingRatio = 18f / (2f * sqrt(380f)))
}

/** Mount on first expansion; retain content identity for later clipping animations (ADR-0048). */
@Composable
internal fun OrbisCollapse(
    expanded: Boolean,
    clipExpanded: Boolean = true,
    animateInitialExpansion: Boolean = true,
    content: @Composable () -> Unit,
) {
    var hasExpanded by remember { mutableStateOf(false) }
    if (expanded) SideEffect { hasExpanded = true }
    // Lazy rows can mount already open during a scroll. Their first measure must use the
    // natural height; only an actual expansion change should animate a mounted row.
    val fraction = remember { Animatable(if (expanded && !animateInitialExpansion) 1f else 0f) }
    LaunchedEffect(expanded) {
        val target = if (expanded) 1f else 0f
        if (fraction.value != target) {
            fraction.animateTo(target, tween(InteractionMotion.duration(InteractionMotion.Collapse)))
        }
    }
    // A zero-height Layout still composes and measures its children. Do not create them
    // until requested, especially long thinking/tool text in an otherwise visible turn.
    if (!expanded && !hasExpanded) return
    OrbisCollapseLayout(expanded, fraction.asState(), clipExpanded, content)
}

/** Lazy siblings share a single transition so recycled rows measure at the current height. */
@Composable
internal fun OrbisCollapseLayout(
    expanded: Boolean,
    fraction: androidx.compose.runtime.State<Float>,
    clipExpanded: Boolean = true,
    content: @Composable () -> Unit,
) {
    val clip = if (clipExpanded || fraction.value < 0.999f) Modifier.clipToBounds() else Modifier
    val modifier = if (expanded) clip else clip.clearAndSetSemantics {}
    Layout(content = content, modifier = modifier) { measurables, constraints ->
        val children = measurables.map { it.measure(constraints.copy(minHeight = 0)) }
        val width = children.maxOfOrNull { it.width } ?: constraints.minWidth
        val fullHeight = children.maxOfOrNull { it.height } ?: 0
        layout(width, (fullHeight * fraction.value).toInt()) { children.forEach { it.placeRelative(0, 0) } }
    }
}

private val COMPOUND_FILE_EXTENSIONS = listOf(
    ".d.ts", ".d.mts", ".d.cts",
    ".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst",
    ".test.tsx", ".test.ts", ".spec.tsx", ".spec.ts",
    ".module.css",
)

/** Middle-ellipsizes the stem while keeping single and compound extensions intact (S09). */
@Composable
internal fun FileNameText(
    name: String,
    modifier: Modifier = Modifier,
    style: TextStyle = MaterialTheme.typography.bodyMedium,
    color: Color = Color.Unspecified,
    fontWeight: FontWeight? = null,
    accessibilityText: String = name,
) {
    val mergedStyle = if (fontWeight != null) style.copy(fontWeight = fontWeight) else style
    val density = LocalDensity.current
    BoxWithConstraints(
        modifier.clearAndSetSemantics {
            text = AnnotatedString(accessibilityText)
            contentDescription = accessibilityText
        },
    ) {
        val measurer = rememberTextMeasurer()
        val width = constraints.maxWidth
        val shown = remember(name, width, mergedStyle, density, measurer) {
            middleEllipsizedFileName(name, width) {
                measurer.measure(it, mergedStyle, softWrap = false, maxLines = 1).size.width
            }
        }
        Text(
            text = shown,
            style = mergedStyle,
            color = color,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Clip,
            modifier = Modifier.clearAndSetSemantics {},
        )
    }
}

internal fun fileNameParts(name: String): Pair<String, String> {
    val slash = maxOf(name.lastIndexOf('/'), name.lastIndexOf('\\'))
    val rawLeaf = if (slash >= 0) name.substring(slash + 1) else name
    val leaf = if (slash < 0 && rawLeaf.startsWith('@') && rawLeaf.length > 1) rawLeaf.substring(1) else rawLeaf
    if (leaf.isEmpty()) return name to ""
    if (!leaf.startsWith('.') || leaf.drop(1).contains('.')) {
        val suffix = COMPOUND_FILE_EXTENSIONS.firstOrNull {
            leaf.endsWith(it, ignoreCase = true) && leaf.length > it.length
        }
        if (suffix != null) {
            return name.dropLast(suffix.length) to name.takeLast(suffix.length)
        }
    }
    val dot = leaf.lastIndexOf('.')
    return if (dot > 0 && dot < leaf.lastIndex) {
        val extLen = leaf.length - dot
        name.dropLast(extLen) to name.takeLast(extLen)
    } else name to ""
}

internal fun graphemeBoundaries(text: String): List<Int> {
    val breaks = BreakIterator.getCharacterInstance(Locale.ROOT).apply { setText(text) }
    val boundaries = mutableListOf(0)
    var next = breaks.next()
    while (next != BreakIterator.DONE) {
        boundaries += next
        next = breaks.next()
    }
    return boundaries
}

/** Middle-ellipsizes [name] within [maxWidth] while keeping any recognized file extension intact (S09). */
internal fun middleEllipsizedFileName(name: String, maxWidth: Int, width: (String) -> Int): String {
    if (maxWidth <= 0) return ""
    if (width(name) <= maxWidth) return name
    if (width("…") > maxWidth) return ""
    val (stem, extension) = fileNameParts(name)
    if (extension.isEmpty()) return middleEllipsized(name, maxWidth, width)
    val boundaries = graphemeBoundaries(stem)
    val count = boundaries.lastIndex
    var low = 1
    var high = count - 1
    var best: String? = null
    while (low <= high) {
        val keep = (low + high) / 2
        val head = (keep + 1) / 2
        val tail = keep - head
        val candidate = stem.substring(0, boundaries[head]) + "…" + stem.substring(boundaries[count - tail]) + extension
        if (width(candidate) <= maxWidth) {
            best = candidate
            low = keep + 1
        } else {
            high = keep - 1
        }
    }
    if (best != null) return best
    val ellipsisExt = "…" + extension
    if (width(ellipsisExt) <= maxWidth) return ellipsisExt
    if (width(extension) <= maxWidth) return extension
    return middleEllipsized(name, maxWidth, width)
}

/** Pixel distances, not row counts: one assistant row can span hundreds of lines. */
internal fun chatBottomDistance(lastIndex: Int, itemCount: Int, bottom: Int, viewportEnd: Int, padding: Int): Float =
    if (itemCount == 0) 0f else if (lastIndex == itemCount - 1) (bottom + padding - viewportEnd).coerceAtLeast(0).toFloat()
    else Float.POSITIVE_INFINITY

/** Layout restoration must never replay a position captured before the user's latest motion. */
internal class ChatViewportMotion {
    var generation = 0L
        private set
    fun moved() { generation++ }
}

internal data class ChatReadingAnchor(val key: String, val index: Int, val offset: Int, val generation: Long)

/** Two softly feathered accent rings; focus never changes field bounds or draws a dark outline. */
@Composable
internal fun Modifier.orbisFieldFocus(focused: Boolean, shape: Shape): Modifier {
    val keyboard = LocalInputModeManager.current.inputMode == InputMode.Keyboard
    val intensity by animateFloatAsState(if (focused) 1f else 0f, tween(InteractionMotion.duration(InteractionMotion.State)), label = "field-focus")
    val color = MaterialTheme.colorScheme.primary
    return drawWithCache {
        val radius = (shape as? RoundedCornerShape)?.topStart?.toPx(size, this) ?: 16.dp.toPx()
        onDrawBehind {
            if (intensity > 0f && keyboard) {
                val gap = 3.dp.toPx()
                drawRoundRect(color.copy(alpha = intensity), Offset(-gap,-gap), Size(size.width+gap*2,size.height+gap*2),
                    CornerRadius(radius+gap), style = Stroke(2.dp.toPx()))
            } else if (intensity > 0f) {
                for (step in 6 downTo 0) {
                    val spread = step * 0.65.dp.toPx()
                    drawRoundRect(color.copy(alpha = (0.028f + (6 - step) * 0.004f) * intensity),
                        Offset(-spread, -spread), Size(size.width + spread * 2, size.height + spread * 2),
                        CornerRadius(radius + spread), style = Stroke(1.5.dp.toPx()))
                }
                drawRoundRect(color.copy(alpha = 0.14f * intensity),
                    cornerRadius = CornerRadius(radius), style = Stroke(1.dp.toPx()))
            }
        }
    }
}

/** Optical correction for icons beside text; isolated icon buttons remain centered. */
@Composable
internal fun Modifier.orbisIconBaseline(size: TextUnit): Modifier =
    offset(y = with(LocalDensity.current) { size.toDp() * 0.125f })

/** A focus-visible ring for flat navigation/link targets outside NeumorphSurface. */
@Composable
internal fun Modifier.orbisKeyboardFocus(shape: Shape = RoundedCornerShape(12.dp)): Modifier {
    var focused by remember { mutableStateOf(false) }
    val keyboard = LocalInputModeManager.current.inputMode == InputMode.Keyboard
    val accent = MaterialTheme.colorScheme.primary
    return this.onFocusChanged { focused = it.isFocused }.drawWithCache {
        val radius = (shape as? RoundedCornerShape)?.topStart?.toPx(size, this) ?: size.minDimension / 2
        onDrawBehind {
            if (focused && keyboard) {
                val gap = 3.dp.toPx()
                drawRoundRect(accent, Offset(-gap,-gap), Size(size.width+gap*2,size.height+gap*2),
                    CornerRadius(radius+gap), style = Stroke(2.dp.toPx()))
            }
        }
    }
}
