package com.orbising.orbis

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Backspace
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.rounded.LastPage
import androidx.compose.material.icons.automirrored.rounded.Redo
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Bookmark
import androidx.compose.material.icons.rounded.Brush
import androidx.compose.material.icons.rounded.CenterFocusStrong
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ContentCut
import androidx.compose.material.icons.rounded.Explore
import androidx.compose.material.icons.rounded.FirstPage
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.Movie
import androidx.compose.material.icons.rounded.OpenInFull
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PhotoCamera
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Star
import androidx.compose.material.icons.rounded.Videocam
import androidx.compose.material.icons.rounded.ViewInAr
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.ZoomIn
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlinx.coroutines.launch

internal fun stagePluginIconVector(raw: String?): ImageVector {
    return when (raw?.trim()?.lowercase(Locale.ROOT)) {
        "film", "film.stack", "video.badge.waveform" -> Icons.Rounded.Movie
        "cube.transparent", "cube.transparent.fill", "cube", "cube.fill", "arkit" -> Icons.Rounded.ViewInAr
        "play.fill", "play" -> Icons.Rounded.PlayArrow
        "pause.fill", "pause" -> Icons.Rounded.Pause
        "playpause.fill", "playpause" -> Icons.Rounded.PlayArrow
        "scissors" -> Icons.Rounded.ContentCut
        "bookmark.fill", "bookmark" -> Icons.Rounded.Bookmark
        "arrow.uturn.backward" -> Icons.AutoMirrored.Rounded.Undo
        "arrow.uturn.forward" -> Icons.AutoMirrored.Rounded.Redo
        "arrow.up.left.and.arrow.down.right", "arrow.up.left.and.arrow.down.right.and.arrow.up.right.and.arrow.down.left" -> Icons.Rounded.OpenInFull
        "arrow.left.to.line", "backward.frame.fill", "backward.end.fill" -> Icons.Rounded.FirstPage
        "arrow.right.to.line", "forward.frame.fill", "forward.end.fill" -> Icons.AutoMirrored.Rounded.LastPage
        "dial.medium.fill", "dial.low.fill", "slider.horizontal.3" -> OrbisSymbols.Tune
        "gyroscope", "safari", "location.north.line.fill", "move.3d" -> Icons.Rounded.Explore
        "video.fill", "video.badge.plus", "record.circle" -> Icons.Rounded.Videocam
        "camera.fill", "camera.aperture", "camera.shutter.button.fill" -> Icons.Rounded.PhotoCamera
        "sparkles", "wand.and.stars", "wand.and.rays" -> Icons.Rounded.AutoAwesome
        "paintbrush.pointed.fill", "paintbrush.fill", "scribble.variable" -> Icons.Rounded.Brush
        "circle.dashed", "circle.lefthalf.filled", "sun.max.fill" -> OrbisSymbols.LightMode
        "plus.magnifyingglass", "magnifyingglass", "minus.magnifyingglass" -> Icons.Rounded.ZoomIn
        "delete.left", "delete.left.fill", "trash", "trash.fill" -> Icons.AutoMirrored.Rounded.Backspace
        "scope", "dot.scope", "viewfinder", "selection" -> Icons.Rounded.CenterFocusStrong
        "eye", "eye.fill", "eye.slash" -> Icons.Rounded.Visibility
        "arrow.clockwise", "arrow.clockwise.circle.fill", "rotate.3d" -> Icons.Rounded.Refresh
        "square.and.arrow.down", "externaldrive.fill" -> Icons.Rounded.CheckCircle
        "diamond.fill", "diamond", "key.fill" -> Icons.Rounded.Star
        "link", "personalhotspot" -> OrbisSymbols.Tune
        else -> Icons.Rounded.ViewInAr
    }
}

// ── Zero-Idle Hold-Only SensorManager Quaternion IMU Tracker (ADR-0158) ──

private class StageAndroidImuSession(context: Context) {
    private val sensorManager = context.applicationContext.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
    private val rotationSensor: Sensor? =
        sensorManager?.getDefaultSensor(Sensor.TYPE_GAME_ROTATION_VECTOR)
            ?: sensorManager?.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)

    var engaged by mutableStateOf(false)
        private set
    var liveSample by mutableStateOf(StagePluginImuSampleUi(0.0, 0.0, 0.0))
        private set

    private var anchorQuat: DoubleArray? = null
    private var gyroSample = StagePluginImuSampleUi(0.0, 0.0, 0.0)
    private var touchPitchOffset = 0.0
    private var touchYawOffset = 0.0
    private var emitCallback: ((StagePluginImuSampleUi) -> Unit)? = null

    private val listener = object : SensorEventListener {
        private val quatBuf = FloatArray(4)

        override fun onSensorChanged(event: SensorEvent?) {
            if (!engaged || event == null) return
            SensorManager.getQuaternionFromVector(quatBuf, event.values)
            val w = quatBuf[0].toDouble()
            val x = quatBuf[1].toDouble()
            val y = quatBuf[2].toDouble()
            val z = quatBuf[3].toDouble()
            val anchor = anchorQuat
            if (anchor == null) {
                anchorQuat = doubleArrayOf(w, x, y, z)
                gyroSample = StagePluginImuSampleUi(0.0, 0.0, 0.0)
            } else {
                gyroSample = computeStageRelativeImuDegrees(
                    anchorW = anchor[0],
                    anchorX = anchor[1],
                    anchorY = anchor[2],
                    anchorZ = anchor[3],
                    currentW = w,
                    currentX = x,
                    currentY = y,
                    currentZ = z,
                )
            }
            publishCombined()
        }

        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
    }

    fun beginHold(onSample: (StagePluginImuSampleUi) -> Unit) {
        stopHold()
        engaged = true
        anchorQuat = null
        gyroSample = StagePluginImuSampleUi(0.0, 0.0, 0.0)
        touchPitchOffset = 0.0
        touchYawOffset = 0.0
        liveSample = StagePluginImuSampleUi(0.0, 0.0, 0.0)
        emitCallback = onSample
        if (sensorManager != null && rotationSensor != null) {
            sensorManager.registerListener(listener, rotationSensor, SensorManager.SENSOR_DELAY_GAME)
        }
    }

    fun updateTouchDrag(dxDp: Float, dyDp: Float) {
        if (!engaged) return
        touchPitchOffset = (-dyDp.toDouble() * 0.36).coerceIn(-75.0, 75.0)
        touchYawOffset = (dxDp.toDouble() * 0.42).coerceIn(-120.0, 120.0)
        publishCombined()
    }

    fun stopHold() {
        runCatching { sensorManager?.unregisterListener(listener) }
        engaged = false
        anchorQuat = null
        emitCallback = null
        gyroSample = StagePluginImuSampleUi(0.0, 0.0, 0.0)
        touchPitchOffset = 0.0
        touchYawOffset = 0.0
        liveSample = StagePluginImuSampleUi(0.0, 0.0, 0.0)
    }

    private fun publishCombined() {
        val combined = StagePluginImuSampleUi(
            pitch = (gyroSample.pitch + touchPitchOffset).coerceIn(-180.0, 180.0),
            yaw = (gyroSample.yaw + touchYawOffset).coerceIn(-120.0, 180.0),
            roll = gyroSample.roll,
        )
        liveSample = combined
        emitCallback?.invoke(combined)
    }
}

// ── Stage Bidirectional Porcelain Plugin Console & Floating Mini Pod (ADR-0158) ──

@Composable
internal fun StagePluginSplitConsolePanel(
    surface: StagePluginSurfaceUi,
    pluginState: Map<String, StagePluginValueUi>,
    controlEnabled: Boolean,
    maxHeight: Dp,
    controller: RemoteDesktopController?,
    onCollapse: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val density = LocalDensity.current
    val view = LocalView.current
    val currentOnCollapse by rememberUpdatedState(onCollapse)
    var selectedSectionId by remember(surface.pluginId) {
        mutableStateOf(surface.sections.firstOrNull()?.id.orEmpty())
    }
    val resolvedSectionId = if (surface.sections.any { it.id == selectedSectionId }) {
        selectedSectionId
    } else {
        surface.sections.firstOrNull()?.id.orEmpty()
    }
    val statusSpec = surface.status
    val statusVal = statusSpec?.let { pluginState[it.id]?.statusOrNull }
    val swipeThresholdPx = with(density) { 18.dp.toPx() }

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = modifier
                .fillMaxWidth()
                .heightIn(max = maxHeight)
                .testTag("stage-plugin-split-console"),
            shape = RoundedCornerShape(20.dp),
            style = NeumorphStyle.Raised,
            shadowScale = 0.56f,
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(34.dp)
                        .pointerInput(swipeThresholdPx) {
                            var totalDy = 0f
                            var fired = false
                            detectVerticalDragGestures(
                                onDragStart = {
                                    totalDy = 0f
                                    fired = false
                                },
                                onVerticalDrag = { change, dragAmount ->
                                    if (!fired) {
                                        totalDy += dragAmount
                                        if (totalDy >= swipeThresholdPx) {
                                            fired = true
                                            change.consume()
                                            performStageHapticTick(view, strong = false)
                                            currentOnCollapse()
                                        }
                                    }
                                },
                            )
                        }
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    if (surface.sections.size >= 2) {
                        val tabOptions = remember(surface.sections, AppLocalization.language) {
                            surface.sections.map { sec ->
                                StageSegmentOption(
                                    value = sec.id,
                                    label = sec.displayTitle?.takeIf { it.isNotBlank() } ?: sec.id,
                                    testTag = "stage-plugin-tab-${sec.id}",
                                )
                            }
                        }
                        StageSlidingSegmentedBar(
                            options = tabOptions,
                            selectedValue = resolvedSectionId,
                            onSelect = { nextId -> selectedSectionId = nextId },
                            modifier = Modifier
                                .weight(1f)
                                .testTag("stage-plugin-section-tabs"),
                            trackCorner = 10.dp,
                            slotCorner = 8.dp,
                            slotHeight = 24.dp,
                            trackPadding = 2.5.dp,
                        )
                    } else {
                        Icon(
                            imageVector = stagePluginIconVector(surface.icon),
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(14.5.dp),
                        )
                        Text(
                            text = surface.displayShortTitle,
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = palette.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Spacer(Modifier.weight(1f))
                        StageRecessedGrip(width = 32.dp, height = 4.dp)
                        Spacer(Modifier.weight(1f))
                    }

                    val actionId = statusSpec?.actionId
                    if (!actionId.isNullOrEmpty()) {
                        val actionIcon = statusVal?.actionIcon ?: statusSpec.actionIcon ?: "arrow.uturn.backward"
                        val actionLabel = statusVal?.displayActionLabel ?: statusSpec.displayActionLabel ?: L10n.tr("撤销")
                        CompositionLocalProvider(LocalOrbisSurface provides null) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .size(width = 28.dp, height = 26.dp)
                                    .semantics { contentDescription = actionLabel }
                                    .testTag("stage-plugin-status-action"),
                                shape = RoundedCornerShape(9.dp),
                                style = NeumorphStyle.Raised,
                                shadowScale = 0.44f,
                                enabled = controlEnabled,
                                onClick = {
                                    performStageHapticTick(view, strong = true)
                                    controller?.sendStagePluginAction(
                                        controlId = actionId,
                                        event = StagePluginActionEvent.Tap,
                                    )
                                },
                            ) {
                                Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxSize()) {
                                    Icon(
                                        imageVector = stagePluginIconVector(actionIcon),
                                        contentDescription = null,
                                        tint = if (controlEnabled) palette.accent else palette.faint,
                                        modifier = Modifier.size(13.5.dp),
                                    )
                                }
                            }
                        }
                    }

                    CompositionLocalProvider(LocalOrbisSurface provides null) {
                        NeumorphSurface(
                            modifier = Modifier
                                .size(width = 28.dp, height = 26.dp)
                                .semantics { contentDescription = L10n.tr("收起") }
                                .testTag("stage-plugin-console-collapse"),
                            shape = RoundedCornerShape(9.dp),
                            style = NeumorphStyle.Raised,
                            shadowScale = 0.42f,
                            onClick = {
                                performStageHapticTick(view, strong = false)
                                onCollapse()
                            },
                        ) {
                            Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxSize()) {
                                Icon(
                                    imageVector = Icons.Rounded.KeyboardArrowDown,
                                    contentDescription = null,
                                    tint = palette.muted,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }
                }

                val progress = statusVal?.progress
                if (progress != null) {
                    val clamped = progress.toFloat().coerceIn(0f, 1f)
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp)
                            .height(2.5.dp)
                            .clip(CircleShape)
                            .background(palette.hairline.copy(alpha = 0.4f)),
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth(clamped.coerceAtLeast(0.03f))
                                .fillMaxHeight()
                                .clip(CircleShape)
                                .background(palette.accent),
                        )
                    }
                } else {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp)
                            .height(0.6.dp)
                            .background(palette.hairline.copy(alpha = 0.45f)),
                    )
                }

                StagePluginDeckView(
                    surface = surface,
                    pluginState = pluginState,
                    controlEnabled = controlEnabled,
                    controller = controller,
                    externalSelectedSectionId = resolvedSectionId,
                    showSectionTabs = false,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                )
            }
        }
    }
}

@Composable
internal fun StagePluginDeckView(
    surface: StagePluginSurfaceUi,
    pluginState: Map<String, StagePluginValueUi>,
    controlEnabled: Boolean,
    controller: RemoteDesktopController?,
    modifier: Modifier = Modifier,
    externalSelectedSectionId: String? = null,
    showSectionTabs: Boolean = true,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    val scrollState = rememberScrollState()
    var internalSelectedSectionId by remember(surface.pluginId) {
        mutableStateOf(surface.sections.firstOrNull()?.id.orEmpty())
    }
    val wantedId = externalSelectedSectionId ?: internalSelectedSectionId
    val activeSection = surface.sections.firstOrNull { it.id == wantedId } ?: surface.sections.firstOrNull()
    val currentId = activeSection?.id.orEmpty()

    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        if (showSectionTabs && surface.sections.size >= 2) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                val tabOptions = remember(surface.sections, AppLocalization.language) {
                    surface.sections.map { sec ->
                        StageSegmentOption(
                            value = sec.id,
                            label = sec.displayTitle?.takeIf { it.isNotBlank() } ?: sec.id,
                            testTag = "stage-plugin-tab-${sec.id}",
                        )
                    }
                }
                StageSlidingSegmentedBar(
                    options = tabOptions,
                    selectedValue = currentId,
                    onSelect = { nextId -> internalSelectedSectionId = nextId },
                    modifier = Modifier
                        .weight(1f)
                        .testTag("stage-plugin-section-tabs"),
                    trackCorner = 10.dp,
                    slotCorner = 8.dp,
                    slotHeight = 24.dp,
                    trackPadding = 2.5.dp,
                )

                val statusSpec = surface.status
                val actionId = statusSpec?.actionId
                if (!actionId.isNullOrEmpty()) {
                    val statusVal = pluginState[statusSpec.id]?.statusOrNull
                    val actionIcon = statusVal?.actionIcon ?: statusSpec.actionIcon ?: "arrow.uturn.backward"
                    val actionLabel = statusVal?.displayActionLabel ?: statusSpec.displayActionLabel ?: L10n.tr("撤销")
                    CompositionLocalProvider(LocalOrbisSurface provides null) {
                        NeumorphSurface(
                            modifier = Modifier
                                .size(width = 28.dp, height = 26.dp)
                                .semantics { contentDescription = actionLabel }
                                .testTag("stage-plugin-status-action"),
                            shape = RoundedCornerShape(9.dp),
                            style = NeumorphStyle.Raised,
                            shadowScale = 0.44f,
                            enabled = controlEnabled,
                            onClick = {
                                performStageHapticTick(view, strong = true)
                                controller?.sendStagePluginAction(
                                    controlId = actionId,
                                    event = StagePluginActionEvent.Tap,
                                )
                            },
                        ) {
                            Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxSize()) {
                                Icon(
                                    imageVector = stagePluginIconVector(actionIcon),
                                    contentDescription = null,
                                    tint = if (controlEnabled) palette.accent else palette.faint,
                                    modifier = Modifier.size(13.5.dp),
                                )
                            }
                        }
                    }
                }
            }
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(scrollState)
                .testTag("stage-plugin-deck-scroll"),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (activeSection != null) {
                StagePluginSectionCard(
                    section = activeSection,
                    pluginState = pluginState,
                    controlEnabled = controlEnabled,
                    controller = controller,
                )
            }
        }
    }
}

@Composable
private fun StagePluginSectionCard(
    section: StagePluginSectionUi,
    pluginState: Map<String, StagePluginValueUi>,
    controlEnabled: Boolean,
    controller: RemoteDesktopController?,
) {
    val gridButtons = remember(section.controls) {
        section.controls.mapNotNull { ctrl ->
            (ctrl as? StagePluginControlUi.Button)?.takeIf { !it.wide }
        }
    }
    val flowControls = remember(section.controls) {
        section.controls.filterNot { ctrl ->
            ctrl is StagePluginControlUi.Button && !ctrl.wide
        }
    }

    val flowRows = remember(flowControls, AppLocalization.language) {
        val rows = mutableListOf<List<StagePluginControlUi>>()
        var i = 0
        while (i < flowControls.size) {
            val a = flowControls[i] as? StagePluginControlUi.Segmented
            val b = flowControls.getOrNull(i + 1) as? StagePluginControlUi.Segmented
            val canPair = a != null &&
                b != null &&
                a.options.size <= 3 &&
                b.options.size <= 4 &&
                (a.options.size + b.options.size) <= 7 &&
                a.options.all { it.displayLabel.length <= 5 } &&
                b.options.all { it.displayLabel.length <= 5 }
            if (canPair && a != null && b != null) {
                rows.add(listOf(a, b))
                i += 2
            } else {
                rows.add(listOf(flowControls[i]))
                i += 1
            }
        }
        rows
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        for (rowCtrls in flowRows) {
            if (rowCtrls.size == 2 &&
                rowCtrls[0] is StagePluginControlUi.Segmented &&
                rowCtrls[1] is StagePluginControlUi.Segmented
            ) {
                val segA = rowCtrls[0] as StagePluginControlUi.Segmented
                val segB = rowCtrls[1] as StagePluginControlUi.Segmented
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    StagePluginSegmentedRow(
                        control = segA,
                        selectedId = pluginState[segA.id]?.stringOrNull ?: segA.options.firstOrNull()?.id.orEmpty(),
                        enabled = controlEnabled,
                        modifier = Modifier.weight(segA.options.size.coerceAtLeast(1).toFloat()),
                        onSelect = { nextId ->
                            controller?.sendStagePluginAction(
                                controlId = segA.id,
                                event = StagePluginActionEvent.Change,
                                value = StagePluginValueUi.StringVal(nextId),
                            )
                        },
                    )
                    StagePluginSegmentedRow(
                        control = segB,
                        selectedId = pluginState[segB.id]?.stringOrNull ?: segB.options.firstOrNull()?.id.orEmpty(),
                        enabled = controlEnabled,
                        modifier = Modifier.weight(segB.options.size.coerceAtLeast(1).toFloat()),
                        onSelect = { nextId ->
                            controller?.sendStagePluginAction(
                                controlId = segB.id,
                                event = StagePluginActionEvent.Change,
                                value = StagePluginValueUi.StringVal(nextId),
                            )
                        },
                    )
                }
                continue
            }
            val ctrl = rowCtrls.firstOrNull() ?: continue
            when (ctrl) {
                is StagePluginControlUi.Segmented -> {
                    StagePluginSegmentedRow(
                        control = ctrl,
                        selectedId = pluginState[ctrl.id]?.stringOrNull ?: ctrl.options.firstOrNull()?.id.orEmpty(),
                        enabled = controlEnabled,
                        onSelect = { nextId ->
                            controller?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = StagePluginActionEvent.Change,
                                value = StagePluginValueUi.StringVal(nextId),
                            )
                        },
                    )
                }
                is StagePluginControlUi.Slider -> {
                    StagePluginPorcelainSlider(
                        control = ctrl,
                        currentValue = pluginState[ctrl.id]?.numberOrNull ?: ctrl.min,
                        enabled = controlEnabled,
                        onValueChanged = { nextVal ->
                            controller?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = StagePluginActionEvent.Change,
                                value = StagePluginValueUi.NumberVal(nextVal),
                            )
                        },
                    )
                }
                is StagePluginControlUi.Scrub -> {
                    StagePluginPorcelainScrubBar(
                        control = ctrl,
                        currentVal = pluginState[ctrl.id],
                        enabled = controlEnabled,
                        onScrubDelta = { ticks ->
                            controller?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = StagePluginActionEvent.Change,
                                value = StagePluginValueUi.NumberVal(ticks.toDouble()),
                                isScrubDelta = true,
                            )
                        },
                    )
                }
                is StagePluginControlUi.Dial -> {
                    StagePluginPorcelainRotaryDial(
                        control = ctrl,
                        currentVal = pluginState[ctrl.id],
                        enabled = controlEnabled,
                        onJogTicks = { ticks ->
                            controller?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = StagePluginActionEvent.Change,
                                value = StagePluginValueUi.NumberVal(ticks.toDouble()),
                                isScrubDelta = true,
                            )
                        },
                        onShuttleSpeed = { speed ->
                            controller?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = StagePluginActionEvent.Shuttle,
                                value = StagePluginValueUi.NumberVal(speed.toDouble()),
                            )
                        },
                    )
                }
                is StagePluginControlUi.Imu -> {
                    StagePluginPorcelainImuPad(
                        control = ctrl,
                        isActive = pluginState[ctrl.id]?.boolOrNull == true,
                        enabled = controlEnabled,
                        onDown = {
                            controller?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = StagePluginActionEvent.Down,
                            )
                        },
                        onImuSample = { sample ->
                            controller?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = StagePluginActionEvent.Imu,
                                imu = sample,
                            )
                        },
                        onUp = {
                            controller?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = StagePluginActionEvent.Up,
                            )
                        },
                    )
                }
                is StagePluginControlUi.Button -> {
                    StagePluginPorcelainButtonTile(
                        control = ctrl,
                        isActive = pluginState[ctrl.id]?.boolOrNull == true,
                        enabled = controlEnabled,
                        compactStrip = false,
                        onEvent = { ev ->
                            controller?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = ev,
                            )
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }

        if (gridButtons.isNotEmpty()) {
            for (rowBtns in gridButtons.chunked(4)) {
                val compact = rowBtns.size >= 3
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (btn in rowBtns) {
                        StagePluginPorcelainButtonTile(
                            control = btn,
                            isActive = pluginState[btn.id]?.boolOrNull == true,
                            enabled = controlEnabled,
                            compactStrip = compact,
                            onEvent = { ev ->
                                controller?.sendStagePluginAction(
                                    controlId = btn.id,
                                    event = ev,
                                )
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun StagePluginSegmentedRow(
    control: StagePluginControlUi.Segmented,
    selectedId: String,
    enabled: Boolean,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier.fillMaxWidth(),
) {
    val options = remember(control.options, AppLocalization.language) {
        control.options.map { opt ->
            StageSegmentOption(
                value = opt.id,
                label = opt.displayLabel,
                testTag = "stage-plugin-seg-${control.id}-${opt.id}",
            )
        }
    }
    val resolvedSelection = if (control.options.any { it.id == selectedId }) {
        selectedId
    } else {
        control.options.firstOrNull()?.id ?: selectedId
    }

    StageSlidingSegmentedBar(
        options = options,
        selectedValue = resolvedSelection,
        onSelect = { next ->
            if (enabled) onSelect(next)
        },
        modifier = modifier
            .alpha(if (enabled) 1f else 0.55f)
            .testTag("stage-plugin-seg-${control.id}"),
        trackCorner = 10.dp,
        slotCorner = 8.dp,
        slotHeight = 24.dp,
        trackPadding = 2.5.dp,
    )
}

@Composable
private fun StagePluginPorcelainSlider(
    control: StagePluginControlUi.Slider,
    currentValue: Double,
    enabled: Boolean,
    onValueChanged: (Double) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val view = LocalView.current
    val currentOnValueChanged by rememberUpdatedState(onValueChanged)
    val span = (control.max - control.min).coerceAtLeast(0.0001)
    val clamped = currentValue.coerceIn(control.min, control.max)
    val progress = ((clamped - control.min) / span).toFloat().coerceIn(0f, 1f)
    val trackShape = RoundedCornerShape(11.dp)

    fun snapToStep(raw: Double): Double {
        val c = raw.coerceIn(control.min, control.max)
        val steps = kotlin.math.round((c - control.min) / control.step)
        return (control.min + steps * control.step).coerceIn(control.min, control.max)
    }

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = Modifier
                .fillMaxWidth()
                .height(30.dp)
                .alpha(if (enabled) 1f else 0.55f)
                .testTag("stage-plugin-slider-${control.id}"),
            shape = trackShape,
            style = NeumorphStyle.Pressed,
            shadowScale = 0.52f,
        ) {
            BoxWithConstraints(
                modifier = Modifier
                    .fillMaxSize()
                    .pointerInput(enabled, control.min, control.max, control.step) {
                        if (!enabled) return@pointerInput
                        detectTapGestures { pos ->
                            val w = size.width.coerceAtLeast(1).toDouble()
                            val frac = (pos.x.toDouble() / w).coerceIn(0.0, 1.0)
                            val snapped = snapToStep(control.min + frac * span)
                            performStageHapticTick(view, strong = false)
                            currentOnValueChanged(snapped)
                        }
                    }
                    .pointerInput(enabled, control.min, control.max, control.step) {
                        if (!enabled) return@pointerInput
                        var lastStepIdx: Int? = null
                        fun emitAtX(xPx: Float) {
                            val w = size.width.coerceAtLeast(1).toDouble()
                            val frac = (xPx.toDouble() / w).coerceIn(0.0, 1.0)
                            val snapped = snapToStep(control.min + frac * span)
                            val stepIdx = kotlin.math.round((snapped - control.min) / control.step).toInt()
                            if (lastStepIdx != stepIdx) {
                                if (lastStepIdx != null && stepIdx % 4 == 0) {
                                    performStageHapticTick(view, strong = false)
                                }
                                lastStepIdx = stepIdx
                            }
                            currentOnValueChanged(snapped)
                        }
                        detectHorizontalDragGestures(
                            onDragStart = { startOffset ->
                                lastStepIdx = null
                                emitAtX(startOffset.x)
                            },
                            onHorizontalDrag = { change, _ ->
                                change.consume()
                                emitAtX(change.position.x)
                            },
                            onDragEnd = { lastStepIdx = null },
                            onDragCancel = { lastStepIdx = null },
                        )
                    },
            ) {
                Box(
                    modifier = Modifier
                        .width((maxWidth * progress).coerceAtLeast(12.dp))
                        .fillMaxHeight()
                        .clip(trackShape)
                        .background(palette.accent.copy(alpha = if (dark) 0.22f else 0.14f)),
                )

                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (!control.icon.isNullOrEmpty()) {
                        Icon(
                            imageVector = stagePluginIconVector(control.icon),
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(13.5.dp),
                        )
                    }
                    Text(
                        text = control.displayLabel,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = control.formattedValue(clamped),
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                        ),
                        color = palette.accent,
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

@Composable
private fun StagePluginPorcelainScrubBar(
    control: StagePluginControlUi.Scrub,
    currentVal: StagePluginValueUi?,
    enabled: Boolean,
    onScrubDelta: (Int) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val density = LocalDensity.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val currentOnScrubDelta by rememberUpdatedState(onScrubDelta)
    val shiftPx = remember { Animatable(0f) }
    val stepPx = with(density) { 13.dp.toPx() }
    val maxShiftPx = with(density) { 18.dp.toPx() }

    val badgeText: String? = when {
        !currentVal?.stringOrNull.isNullOrEmpty() -> currentVal?.stringOrNull
        currentVal?.numberOrNull != null -> "${currentVal.numberOrNull!!.roundToInt()}${control.unit.orEmpty()}"
        else -> null
    }

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = Modifier
                .fillMaxWidth()
                .height(30.dp)
                .alpha(if (enabled) 1f else 0.55f)
                .pointerInput(enabled, stepPx) {
                    if (!enabled) return@pointerInput
                    var accumPx = 0f
                    var totalPx = 0f
                    detectHorizontalDragGestures(
                        onDragStart = {
                            accumPx = 0f
                            totalPx = 0f
                        },
                        onHorizontalDrag = { change, dragAmount ->
                            change.consume()
                            accumPx += dragAmount
                            totalPx += dragAmount
                            scope.launch {
                                shiftPx.snapTo((totalPx * 0.18f).coerceIn(-maxShiftPx, maxShiftPx))
                            }
                            val ticks = (accumPx / stepPx).toInt()
                            if (ticks != 0) {
                                accumPx -= ticks * stepPx
                                performStageHapticTick(view, strong = false)
                                currentOnScrubDelta(ticks)
                            }
                        },
                        onDragEnd = {
                            scope.launch { shiftPx.animateTo(0f, spring(stiffness = 460f)) }
                        },
                        onDragCancel = {
                            scope.launch { shiftPx.animateTo(0f, spring(stiffness = 460f)) }
                        },
                    )
                }
                .testTag("stage-plugin-scrub-${control.id}"),
            shape = RoundedCornerShape(11.dp),
            style = NeumorphStyle.Pressed,
            shadowScale = 0.56f,
        ) {
            Box(modifier = Modifier.fillMaxSize()) {
                Row(
                    modifier = Modifier
                        .align(Alignment.Center)
                        .offset { IntOffset(shiftPx.value.roundToInt(), 0) },
                    horizontalArrangement = Arrangement.spacedBy(9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    for (idx in 0 until 15) {
                        Box(
                            modifier = Modifier
                                .size(width = 1.5.dp, height = if (idx % 3 == 0) 12.dp else 7.5.dp)
                                .clip(CircleShape)
                                .background(palette.hairline.copy(alpha = if (idx == 7) 0.72f else 0.34f)),
                        )
                    }
                }

                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (!control.icon.isNullOrEmpty()) {
                        Icon(
                            imageVector = stagePluginIconVector(control.icon),
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(13.5.dp),
                        )
                    }
                    Text(
                        text = control.displayLabel,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (!badgeText.isNullOrEmpty()) {
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.material.base.copy(alpha = 0.88f))
                                .padding(horizontal = 7.dp, vertical = 2.dp),
                        ) {
                            Text(
                                text = badgeText,
                                style = MaterialTheme.typography.labelSmall.copy(
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = FontWeight.SemiBold,
                                ),
                                color = palette.accent,
                                maxLines = 1,
                            )
                        }
                    }
                }
            }
        }
    }
}

// ── Tactile Porcelain Rotary Jog / Shuttle Wheel (`dial` Primitive) ──

@Composable
private fun StagePluginPorcelainRotaryDial(
    control: StagePluginControlUi.Dial,
    currentVal: StagePluginValueUi?,
    enabled: Boolean,
    onJogTicks: (Int) -> Unit,
    onShuttleSpeed: (Int) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val density = LocalDensity.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val currentOnJogTicks by rememberUpdatedState(onJogTicks)
    val currentOnShuttleSpeed by rememberUpdatedState(onShuttleSpeed)

    var visualWheelRadians by remember { mutableDoubleStateOf(0.0) }
    var shuttleStep by remember { mutableIntStateOf(0) }
    val shuttleOffsetPx = remember { Animatable(0f) }

    val readoutText = when {
        shuttleStep != 0 -> if (shuttleStep > 0) "+${shuttleStep}x" else "${shuttleStep}x"
        !currentVal?.stringOrNull.isNullOrEmpty() -> currentVal?.stringOrNull.orEmpty()
        currentVal?.numberOrNull != null -> "${currentVal.numberOrNull!!.roundToInt()}${control.unit.orEmpty()}"
        else -> "0${control.unit.orEmpty()}"
    }

    val wheelDiameter = 52.dp
    val outerWellDiameter = 58.dp
    val minRadiusPx = with(density) { 8.dp.toPx() }

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = Modifier
                .fillMaxWidth()
                .alpha(if (enabled) 1f else 0.55f)
                .testTag("stage-plugin-dial-${control.id}"),
            shape = RoundedCornerShape(14.dp),
            style = NeumorphStyle.Raised,
            shadowScale = 0.46f,
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(outerWellDiameter)
                        .pointerInput(enabled) {
                            if (!enabled) return@pointerInput
                            awaitEachGesture {
                                val down = awaitFirstDown(requireUnconsumed = false)
                                val cx = size.width * 0.5f
                                val cy = size.height * 0.5f
                                var prevAngleRad: Double? = null
                                var remAngleRad = 0.0

                                fun handlePos(pos: Offset) {
                                    val dx = (pos.x - cx).toDouble()
                                    val dy = (pos.y - cy).toDouble()
                                    if (hypot(dx, dy) < minRadiusPx) return
                                    val angle = atan2(dy, dx)
                                    val prev = prevAngleRad
                                    if (prev != null) {
                                        val step = computeStageDialAngleDeltaTicks(
                                            prevAngleRad = prev,
                                            nextAngleRad = angle,
                                            accumulatedRad = remAngleRad,
                                        )
                                        var rawDelta = angle - prev
                                        while (rawDelta > Math.PI) rawDelta -= 2.0 * Math.PI
                                        while (rawDelta < -Math.PI) rawDelta += 2.0 * Math.PI
                                        visualWheelRadians += rawDelta
                                        remAngleRad = step.remainingRad
                                        if (step.ticks != 0) {
                                            performStageHapticTick(view, strong = false)
                                            currentOnJogTicks(step.ticks)
                                        }
                                    }
                                    prevAngleRad = angle
                                }

                                handlePos(down.position)
                                do {
                                    val ev = awaitPointerEvent()
                                    val primary = ev.changes.firstOrNull { it.id == down.id } ?: ev.changes.firstOrNull()
                                    if (primary != null && primary.pressed) {
                                        primary.consume()
                                        handlePos(primary.position)
                                    }
                                } while (ev.changes.any { it.pressed })
                            }
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    CompositionLocalProvider(LocalOrbisSurface provides null) {
                        NeumorphSurface(
                            modifier = Modifier.size(outerWellDiameter),
                            shape = CircleShape,
                            style = NeumorphStyle.Pressed,
                            shadowScale = 0.58f,
                        ) {}
                    }
                    CompositionLocalProvider(LocalOrbisSurface provides null) {
                        NeumorphSurface(
                            modifier = Modifier.size(wheelDiameter),
                            shape = CircleShape,
                            style = NeumorphStyle.Raised,
                            shadowScale = 0.52f,
                        ) {}
                    }
                    val accentColor = palette.accent
                    val tickBaseColor = palette.hairline
                    val dimpleFill = palette.accent.copy(alpha = if (dark) 0.34f else 0.22f)
                    Canvas(modifier = Modifier.size(wheelDiameter)) {
                        val center = Offset(size.width * 0.5f, size.height * 0.5f)
                        val rOuter = size.minDimension * 0.5f - 4.dp.toPx()
                        for (idx in 0 until 24) {
                            val rad = Math.toRadians(idx * 15.0) + visualWheelRadians - Math.PI * 0.5
                            val major = idx % 6 == 0
                            val len = if (major) 5.5.dp.toPx() else 3.5.dp.toPx()
                            val rInner = rOuter - len
                            val p1 = Offset(
                                center.x + (rInner * cos(rad)).toFloat(),
                                center.y + (rInner * sin(rad)).toFloat(),
                            )
                            val p2 = Offset(
                                center.x + (rOuter * cos(rad)).toFloat(),
                                center.y + (rOuter * sin(rad)).toFloat(),
                            )
                            drawLine(
                                color = if (major) accentColor.copy(alpha = 0.72f) else tickBaseColor.copy(alpha = 0.58f),
                                start = p1,
                                end = p2,
                                strokeWidth = if (major) 1.8.dp.toPx() else 1.15.dp.toPx(),
                                cap = StrokeCap.Round,
                            )
                        }

                        val dimpleOrbitR = size.minDimension * 0.5f - 15.dp.toPx()
                        val dimpleAngle = visualWheelRadians - Math.PI * 0.5
                        val dimpleCenter = Offset(
                            center.x + (dimpleOrbitR * cos(dimpleAngle)).toFloat(),
                            center.y + (dimpleOrbitR * sin(dimpleAngle)).toFloat(),
                        )
                        val dimpleR = 5.dp.toPx()
                        drawCircle(color = dimpleFill, radius = dimpleR, center = dimpleCenter)
                        drawCircle(
                            color = accentColor.copy(alpha = 0.65f),
                            radius = dimpleR,
                            center = dimpleCenter,
                            style = Stroke(width = 0.75.dp.toPx()),
                        )
                    }
                    Text(
                        text = readoutText,
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            fontSize = 11.sp,
                        ),
                        color = if (shuttleStep != 0) palette.accent else palette.ink,
                        maxLines = 1,
                    )
                }

                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(
                            imageVector = stagePluginIconVector(control.icon ?: "dial.medium.fill"),
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(13.5.dp),
                        )
                        Text(
                            text = control.displayLabel,
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = palette.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        val stepText = control.displayStepLabel
                        if (!stepText.isNullOrEmpty()) {
                            Box(
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(palette.material.base.copy(alpha = 0.8f))
                                    .padding(horizontal = 6.dp, vertical = 1.5.dp),
                            ) {
                                Text(
                                    text = stepText,
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        fontFamily = FontFamily.Monospace,
                                        fontSize = 10.sp,
                                    ),
                                    color = palette.muted,
                                    maxLines = 1,
                                )
                            }
                        }
                    }

                    if (control.shuttle) {
                        CompositionLocalProvider(LocalOrbisSurface provides null) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(30.dp),
                                shape = CircleShape,
                                style = NeumorphStyle.Pressed,
                                shadowScale = 0.54f,
                            ) {
                                BoxWithConstraints(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .pointerInput(enabled) {
                                            if (!enabled) return@pointerInput
                                            var rawDragPx = 0f
                                            detectHorizontalDragGestures(
                                                onDragStart = {
                                                    rawDragPx = 0f
                                                },
                                                onHorizontalDrag = { change, dragAmount ->
                                                    change.consume()
                                                    val maxTravelPx = (size.width * 0.5f - 24.dp.toPx()).coerceAtLeast(18f)
                                                    rawDragPx = (rawDragPx + dragAmount).coerceIn(-maxTravelPx, maxTravelPx)
                                                    scope.launch { shuttleOffsetPx.snapTo(rawDragPx) }
                                                    val norm = (rawDragPx / maxTravelPx).toDouble()
                                                    val nextSpeed = kotlin.math.round(norm * 3.2).toInt().coerceIn(-3, 3)
                                                    if (nextSpeed != shuttleStep) {
                                                        shuttleStep = nextSpeed
                                                        performStageHapticTick(view, strong = false)
                                                        currentOnShuttleSpeed(nextSpeed)
                                                    }
                                                },
                                                onDragEnd = {
                                                    if (shuttleStep != 0) {
                                                        shuttleStep = 0
                                                        performStageHapticTick(view, strong = true)
                                                        currentOnShuttleSpeed(0)
                                                    }
                                                    scope.launch { shuttleOffsetPx.animateTo(0f, spring(stiffness = 460f)) }
                                                },
                                                onDragCancel = {
                                                    if (shuttleStep != 0) {
                                                        shuttleStep = 0
                                                        currentOnShuttleSpeed(0)
                                                    }
                                                    scope.launch { shuttleOffsetPx.animateTo(0f, spring(stiffness = 460f)) }
                                                },
                                            )
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text(
                                            text = "-3x",
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontFamily = FontFamily.Monospace,
                                                fontSize = 10.sp,
                                            ),
                                            color = palette.muted.copy(alpha = 0.8f),
                                        )
                                        Text(
                                            text = "+3x",
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontFamily = FontFamily.Monospace,
                                                fontSize = 10.sp,
                                            ),
                                            color = palette.muted.copy(alpha = 0.8f),
                                        )
                                    }

                                    Box(
                                        modifier = Modifier
                                            .offset { IntOffset(shuttleOffsetPx.value.roundToInt(), 0) }
                                            .size(width = 42.dp, height = 24.dp)
                                            .clip(CircleShape)
                                            .background(if (shuttleStep == 0) palette.material.lift else palette.accent)
                                            .border(
                                                width = 0.6.dp,
                                                color = if (shuttleStep == 0) palette.hairline.copy(alpha = 0.65f) else palette.accent,
                                                shape = CircleShape,
                                            ),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(
                                            text = when {
                                                shuttleStep == 0 -> "0×"
                                                shuttleStep > 0 -> "+${shuttleStep}x"
                                                else -> "${shuttleStep}x"
                                            },
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontFamily = FontFamily.Monospace,
                                                fontWeight = FontWeight.Bold,
                                                fontSize = 10.sp,
                                            ),
                                            color = if (shuttleStep == 0) palette.ink else Color.White,
                                            maxLines = 1,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

// ── Zero-Drift Hold-to-Stream 60Hz Phone IMU / Touch Pad (`imu` Primitive) ──

@Composable
private fun StagePluginPorcelainImuPad(
    control: StagePluginControlUi.Imu,
    isActive: Boolean,
    enabled: Boolean,
    onDown: () -> Unit,
    onImuSample: (StagePluginImuSampleUi) -> Unit,
    onUp: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val context = LocalContext.current
    val density = LocalDensity.current
    val view = LocalView.current
    val currentOnDown by rememberUpdatedState(onDown)
    val currentOnSample by rememberUpdatedState(onImuSample)
    val currentOnUp by rememberUpdatedState(onUp)
    val session = remember(context) { StageAndroidImuSession(context) }

    DisposableEffect(session) {
        onDispose {
            if (session.engaged) {
                session.stopHold()
                currentOnUp()
            }
        }
    }

    val active = session.engaged || isActive
    val sample = session.liveSample
    val shape = RoundedCornerShape(14.dp)

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = Modifier
                .fillMaxWidth()
                .height(46.dp)
                .alpha(if (enabled) 1f else 0.55f)
                .then(
                    if (active) {
                        Modifier.border(1.1.dp, palette.accent.copy(alpha = 0.45f), shape)
                    } else {
                        Modifier
                    },
                )
                .pointerInput(enabled) {
                    if (!enabled) return@pointerInput
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false)
                        val startPos = down.position
                        performStageHapticTick(view, strong = true)
                        currentOnDown()
                        session.beginHold { nextSample ->
                            currentOnSample(nextSample)
                        }
                        try {
                            do {
                                val ev = awaitPointerEvent()
                                val primary = ev.changes.firstOrNull { it.id == down.id } ?: ev.changes.firstOrNull()
                                if (primary != null && primary.pressed) {
                                    primary.consume()
                                    val dxDp = (primary.position.x - startPos.x) / density.density.coerceAtLeast(1f)
                                    val dyDp = (primary.position.y - startPos.y) / density.density.coerceAtLeast(1f)
                                    session.updateTouchDrag(dxDp = dxDp, dyDp = dyDp)
                                }
                            } while (ev.changes.any { it.pressed })
                        } finally {
                            if (session.engaged) {
                                session.stopHold()
                                performStageHapticTick(view, strong = false)
                                currentOnUp()
                            }
                        }
                    }
                }
                .testTag("stage-plugin-imu-${control.id}"),
            shape = shape,
            style = NeumorphStyle.Pressed,
            shadowScale = if (active) 0.62f else 0.50f,
        ) {
            Box(modifier = Modifier.fillMaxSize()) {
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (!control.icon.isNullOrEmpty()) {
                        Icon(
                            imageVector = stagePluginIconVector(control.icon),
                            contentDescription = null,
                            tint = if (active) palette.accent else palette.muted,
                            modifier = Modifier.size(13.5.dp),
                        )
                    }
                    Text(
                        text = control.displayLabel,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = if (active) palette.accent else palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.weight(1f))
                    if (active) {
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.material.base.copy(alpha = 0.9f))
                                .padding(horizontal = 8.dp, vertical = 2.5.dp),
                        ) {
                            Text(
                                text = String.format(Locale.ROOT, "%+.0f° %+.0f°", sample.yaw, sample.pitch),
                                style = MaterialTheme.typography.labelSmall.copy(
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = FontWeight.SemiBold,
                                    fontSize = 11.sp,
                                ),
                                color = palette.accent,
                                maxLines = 1,
                            )
                        }
                    }
                }

                Box(
                    modifier = Modifier
                        .align(Alignment.Center)
                        .size(28.dp)
                        .border(
                            width = 1.dp,
                            color = if (active) palette.accent.copy(alpha = 0.65f) else palette.hairline.copy(alpha = 0.6f),
                            shape = CircleShape,
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    val dotX = (sample.yaw * 0.22).coerceIn(-8.5, 8.5).dp
                    val dotY = (-sample.pitch * 0.22).coerceIn(-8.5, 8.5).dp
                    Box(
                        modifier = Modifier
                            .offset(x = dotX, y = dotY)
                            .size(7.5.dp)
                            .clip(CircleShape)
                            .background(if (active) palette.accent else palette.muted.copy(alpha = 0.5f)),
                    )
                }
            }
        }
    }
}

@Composable
private fun StagePluginPorcelainButtonTile(
    control: StagePluginControlUi.Button,
    isActive: Boolean,
    enabled: Boolean,
    compactStrip: Boolean,
    onEvent: (StagePluginActionEvent) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    val currentOnEvent by rememberUpdatedState(onEvent)
    var holding by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(11.dp)

    val tintColor = when {
        !enabled -> palette.faint
        control.tone == StagePluginTone.Danger -> palette.danger
        control.tone == StagePluginTone.Accent -> palette.accent
        isActive || holding -> palette.accent
        else -> palette.ink
    }

    if (control.behavior == StagePluginButtonBehavior.Hold) {
        DisposableEffect(control.id) {
            onDispose {
                if (holding) {
                    holding = false
                    currentOnEvent(StagePluginActionEvent.Up)
                }
            }
        }

        CompositionLocalProvider(LocalOrbisSurface provides null) {
            NeumorphSurface(
                modifier = modifier
                    .height(31.dp)
                    .alpha(if (enabled) 1f else 0.55f)
                    .pointerInput(enabled, control.id) {
                        if (!enabled) return@pointerInput
                        awaitEachGesture {
                            awaitFirstDown(requireUnconsumed = false)
                            holding = true
                            performStageHapticTick(view, strong = false)
                            currentOnEvent(StagePluginActionEvent.Down)
                            try {
                                do {
                                    val ev = awaitPointerEvent()
                                } while (ev.changes.any { it.pressed })
                            } finally {
                                if (holding) {
                                    holding = false
                                    currentOnEvent(StagePluginActionEvent.Up)
                                }
                            }
                        }
                    }
                    .testTag("stage-plugin-btn-${control.id}"),
                shape = shape,
                style = if (holding || isActive) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                shadowScale = 0.48f,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = if (compactStrip) 6.dp else 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = if (compactStrip) Arrangement.Center else Arrangement.spacedBy(6.dp),
                ) {
                    if (!control.icon.isNullOrEmpty()) {
                        Icon(
                            imageVector = stagePluginIconVector(control.icon),
                            contentDescription = null,
                            tint = tintColor,
                            modifier = Modifier.size(if (compactStrip) 13.dp else 14.dp),
                        )
                        if (compactStrip) Spacer(Modifier.width(3.5.dp))
                    }
                    Text(
                        text = control.displayLabel,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = tintColor,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    } else {
        CompositionLocalProvider(LocalOrbisSurface provides null) {
            NeumorphSurface(
                modifier = modifier
                    .height(31.dp)
                    .testTag("stage-plugin-btn-${control.id}"),
                shape = shape,
                style = if (isActive) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                shadowScale = 0.46f,
                enabled = enabled,
                selectionSelected = if (control.behavior == StagePluginButtonBehavior.Toggle) isActive else null,
                onClick = {
                    performStageHapticTick(view, strong = control.tone == StagePluginTone.Accent)
                    currentOnEvent(StagePluginActionEvent.Tap)
                },
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = if (compactStrip) 6.dp else 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = if (compactStrip) Arrangement.Center else Arrangement.spacedBy(6.dp),
                ) {
                    if (!control.icon.isNullOrEmpty()) {
                        Icon(
                            imageVector = stagePluginIconVector(control.icon),
                            contentDescription = null,
                            tint = tintColor,
                            modifier = Modifier.size(if (compactStrip) 13.dp else 14.dp),
                        )
                        if (compactStrip) Spacer(Modifier.width(3.5.dp))
                    }
                    Text(
                        text = control.displayLabel,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = tintColor,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = if (compactStrip) Modifier.weight(1f, fill = false) else Modifier.weight(1f),
                    )
                    if (control.behavior == StagePluginButtonBehavior.Toggle) {
                        if (compactStrip) Spacer(Modifier.width(3.dp))
                        Box(
                            modifier = Modifier
                                .size(5.5.dp)
                                .clip(CircleShape)
                                .background(if (isActive) palette.accent else palette.hairline.copy(alpha = 0.55f)),
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun StagePluginMiniPod(
    surface: StagePluginSurfaceUi,
    pluginState: Map<String, StagePluginValueUi>,
    controlEnabled: Boolean,
    collapsed: Boolean,
    onSetCollapsed: (Boolean) -> Unit,
    onExpandConsole: () -> Unit,
    onDragDelta: (Offset) -> Unit,
    controller: RemoteDesktopController?,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    val currentOnDragDelta by rememberUpdatedState(onDragDelta)
    val statusVal = surface.status?.let { pluginState[it.id]?.statusOrNull }

    OrbisFrostedFloaterSurface(
        modifier = modifier
            .pointerInput(Unit) {
                detectDragGestures { change, dragAmount ->
                    change.consume()
                    currentOnDragDelta(dragAmount)
                }
            }
            .testTag("stage-plugin-mini-pod"),
        shape = CircleShape,
        shadowScale = 0.78f,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 5.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            CompositionLocalProvider(LocalOrbisSurface provides null) {
                NeumorphSurface(
                    modifier = Modifier
                        .height(30.dp)
                        .semantics { contentDescription = surface.displayShortTitle }
                        .testTag("stage-plugin-pod-open"),
                    shape = CircleShape,
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.40f,
                    onClick = {
                        performStageHapticTick(view, strong = false)
                        if (collapsed) {
                            onSetCollapsed(false)
                        } else {
                            onExpandConsole()
                        }
                    },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(
                            imageVector = stagePluginIconVector(surface.icon),
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(13.5.dp),
                        )
                        Text(
                            text = surface.displayShortTitle,
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = palette.ink,
                            maxLines = 1,
                        )
                        if (!collapsed) {
                            Icon(
                                imageVector = Icons.Rounded.KeyboardArrowUp,
                                contentDescription = null,
                                tint = palette.muted,
                                modifier = Modifier.size(13.dp),
                            )
                        }
                    }
                }
            }

            if (!collapsed) {
                val statusSpec = surface.status
                val actionId = statusSpec?.actionId
                if (!actionId.isNullOrEmpty()) {
                    val actionIcon = statusVal?.actionIcon ?: statusSpec.actionIcon ?: "arrow.uturn.backward"
                    val actionLabel = statusVal?.displayActionLabel ?: statusSpec.displayActionLabel ?: L10n.tr("撤销")
                    CompositionLocalProvider(LocalOrbisSurface provides null) {
                        NeumorphSurface(
                            modifier = Modifier.size(30.dp),
                            shape = CircleShape,
                            style = NeumorphStyle.Raised,
                            shadowScale = 0.42f,
                            enabled = controlEnabled,
                            onClick = {
                                performStageHapticTick(view, strong = true)
                                controller?.sendStagePluginAction(
                                    controlId = actionId,
                                    event = StagePluginActionEvent.Tap,
                                )
                            },
                        ) {
                            Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxSize()) {
                                Icon(
                                    imageVector = stagePluginIconVector(actionIcon),
                                    contentDescription = actionLabel,
                                    tint = if (controlEnabled) palette.accent else palette.faint,
                                    modifier = Modifier.size(13.5.dp),
                                )
                            }
                        }
                    }
                }

                for (ctrl in surface.pinnedControls.take(3)) {
                    if (ctrl is StagePluginControlUi.Button) {
                        StagePluginMiniPodPinnedButton(
                            ctrl = ctrl,
                            isActive = pluginState[ctrl.id]?.boolOrNull == true,
                            controlEnabled = controlEnabled,
                            controller = controller,
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .size(width = 24.dp, height = 30.dp)
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            role = Role.Button,
                        ) {
                            performStageHapticTick(view, strong = false)
                            onSetCollapsed(true)
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowLeft,
                        contentDescription = null,
                        tint = palette.muted,
                        modifier = Modifier.size(14.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun StagePluginMiniPodPinnedButton(
    ctrl: StagePluginControlUi.Button,
    isActive: Boolean,
    controlEnabled: Boolean,
    controller: RemoteDesktopController?,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    val currentController by rememberUpdatedState(controller)
    var holding by remember { mutableStateOf(false) }
    val active = isActive || holding

    if (ctrl.behavior == StagePluginButtonBehavior.Hold) {
        DisposableEffect(ctrl.id) {
            onDispose {
                if (holding) {
                    holding = false
                    currentController?.sendStagePluginAction(
                        controlId = ctrl.id,
                        event = StagePluginActionEvent.Up,
                    )
                }
            }
        }
        CompositionLocalProvider(LocalOrbisSurface provides null) {
            NeumorphSurface(
                modifier = Modifier
                    .size(30.dp)
                    .alpha(if (controlEnabled) 1f else 0.55f)
                    .pointerInput(controlEnabled, ctrl.id) {
                        if (!controlEnabled) return@pointerInput
                        awaitEachGesture {
                            awaitFirstDown(requireUnconsumed = false)
                            holding = true
                            performStageHapticTick(view, strong = false)
                            currentController?.sendStagePluginAction(
                                controlId = ctrl.id,
                                event = StagePluginActionEvent.Down,
                            )
                            try {
                                do {
                                    val ev = awaitPointerEvent()
                                } while (ev.changes.any { it.pressed })
                            } finally {
                                if (holding) {
                                    holding = false
                                    currentController?.sendStagePluginAction(
                                        controlId = ctrl.id,
                                        event = StagePluginActionEvent.Up,
                                    )
                                }
                            }
                        }
                    },
                shape = CircleShape,
                style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                shadowScale = 0.42f,
            ) {
                Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxSize()) {
                    Icon(
                        imageVector = stagePluginIconVector(ctrl.icon),
                        contentDescription = ctrl.displayLabel,
                        tint = when {
                            !controlEnabled -> palette.faint
                            active || ctrl.tone == StagePluginTone.Accent -> palette.accent
                            else -> palette.ink
                        },
                        modifier = Modifier.size(14.dp),
                    )
                }
            }
        }
    } else {
        CompositionLocalProvider(LocalOrbisSurface provides null) {
            NeumorphSurface(
                modifier = Modifier.size(30.dp),
                shape = CircleShape,
                style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                shadowScale = 0.42f,
                enabled = controlEnabled,
                selectionSelected = if (ctrl.behavior == StagePluginButtonBehavior.Toggle) active else null,
                onClick = {
                    performStageHapticTick(view, strong = false)
                    currentController?.sendStagePluginAction(
                        controlId = ctrl.id,
                        event = StagePluginActionEvent.Tap,
                    )
                },
            ) {
                Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxSize()) {
                    Icon(
                        imageVector = stagePluginIconVector(ctrl.icon),
                        contentDescription = ctrl.displayLabel,
                        tint = when {
                            !controlEnabled -> palette.faint
                            active || ctrl.tone == StagePluginTone.Accent -> palette.accent
                            else -> palette.ink
                        },
                        modifier = Modifier.size(14.dp),
                    )
                }
            }
        }
    }
}
