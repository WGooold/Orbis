package com.orbising.orbis

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import com.orbising.orbis.NeumorphDialog as AlertDialog
import com.orbising.orbis.OrbisActionIcon as Icon

internal enum class BotWorkspaceMode { Briefing, Chat }

/** Uses Orbis's native Mist / Sage ceramic accent instead of a clashing purple tint. */
@Composable
internal fun rememberOrbisBotAccent(): Color = LocalOrbisPalette.current.accent

@Composable
internal fun OrbisBotTheme(
    @Suppress("UNUSED_PARAMETER") brand: AgentBrand,
    content: @Composable () -> Unit,
) {
    OrbisMaterialTheme(content = content)
}

internal fun botStatusSummary(snap: HostBotSnapshotUi?): String {
    if (snap == null) return L10n.tr("值班中")
    if (!snap.enabled) return L10n.tr("未启用")
    if (snap.needsYouCount > 0) return L10n.tr("{0} 项等你拍板", snap.needsYouCount)
    if (snap.runningCount > 0) return L10n.tr("正在调度 {0} 个子任务", snap.runningCount)
    if (snap.status == "running") return L10n.tr("处理中")
    return L10n.tr("值班中")
}

private fun botMemoryLineCount(memory: String): Int =
    memory.lines().count { line ->
        val t = line.trim()
        t.isNotEmpty() && !t.startsWith("#") && t != "---"
    }

private fun botShortRepoName(path: String): String =
    path.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifBlank { path }

private fun botScheduleLabel(snap: HostBotSnapshotUi?): String {
    if (snap == null || !snap.lookAroundEnabled) return L10n.tr("巡检已关")
    val mins = snap.lookAroundIntervalMinutes.coerceAtLeast(15)
    return if (mins % 60 == 0) L10n.tr("每 {0} 小时巡检", mins / 60) else L10n.tr("每 {0} 分钟巡检", mins)
}

private fun normalizeBotPersona(agentKind: String?): String = when (agentKind?.trim()) {
    "claude" -> "claude"
    "codex", "codexDesktop" -> "codex"
    "pi" -> "pi"
    "dsh", "dshDesktop" -> "dsh"
    "opencode" -> "opencode"
    "hermes" -> "hermes"
    "agy" -> "agy"
    else -> "default"
}

private fun personaEyeColor(persona: String, dark: Boolean, sage: Boolean): Color = when (persona) {
    "claude" -> Color(0xFFF6C49E)
    "codex" -> Color(0xFF8BE4D4)
    "pi" -> Color(0xFFF2B6DC)
    "dsh" -> Color(0xFFA0C4FF)
    "opencode" -> Color(0xFFC6BEFF)
    "hermes" -> Color(0xFFF4DE98)
    "agy" -> Color(0xFFA4CCFF)
    else -> if (sage) {
        if (dark) Color(0xFFC2F0D5) else Color(0xFFA8E6B8)
    } else {
        if (dark) Color(0xFFC4DCF5) else Color(0xFF9AD2FF)
    }
}

@Composable
internal fun OrbisBotStatusDot(status: String, palette: OrbisPalette) {
    val dotColor = when (status) {
        "needs_you" -> palette.warning
        "running", "completed" -> palette.success
        "failed" -> palette.danger
        else -> palette.faint
    }
    val hollow = status == "idle" || status == "offline"
    Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
        Canvas(Modifier.size(8.dp)) {
            if (hollow) drawCircle(color = dotColor, style = Stroke(width = 1.5.dp.toPx()))
            else drawCircle(color = dotColor)
        }
    }
}

/**
 * Boxy ceramic Orbis Bot mascot that adapts its headgear, micro-emblem, and visor tint
 * to the backing agent engine while staying faithful to Orbis's calm Mist/Sage palette.
 */
@Composable
internal fun OrbisBotAvatarBadge(
    status: String,
    palette: OrbisPalette,
    size: Dp = 38.dp,
    agentKind: String? = null,
    modifier: Modifier = Modifier,
) {
    val dark = LocalOrbisDarkTheme.current
    val sage = AppAppearance.material == OrbisMaterial.Sage
    val persona = remember(agentKind) { normalizeBotPersona(agentKind) }
    val brandAccent = if (persona == "default") palette.accent else agentBrand(agentKind).accent()
    val isOffline = status == "offline"
    val isRunning = status == "running"
    val isNeedsYou = status == "needs_you"
    val isFailed = status == "failed"

    val accentCol = when {
        isNeedsYou -> palette.warning
        isFailed -> palette.danger
        isOffline -> palette.faint
        else -> brandAccent
    }
    val eyeCol = when {
        isNeedsYou -> if (dark) Color(0xFFF5CC7D) else Color(0xFFF5B841)
        isFailed -> palette.danger
        isOffline -> palette.faint
        else -> personaEyeColor(persona, dark, sage)
    }

    val motion = android.animation.ValueAnimator.areAnimatorsEnabled()
    val bobY = if (motion && !isOffline) {
        val transition = rememberInfiniteTransition(label = "bot-mascot-bob")
        val anim by transition.animateFloat(
            initialValue = 0f,
            targetValue = if (isRunning || isNeedsYou) -1.2f else -0.5f,
            animationSpec = infiniteRepeatable(
                animation = tween(if (isRunning || isNeedsYou) 420 else 1500),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "bot-mascot-bob-y",
        )
        anim
    } else 0f

    val bodyTop = if (sage) {
        if (dark) Color(0xFF455054) else Color(0xFFF4F8F2)
    } else {
        if (dark) Color(0xFF3C4352) else Color(0xFFF7F9FD)
    }
    val bodyBottom = if (sage) {
        if (dark) Color(0xFF323B3E) else Color(0xFFD5E0D4)
    } else {
        if (dark) Color(0xFF292E39) else Color(0xFFDCE3EF)
    }
    val bodyBorder = if (sage) {
        if (dark) Color(0xFF586669) else Color(0xFFB8C7B6)
    } else {
        if (dark) Color(0xFF4F586B) else Color(0xFFBCC7D9)
    }
    val armColor = if (sage) {
        if (dark) Color(0xFF3F4A4E) else Color(0xFFC8D6C7)
    } else {
        if (dark) Color(0xFF353C4A) else Color(0xFFCDD7E8)
    }
    val screenBg = if (sage) {
        if (dark) Color(0xFF151C19) else Color(0xFF1F2E25)
    } else {
        if (dark) Color(0xFF131720) else Color(0xFF1E2736)
    }
    val screenBorder = if (sage) {
        if (dark) Color(0xFF2B3632) else Color(0xFF33473A)
    } else {
        if (dark) Color(0xFF272E3D) else Color(0xFF323F54)
    }

    Canvas(modifier.size(size)) {
        val s = minOf(this.size.width, this.size.height) / 48f
        withTransform({
            scale(s, s, pivot = Offset.Zero)
        }) {
            drawOval(
                color = if (dark) Color(0x55000000) else Color(0x222A3344),
                topLeft = Offset(13f, 41.4f),
                size = Size(22f, 3.2f),
            )

            withTransform({
                translate(24f, 27f + bobY * 1.6f)
                if (isOffline) rotate(-3f, pivot = Offset.Zero)
            }) {
                drawBotHeadgear(persona, accentCol, bodyBorder, isOffline)

                if (persona == "hermes") {
                    for (side in listOf(-1f, 1f)) {
                        withTransform({
                            translate(side * 13.8f, -6.8f)
                            rotate(side * (-12f - bobY * 8f), pivot = Offset.Zero)
                        }) {
                            drawRoundRect(
                                color = accentCol,
                                topLeft = Offset(if (side > 0) -0.5f else -6.3f, -2.8f),
                                size = Size(6.8f, 2.9f),
                                cornerRadius = CornerRadius(1.1f, 1.1f),
                            )
                            drawRoundRect(
                                color = accentCol.copy(alpha = 0.85f),
                                topLeft = Offset(if (side > 0) -0.5f else -4.8f, 0.2f),
                                size = Size(5.3f, 2.4f),
                                cornerRadius = CornerRadius(1.0f, 1.0f),
                            )
                        }
                    }
                }

                drawRoundRect(armColor, Offset(-17.4f, 0f), Size(4.2f, 8.6f), CornerRadius(1.8f, 1.8f))
                drawRoundRect(armColor, Offset(13.2f, 0f), Size(4.2f, 8.6f), CornerRadius(1.8f, 1.8f))
                drawRoundRect(armColor, Offset(-9.5f, 11.2f), Size(6.2f, 3.6f), CornerRadius(1.2f, 1.2f))
                drawRoundRect(armColor, Offset(3.3f, 11.2f), Size(6.2f, 3.6f), CornerRadius(1.2f, 1.2f))

                drawRoundRect(
                    brush = Brush.verticalGradient(listOf(bodyTop, bodyBottom), startY = -14f, endY = 13f),
                    topLeft = Offset(-14f, -14f),
                    size = Size(28f, 26.5f),
                    cornerRadius = CornerRadius(5.5f, 5.5f),
                )
                drawRoundRect(
                    color = bodyBorder,
                    topLeft = Offset(-14f, -14f),
                    size = Size(28f, 26.5f),
                    cornerRadius = CornerRadius(5.5f, 5.5f),
                    style = Stroke(width = 1.25f),
                )

                drawLine(
                    color = if (dark) Color(0x22FFFFFF) else Color(0xD9FFFFFF),
                    start = Offset(-9.5f, -12.6f),
                    end = Offset(9.5f, -12.6f),
                    strokeWidth = 1.1f,
                    cap = StrokeCap.Round,
                )

                drawRoundRect(screenBg, Offset(-10.6f, -9.6f), Size(21.2f, 16.4f), CornerRadius(3.2f, 3.2f))
                drawRoundRect(screenBorder, Offset(-10.6f, -9.6f), Size(21.2f, 16.4f), CornerRadius(3.2f, 3.2f), style = Stroke(width = 1.0f))

                if (persona == "codex") {
                    drawRoundRect(
                        color = accentCol.copy(alpha = if (isOffline) 0.35f else 0.85f),
                        topLeft = Offset(-6.5f, -11.9f),
                        size = Size(13f, 1.4f),
                        cornerRadius = CornerRadius(0.7f, 0.7f),
                    )
                } else if (persona == "dsh") {
                    val ventColor = accentCol.copy(alpha = if (isOffline) 0.3f else 0.75f)
                    drawRoundRect(ventColor, Offset(-12.9f, -4f), Size(1.4f, 3.2f), CornerRadius(0.6f, 0.6f))
                    drawRoundRect(ventColor, Offset(-12.9f, 0.2f), Size(1.4f, 3.2f), CornerRadius(0.6f, 0.6f))
                    drawRoundRect(ventColor, Offset(11.5f, -4f), Size(1.4f, 3.2f), CornerRadius(0.6f, 0.6f))
                    drawRoundRect(ventColor, Offset(11.5f, 0.2f), Size(1.4f, 3.2f), CornerRadius(0.6f, 0.6f))
                }

                if (isOffline) {
                    drawRoundRect(eyeCol, Offset(-6.8f, -2.2f), Size(4.2f, 1.5f), CornerRadius(0.7f, 0.7f))
                    drawRoundRect(eyeCol, Offset(2.6f, -2.2f), Size(4.2f, 1.5f), CornerRadius(0.7f, 0.7f))
                } else {
                    drawRoundRect(eyeCol, Offset(-6.4f, -4.3f), Size(3.6f, 4.2f), CornerRadius(1.0f, 1.0f))
                    drawRoundRect(eyeCol, Offset(2.8f, -4.3f), Size(3.6f, 4.2f), CornerRadius(1.0f, 1.0f))
                }

                if (isNeedsYou) {
                    drawCircle(color = eyeCol, radius = 1.5f, center = Offset(0f, 3.0f), style = Stroke(width = 1.45f))
                } else {
                    drawLine(eyeCol, Offset(-2.6f, 3.1f), Offset(2.6f, 3.1f), strokeWidth = 1.45f, cap = StrokeCap.Round)
                }

                drawCircle(color = accentCol, radius = 1.25f, center = Offset(9.8f, 9.6f))
            }
        }
    }
}

private fun DrawScope.drawBotHeadgear(
    persona: String,
    accentCol: Color,
    bodyBorder: Color,
    isOffline: Boolean,
) {
    when (persona) {
        "claude" -> {
            drawLine(bodyBorder, Offset(0f, -13.5f), Offset(0f, -19.5f), strokeWidth = 1.9f, cap = StrokeCap.Round)
            if (!isOffline) drawCircle(accentCol.copy(alpha = 0.22f), radius = 4.6f, center = Offset(0f, -19.5f))
            for (i in 0 until 4) {
                val ang = i * PI / 4.0
                val r = if (i % 2 == 0) 3.5f else 2.7f
                val dx = (cos(ang) * r).toFloat()
                val dy = (sin(ang) * r).toFloat()
                drawLine(accentCol, Offset(-dx, -19.5f - dy), Offset(dx, -19.5f + dy), strokeWidth = 1.6f, cap = StrokeCap.Round)
            }
            drawCircle(accentCol, radius = 1.3f, center = Offset(0f, -19.5f))
        }
        "codex" -> {
            for (bx in listOf(-6.2f, 6.2f)) {
                drawLine(bodyBorder, Offset(bx, -13.5f), Offset(bx, -18.8f), strokeWidth = 1.8f, cap = StrokeCap.Round)
                if (!isOffline) drawCircle(accentCol.copy(alpha = 0.20f), radius = 3.2f, center = Offset(bx, -18.8f))
                drawRoundRect(accentCol, Offset(bx - 1.8f, -20.6f), Size(3.6f, 3.6f), CornerRadius(1.0f, 1.0f))
            }
        }
        "pi" -> {
            drawLine(accentCol, Offset(-3.2f, -13.6f), Offset(-3.2f, -18.2f), strokeWidth = 2.0f, cap = StrokeCap.Round)
            drawLine(accentCol, Offset(3.2f, -13.6f), Offset(3.2f, -18.2f), strokeWidth = 2.0f, cap = StrokeCap.Round)
            drawLine(accentCol, Offset(-6.8f, -18.4f), Offset(6.8f, -18.4f), strokeWidth = 2.4f, cap = StrokeCap.Round)
        }
        "dsh" -> {
            drawLine(bodyBorder, Offset(0f, -13.5f), Offset(0f, -18.2f), strokeWidth = 1.9f, cap = StrokeCap.Round)
            val fin = Path().apply {
                moveTo(0f, -17.6f)
                quadraticTo(-2.6f, -18.6f, -5.0f, -21.4f)
                quadraticTo(-2.0f, -21.1f, 0f, -19.5f)
                quadraticTo(2.0f, -21.1f, 5.0f, -21.4f)
                quadraticTo(2.6f, -18.6f, 0f, -17.6f)
                close()
            }
            drawPath(fin, color = accentCol)
        }
        "opencode" -> {
            val left = Path().apply { moveTo(-5.6f, -13.5f); lineTo(-5.6f, -18.2f); lineTo(-2.6f, -18.2f) }
            val right = Path().apply { moveTo(5.6f, -13.5f); lineTo(5.6f, -18.2f); lineTo(2.6f, -18.2f) }
            drawPath(left, bodyBorder, style = Stroke(width = 1.7f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            drawPath(right, bodyBorder, style = Stroke(width = 1.7f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            if (!isOffline) drawCircle(accentCol.copy(alpha = 0.22f), radius = 3.5f, center = Offset(0f, -18.2f))
            drawRoundRect(accentCol, Offset(-1.9f, -20.1f), Size(3.8f, 3.8f), CornerRadius(1.0f, 1.0f))
        }
        "hermes" -> {
            drawLine(bodyBorder, Offset(0f, -13.5f), Offset(0f, -18.8f), strokeWidth = 1.8f, cap = StrokeCap.Round)
            val diamond = Path().apply {
                moveTo(0f, -21.6f); lineTo(2.4f, -18.8f); lineTo(0f, -16.4f); lineTo(-2.4f, -18.8f); close()
            }
            drawPath(diamond, color = accentCol)
        }
        "agy" -> {
            if (!isOffline) {
                drawRoundRect(accentCol.copy(alpha = 0.22f), Offset(-7.2f, -21.0f), Size(14.4f, 4.8f), CornerRadius(2.4f, 2.4f))
            }
            drawRoundRect(accentCol, Offset(-5.8f, -19.8f), Size(11.6f, 2.4f), CornerRadius(1.2f, 1.2f))
        }
        else -> {
            drawLine(bodyBorder, Offset(0f, -13.5f), Offset(0f, -19.5f), strokeWidth = 2.0f, cap = StrokeCap.Round)
            if (!isOffline) drawCircle(accentCol.copy(alpha = 0.22f), radius = 4.2f, center = Offset(0f, -19.5f))
            drawCircle(accentCol, radius = 2.3f, center = Offset(0f, -19.5f))
        }
    }
}

@Composable
internal fun OrbisBotModeSwitcher(
    mode: BotWorkspaceMode,
    needsYouCount: Int,
    runningCount: Int,
    onSelect: (BotWorkspaceMode) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val badgeCount = if (needsYouCount > 0) needsYouCount else runningCount
    val badgeColor = if (needsYouCount > 0) palette.warning else palette.success

    NeumorphSurface(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .testTag("orbis-bot-mode-switcher"),
        shape = RoundedCornerShape(14.dp),
        style = NeumorphStyle.Pressed,
        shadowScale = 0.35f,
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(4.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            listOf(
                BotWorkspaceMode.Briefing to L10n.tr("值班台"),
                BotWorkspaceMode.Chat to L10n.tr("对话"),
            ).forEach { (itemMode, label) ->
                val active = mode == itemMode
                NeumorphSurface(
                    modifier = Modifier
                        .weight(1f)
                        .height(36.dp)
                        .testTag(if (itemMode == BotWorkspaceMode.Briefing) "orbis-bot-mode-briefing" else "orbis-bot-mode-chat")
                        .semantics { selected = active },
                    shape = RoundedCornerShape(10.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = if (active) 0.45f else 0f,
                    onClick = { onSelect(itemMode) },
                ) {
                    Row(
                        modifier = Modifier.fillMaxSize(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            label,
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (active) palette.accent else palette.muted,
                            maxLines = 1,
                        )
                        if (itemMode == BotWorkspaceMode.Briefing && badgeCount > 0) {
                            Box(
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(badgeColor.copy(alpha = 0.18f))
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    badgeCount.toString(),
                                    style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                                    fontWeight = FontWeight.SemiBold,
                                    color = badgeColor,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotTopBar(
    state: RemoteState,
    runtime: RuntimeSummary?,
    modelLabel: String? = null,
    thinkingLevel: String? = null,
    isChatSyncing: Boolean = false,
    mode: BotWorkspaceMode? = null,
    onSelectMode: ((BotWorkspaceMode) -> Unit)? = null,
    onOpenModelConfig: (() -> Unit)? = null,
    onOpenBotSettings: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val snap = state.botSnapshot
    val agentKind = snap?.agentKind ?: runtime?.agentKind
    val effectiveStatus = when {
        snap?.enabled == false -> "offline"
        (snap?.needsYouCount ?: 0) > 0 || snap?.status == "needs_you" -> "needs_you"
        (snap?.runningCount ?: 0) > 0 || snap?.status == "running" || runtime?.status == "running" -> "running"
        else -> runtime?.status ?: snap?.status ?: "idle"
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(palette.material.base),
    ) {
        TopAppBar(
            colors = TopAppBarDefaults.topAppBarColors(
                containerColor = Color.Transparent,
                scrolledContainerColor = Color.Transparent,
            ),
            title = {
                Row(
                    modifier = Modifier
                        .testTag("orbis-bot-topbar-title")
                        .then(
                            if (runtime != null && onOpenModelConfig != null) {
                                Modifier.clickable(
                                    onClickLabel = if (runtime.agentKind == "opencode") L10n.tr("会话配置") else L10n.tr("模型与深度"),
                                    onClick = onOpenModelConfig,
                                )
                            } else {
                                Modifier.clickable(onClickLabel = L10n.tr("Bot 设置"), onClick = onOpenBotSettings)
                            },
                        ),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OrbisBotAvatarBadge(
                        status = effectiveStatus,
                        palette = palette,
                        size = 40.dp,
                        agentKind = agentKind,
                    )
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                snap?.name ?: "Orbis Bot",
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (!agentKind.isNullOrBlank()) {
                                Text(
                                    AgentCatalog.botDisplayName(agentKind),
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.Medium,
                                    color = palette.accent,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(6.dp))
                                        .background(palette.accentSoft)
                                        .padding(horizontal = 6.dp, vertical = 1.dp),
                                    maxLines = 1,
                                )
                            }
                        }
                        if (runtime != null && mode == BotWorkspaceMode.Chat) {
                            ChatRuntimeStatus(
                                status = runtime.presentationStatus,
                                title = runtime.presentationTitle,
                                isChatSyncing = isChatSyncing,
                                modelLabel = modelLabel,
                                thinkingLevel = thinkingLevel,
                                showStatusLabel = true,
                            )
                        } else {
                            Text(
                                botStatusSummary(snap),
                                style = MaterialTheme.typography.labelSmall,
                                color = if (snap?.status == "needs_you" || (snap?.needsYouCount ?: 0) > 0) palette.warning else palette.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            },
            actions = {
                NeumorphIconButton(
                    onClick = onOpenBotSettings,
                    icon = OrbisSymbols.Tune,
                    contentDescription = L10n.tr("Bot 设置"),
                    enabled = state.e2eReady,
                    size = 40.dp,
                    modifier = Modifier.testTag("orbis-bot-settings"),
                )
            },
        )

        if (mode != null && onSelectMode != null) {
            OrbisBotModeSwitcher(
                mode = mode,
                needsYouCount = snap?.needsYouCount ?: 0,
                runningCount = snap?.runningCount ?: 0,
                onSelect = onSelectMode,
            )
        }

        HorizontalDivider(thickness = 1.dp, color = palette.hairline)
    }
}

@Composable
internal fun OrbisBotTaskStrip(
    state: RemoteState,
    onOpenItem: (BotDispatchItemUi) -> Unit,
    onDismissItem: (String) -> Unit,
    onClearCompleted: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val snap = state.botSnapshot ?: return
    val items = snap.items
    if (items.isEmpty()) return

    val palette = LocalOrbisPalette.current
    var expanded by rememberSaveable { mutableStateOf(snap.needsYouCount > 0) }
    var lastNeedsYou by rememberSaveable { mutableIntStateOf(snap.needsYouCount) }
    LaunchedEffect(snap.needsYouCount) {
        if (snap.needsYouCount > lastNeedsYou && snap.needsYouCount > 0) {
            expanded = true
        }
        lastNeedsYou = snap.needsYouCount
    }

    val activeCount = items.count { it.status == "running" || it.status == "needs_you" }
    val finishedCount = items.count { it.status == "completed" || it.status == "failed" }
    val summaryText = when {
        snap.needsYouCount > 0 -> L10n.tr("{0} 个等待审批", snap.needsYouCount)
        activeCount > 0 -> L10n.tr("在途任务 {0} 项", activeCount)
        else -> L10n.tr("已完成 {0} 项", finishedCount)
    }
    val chevronRotation by animateFloatAsState(
        targetValue = if (expanded) 180f else 0f,
        animationSpec = androidx.compose.animation.core.tween(InteractionMotion.duration(InteractionMotion.Collapse)),
        label = "bot-task-strip-chevron",
    )
    val stripBorder = if (snap.needsYouCount > 0) palette.warning.copy(alpha = 0.42f) else palette.hairline

    NeumorphSurface(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .border(1.dp, stripBorder, RoundedCornerShape(14.dp))
            .testTag("orbis-bot-task-strip"),
        shape = RoundedCornerShape(14.dp),
        shadowScale = 0.35f,
    ) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 44.dp)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        role = Role.Button,
                        onClickLabel = if (expanded) L10n.tr("收起任务列表") else L10n.tr("展开任务列表"),
                    ) { expanded = !expanded }
                    .padding(horizontal = 12.dp, vertical = 6.dp)
                    .testTag("orbis-bot-task-strip-header"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OrbisBotStatusDot(
                    status = when {
                        snap.needsYouCount > 0 -> "needs_you"
                        activeCount > 0 -> "running"
                        items.any { it.status == "failed" } -> "failed"
                        else -> "completed"
                    },
                    palette = palette,
                )
                Text(
                    summaryText,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.labelLarge.copy(fontFeatureSettings = "tnum"),
                    fontWeight = FontWeight.Medium,
                    color = if (snap.needsYouCount > 0) palette.warning else palette.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (finishedCount > 0) {
                    Text(
                        L10n.tr("清理已完成"),
                        modifier = Modifier
                            .clickable(
                                enabled = state.e2eReady,
                                role = Role.Button,
                                onClick = onClearCompleted,
                            )
                            .padding(horizontal = 8.dp, vertical = 4.dp)
                            .testTag("orbis-bot-clear-completed"),
                        style = MaterialTheme.typography.labelMedium,
                        color = palette.accent,
                        maxLines = 1,
                    )
                }
                Icon(
                    OrbisSymbols.KeyboardArrowDown,
                    contentDescription = if (expanded) L10n.tr("收起任务列表") else L10n.tr("展开任务列表"),
                    tint = palette.muted,
                    modifier = Modifier.size(18.dp).rotate(chevronRotation),
                )
            }
            OrbisCollapse(expanded = expanded) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 220.dp)
                        .verticalScroll(rememberScrollState())
                        .padding(start = 8.dp, end = 8.dp, bottom = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    items.forEach { item ->
                        val canOpen = (!item.runtimeId.isNullOrBlank() && item.runtimeId in state.runtimes) || !item.sessionId.isNullOrBlank()
                        val statusText = when {
                            item.status == "needs_you" -> item.pendingPrompt ?: L10n.tr("等待审批")
                            item.status == "running" -> L10n.tr("运行中")
                            !item.summary.isNullOrBlank() -> item.summary
                            else -> AgentCatalog.botDisplayName(item.agentKind)
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = RemoteUi.TouchTarget)
                                .background(palette.material.lift, RoundedCornerShape(10.dp))
                                .then(
                                    if (canOpen) {
                                        Modifier.clickable(role = Role.Button) { onOpenItem(item) }
                                    } else {
                                        Modifier
                                    },
                                )
                                .padding(start = 10.dp, end = 4.dp, top = 6.dp, bottom = 6.dp)
                                .testTag("orbis-bot-item-${item.id}"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OrbisBotStatusDot(status = item.status, palette = palette)
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        item.title,
                                        modifier = Modifier.weight(1f),
                                        style = MaterialTheme.typography.labelLarge,
                                        color = palette.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        AgentCatalog.botDisplayName(item.agentKind),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = palette.muted,
                                        maxLines = 1,
                                    )
                                }
                                Text(
                                    statusText,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = when (item.status) {
                                        "needs_you" -> palette.warning
                                        "failed" -> palette.danger
                                        else -> palette.muted
                                    },
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            NeumorphIconButton(
                                onClick = { onDismissItem(item.id) },
                                icon = OrbisSymbols.Close,
                                contentDescription = L10n.tr("移除任务记录"),
                                enabled = state.e2eReady,
                                size = 28.dp,
                                modifier = Modifier.testTag("orbis-bot-dismiss-${item.id}"),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BotTelemetryChip(
    label: String,
    highlighted: Boolean = false,
    onClick: (() -> Unit)? = null,
) {
    val palette = LocalOrbisPalette.current
    val bg = if (highlighted) palette.accentSoft else palette.material.lift
    val fg = if (highlighted) palette.accent else palette.muted
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .background(bg)
            .border(1.dp, if (highlighted) palette.accent.copy(alpha = 0.28f) else palette.hairline, RoundedCornerShape(8.dp))
            .then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier)
            .padding(horizontal = 10.dp, vertical = 5.dp),
    ) {
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = if (highlighted) FontWeight.SemiBold else FontWeight.Medium,
            color = fg,
            maxLines = 1,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OrbisBotBriefingBody(
    state: RemoteState,
    snap: HostBotSnapshotUi?,
    waking: Boolean,
    onSendDirective: (String) -> Unit,
    onOpenWorkerItem: (BotDispatchItemUi) -> Unit,
    onDismissItem: (String) -> Unit,
    onClearCompleted: () -> Unit,
    onOpenMemorySheet: () -> Unit,
    onOpenChat: () -> Unit,
    onRetryWake: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val items = snap?.items.orEmpty()
    val needsYouItems = remember(items) { items.filter { it.status == "needs_you" } }
    val crewItems = remember(items) { items.filter { it.status != "needs_you" } }
    val finishedCount = remember(items) { items.count { it.status == "completed" || it.status == "failed" } }
    val memCount = remember(snap?.memory) { botMemoryLineCount(snap?.memory.orEmpty()) }
    val effectiveStatus = when {
        snap?.enabled == false -> "offline"
        (snap?.needsYouCount ?: 0) > 0 || snap?.status == "needs_you" -> "needs_you"
        waking || (snap?.runningCount ?: 0) > 0 || snap?.status == "running" -> "running"
        !state.botError.isNullOrBlank() -> "failed"
        else -> "idle"
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        // 1. Living Duty Status Card
        NeumorphSurface(
            modifier = Modifier
                .fillMaxWidth()
                .border(1.dp, palette.hairline, RoundedCornerShape(18.dp))
                .testTag("orbis-bot-duty-card"),
            shape = RoundedCornerShape(18.dp),
            shadowScale = 0.45f,
        ) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    OrbisBotAvatarBadge(
                        status = effectiveStatus,
                        palette = palette,
                        size = 56.dp,
                        agentKind = snap?.agentKind,
                    )
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                when {
                                    waking -> L10n.tr("正在唤醒总管…")
                                    !state.botError.isNullOrBlank() -> L10n.tr("连接异常")
                                    else -> botStatusSummary(snap)
                                },
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = when {
                                    !state.botError.isNullOrBlank() -> palette.danger
                                    effectiveStatus == "needs_you" -> palette.warning
                                    else -> palette.ink
                                },
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (waking) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(14.dp),
                                    strokeWidth = 2.dp,
                                    color = palette.accent,
                                )
                            }
                        }
                        Text(
                            state.botError?.takeIf(String::isNotBlank)
                                ?: L10n.tr("跨项目常驻总管 · 自动派发子 Agent 并跟进结果"),
                            style = MaterialTheme.typography.bodySmall,
                            color = if (!state.botError.isNullOrBlank()) palette.danger else palette.muted,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (!state.botError.isNullOrBlank()) {
                        NeumorphTextButton(
                            L10n.tr("重试"),
                            onRetryWake,
                            modifier = Modifier.testTag("orbis-bot-wake-retry"),
                            enabled = state.e2eReady && !state.botBusy,
                            filled = true,
                            dismissOnClick = false,
                        )
                    }
                }

                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    BotTelemetryChip(
                        label = botScheduleLabel(snap),
                        highlighted = snap?.lookAroundEnabled == true,
                    )
                    BotTelemetryChip(
                        label = if (snap?.allowApprovalDelegation == true) L10n.tr("低风险自动代批") else L10n.tr("全部交由我批"),
                    )
                    BotTelemetryChip(
                        label = if (memCount > 0) L10n.tr("记忆 · {0} 条", memCount) else L10n.tr("记忆与准则"),
                        highlighted = memCount > 0,
                        onClick = onOpenMemorySheet,
                    )
                }
            }
        }

        // 2. Needs You Decision Cards (high priority)
        if (needsYouItems.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    L10n.tr("待你拍板（{0}）", needsYouItems.size),
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.warning,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
                needsYouItems.forEach { item ->
                    val canOpen = (!item.runtimeId.isNullOrBlank() && item.runtimeId in state.runtimes) || !item.sessionId.isNullOrBlank()
                    NeumorphSurface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .border(1.dp, palette.warning.copy(alpha = 0.45f), RoundedCornerShape(16.dp))
                            .testTag("orbis-bot-item-${item.id}"),
                        shape = RoundedCornerShape(16.dp),
                        shadowScale = 0.4f,
                    ) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                AgentIcon(agentBrand(item.agentKind), Modifier.size(18.dp))
                                Text(
                                    item.title,
                                    modifier = Modifier.weight(1f),
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = palette.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    botShortRepoName(item.repoPath.ifBlank { item.cwd }),
                                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                    color = palette.muted,
                                    maxLines = 1,
                                )
                            }
                            Text(
                                item.pendingPrompt?.takeIf(String::isNotBlank) ?: L10n.tr("子任务需要你的确认才能继续。"),
                                style = MaterialTheme.typography.bodySmall,
                                color = palette.ink,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(palette.warning.copy(alpha = 0.10f))
                                    .padding(10.dp),
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                NeumorphTextButton(
                                    L10n.tr("忽略"),
                                    { onDismissItem(item.id) },
                                    enabled = state.e2eReady,
                                    dismissOnClick = false,
                                )
                                NeumorphTextButton(
                                    L10n.tr("立即处理"),
                                    { onOpenWorkerItem(item) },
                                    enabled = canOpen,
                                    filled = true,
                                    dismissOnClick = false,
                                )
                            }
                        }
                    }
                }
            }
        }

        // 3. Dispatched Crew / Active & Recent Workers
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    if (crewItems.isEmpty()) L10n.tr("快捷指令") else L10n.tr("派发子任务（{0}）", crewItems.size),
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.muted,
                    modifier = Modifier.weight(1f),
                )
                if (finishedCount > 0) {
                    Text(
                        L10n.tr("清理已完成"),
                        modifier = Modifier
                            .clickable(enabled = state.e2eReady, role = Role.Button, onClick = onClearCompleted)
                            .padding(horizontal = 8.dp, vertical = 4.dp)
                            .testTag("orbis-bot-clear-completed"),
                        style = MaterialTheme.typography.labelMedium,
                        color = palette.accent,
                    )
                }
            }

            if (crewItems.isEmpty()) {
                val quickPrompts = listOf(
                    L10n.tr("汇报当前所有项目进展"),
                    L10n.tr("检查待我确认的事项"),
                    L10n.tr("总结最近的工作改动"),
                )
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    quickPrompts.forEach { promptText ->
                        NeumorphSurface(
                            modifier = Modifier
                                .fillMaxWidth()
                                .border(1.dp, palette.hairline, RoundedCornerShape(14.dp)),
                            shape = RoundedCornerShape(14.dp),
                            shadowScale = 0.35f,
                            enabled = state.e2eReady && snap?.enabled != false,
                            onClick = { onSendDirective(promptText) },
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 13.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    promptText,
                                    style = MaterialTheme.typography.labelLarge,
                                    fontWeight = FontWeight.Medium,
                                    color = palette.ink,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    "→",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = palette.accent,
                                )
                            }
                        }
                    }
                    if (!snap?.sessionId.isNullOrBlank()) {
                        TextButton(
                            onClick = onOpenChat,
                            modifier = Modifier.align(Alignment.CenterHorizontally),
                        ) {
                            Text(L10n.tr("进入完整对话记录"), color = palette.accent)
                        }
                    }
                }
            } else {
                crewItems.forEach { item ->
                    val canOpen = (!item.runtimeId.isNullOrBlank() && item.runtimeId in state.runtimes) || !item.sessionId.isNullOrBlank()
                    val statusLabel = when (item.status) {
                        "running" -> L10n.tr("运行中")
                        "failed" -> L10n.tr("失败")
                        else -> L10n.tr("已完成")
                    }
                    val statusColor = when (item.status) {
                        "running" -> palette.success
                        "failed" -> palette.danger
                        else -> palette.muted
                    }
                    NeumorphSurface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .border(1.dp, palette.hairline, RoundedCornerShape(14.dp))
                            .testTag("orbis-bot-item-${item.id}"),
                        shape = RoundedCornerShape(14.dp),
                        shadowScale = 0.35f,
                        enabled = canOpen,
                        onClick = { if (canOpen) onOpenWorkerItem(item) },
                    ) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(start = 14.dp, end = 8.dp, top = 12.dp, bottom = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                AgentIcon(agentBrand(item.agentKind), Modifier.size(18.dp))
                                Text(
                                    item.title,
                                    modifier = Modifier.weight(1f),
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = palette.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    statusLabel,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = statusColor,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(8.dp))
                                        .background(statusColor.copy(alpha = 0.12f))
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                )
                                NeumorphIconButton(
                                    onClick = { onDismissItem(item.id) },
                                    icon = OrbisSymbols.Close,
                                    contentDescription = L10n.tr("移除任务记录"),
                                    enabled = state.e2eReady,
                                    size = 28.dp,
                                    modifier = Modifier.testTag("orbis-bot-dismiss-${item.id}"),
                                )
                            }
                            Text(
                                buildString {
                                    append(AgentCatalog.botDisplayName(item.agentKind))
                                    val repo = botShortRepoName(item.repoPath.ifBlank { item.cwd })
                                    if (repo.isNotBlank()) append(" · ").append(repo)
                                    if (!item.branch.isNullOrBlank()) append(" (").append(item.branch).append(")")
                                },
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                color = palette.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (!item.summary.isNullOrBlank()) {
                                Text(
                                    item.summary,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = palette.muted,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun OrbisBotMemoryPreviewSheet(
    snap: HostBotSnapshotUi?,
    onEditInSettings: () -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    OrbisBottomSheet(onDismissRequest = onDismiss, maxHeightFraction = 0.72f) {
        Column(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    L10n.tr("记忆与准则"),
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.ink,
                    modifier = Modifier.weight(1f),
                )
                NeumorphIconButton(onClick = onDismiss, icon = OrbisSymbols.Close, contentDescription = L10n.tr("关闭"), compact = true)
            }
            Column(
                Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(L10n.tr("行为准则 (SOUL.md)"), style = MaterialTheme.typography.labelLarge, color = palette.muted)
                    Text(
                        snap?.soul?.trim()?.ifEmpty { L10n.tr("尚未设置行为准则") } ?: L10n.tr("尚未设置行为准则"),
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.ink,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(palette.material.lift)
                            .padding(12.dp),
                    )
                }
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(L10n.tr("长期记忆 (MEMORY.md)"), style = MaterialTheme.typography.labelLarge, color = palette.muted)
                    Text(
                        snap?.memory?.trim()?.ifEmpty { L10n.tr("暂无长期记忆，对话后会自动整理沉淀") } ?: L10n.tr("暂无长期记忆"),
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.ink,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(palette.material.lift)
                            .padding(12.dp),
                    )
                }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                NeumorphTextButton(
                    L10n.tr("编辑准则"),
                    {
                        onDismiss()
                        onEditInSettings()
                    },
                    filled = true,
                    dismissOnClick = false,
                )
            }
        }
    }
}

@Composable
internal fun OrbisBotWorkspaceScreen(
    state: RemoteState,
    model: RemoteViewModel,
    activeBotRuntime: RuntimeSummary?,
    firstDraftSend: FirstDraftSend? = null,
    onFirstDraftSend: () -> Unit = {},
    onAbandonLaunch: (String) -> Unit = {},
    onOpenBotSettings: () -> Unit,
    @Suppress("UNUSED_PARAMETER") onOpenDownloads: () -> Unit,
    onOpenWorkerItem: (BotDispatchItemUi) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val snap = state.botSnapshot
    var autoWokenSessionKey by rememberSaveable(state.hostId) { mutableStateOf<String?>(null) }
    var workspaceMode by rememberSaveable(state.hostId) { mutableStateOf(BotWorkspaceMode.Briefing) }
    var directiveInput by rememberSaveable(state.hostId) { mutableStateOf("") }
    var memorySheetOpen by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(state.hostId, state.e2eReady, state.supportsHostBot, snap == null) {
        if (state.e2eReady && state.supportsHostBot && snap == null) {
            model.refreshHostBot()
        }
    }

    LaunchedEffect(state.hostId, state.e2eReady, snap?.sessionId, snap?.enabled, activeBotRuntime?.runtimeId, state.botBusy) {
        val (nextKey, shouldWake) = nextBotAutoWokenSessionKey(
            currentKey = autoWokenSessionKey,
            e2eReady = state.e2eReady,
            enabled = snap?.enabled == true,
            sessionId = snap?.sessionId,
            activeBotRuntimeId = activeBotRuntime?.runtimeId,
            botBusy = state.botBusy,
        )
        autoWokenSessionKey = nextKey
        if (shouldWake) {
            model.openHostBot(null)
        }
    }

    fun issueDirective(overrideText: String? = null) {
        val trimmed = (overrideText ?: directiveInput).trim()
        if (trimmed.isEmpty() || !state.e2eReady || state.botBusy) return
        if (overrideText == null) directiveInput = ""
        workspaceMode = BotWorkspaceMode.Chat
        if (activeBotRuntime != null && state.selectedRuntimeId == activeBotRuntime.runtimeId) {
            model.sendMessage(trimmed)
        } else {
            model.openHostBot(trimmed)
        }
    }

    if (workspaceMode == BotWorkspaceMode.Chat && activeBotRuntime != null && state.selectedRuntimeId == activeBotRuntime.runtimeId) {
        OrbisBotTheme(agentBrand(activeBotRuntime.agentKind ?: snap?.agentKind)) {
            ChatScreen(
                state = state,
                model = model,
                firstDraftSend = firstDraftSend,
                onFirstDraftSend = onFirstDraftSend,
                onAbandonLaunch = onAbandonLaunch,
                isBotMainChat = true,
                botWorkspaceMode = workspaceMode,
                onSelectBotWorkspaceMode = { workspaceMode = it },
                onOpenBotSettings = onOpenBotSettings,
                onOpenWorkerItem = onOpenWorkerItem,
            )
        }
        return
    }

    val autoWakePending = state.e2eReady && snap?.enabled == true && !snap.sessionId.isNullOrBlank() &&
        activeBotRuntime == null && state.botError == null && autoWokenSessionKey != snap.sessionId
    val waking = state.botBusy || autoWakePending
    val canSendDirective = state.e2eReady && !state.botBusy && directiveInput.isNotBlank() && snap?.enabled != false

    OrbisBotTheme(agentBrand(snap?.agentKind)) {
        Scaffold(
            modifier = Modifier.fillMaxSize().testTag("orbis-bot-workspace"),
            containerColor = palette.material.base,
            topBar = {
                OrbisBotTopBar(
                    state = state,
                    runtime = activeBotRuntime,
                    mode = workspaceMode,
                    onSelectMode = { workspaceMode = it },
                    onOpenBotSettings = onOpenBotSettings,
                )
            },
            bottomBar = {
                Surface(
                    modifier = Modifier.imePadding(),
                    color = MaterialTheme.colorScheme.surface,
                ) {
                    Column {
                        HorizontalDivider(thickness = 1.dp, color = palette.hairline)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .navigationBarsPadding()
                                .padding(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 12.dp),
                            verticalAlignment = Alignment.Bottom,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            NeumorphTextField(
                                value = directiveInput,
                                onValueChange = { directiveInput = it },
                                modifier = Modifier.weight(1f).testTag("orbis-bot-cold-input"),
                                placeholder = { Text(L10n.tr("向 {0} 下达指令或提问…", snap?.name ?: "Bot")) },
                                minLines = 1,
                                maxLines = 4,
                                enabled = state.e2eReady && !state.botBusy && snap?.enabled != false,
                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                                keyboardActions = KeyboardActions(onSend = { issueDirective() }),
                            )
                            NeumorphIconButton(
                                onClick = { issueDirective() },
                                icon = OrbisSymbols.ArrowUpward,
                                contentDescription = L10n.tr("发送"),
                                enabled = canSendDirective,
                                tint = if (canSendDirective) palette.accent else palette.faint,
                                modifier = Modifier.padding(bottom = 4.dp).testTag("orbis-bot-cold-send"),
                            )
                        }
                    }
                }
            },
        ) { innerPadding ->
            OrbisBotBriefingBody(
                state = state,
                snap = snap,
                waking = waking,
                onSendDirective = { issueDirective(it) },
                onOpenWorkerItem = onOpenWorkerItem,
                onDismissItem = { model.dismissHostBotItem(itemId = it) },
                onClearCompleted = { model.dismissHostBotItem(clearCompleted = true) },
                onOpenMemorySheet = { memorySheetOpen = true },
                onOpenChat = {
                    workspaceMode = BotWorkspaceMode.Chat
                    if (activeBotRuntime == null && state.e2eReady && !state.botBusy) {
                        model.openHostBot(null)
                    }
                },
                onRetryWake = { model.openHostBot(null) },
                modifier = Modifier.padding(innerPadding),
            )
        }
    }

    if (memorySheetOpen) {
        OrbisBotMemoryPreviewSheet(
            snap = snap,
            onEditInSettings = onOpenBotSettings,
            onDismiss = { memorySheetOpen = false },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotSettingsSheet(state: RemoteState, model: RemoteViewModel, onDismiss: () -> Unit) {
    val palette = LocalOrbisPalette.current
    val snap = state.botSnapshot
    var selectedAgent by rememberSaveable { mutableStateOf("") }
    var soulText by rememberSaveable { mutableStateOf("") }
    var loadedRevision by rememberSaveable { mutableIntStateOf(-1) }
    var pendingSaveFromRevision by rememberSaveable { mutableIntStateOf(-1) }
    var confirmResetOpen by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(state.hostId, state.e2eReady, state.supportsHostBot) {
        if (state.e2eReady && state.supportsHostBot && snap == null) model.refreshHostBot()
    }
    LaunchedEffect(snap?.revision) {
        if (snap != null) {
            if (pendingSaveFromRevision >= 0 && snap.revision > pendingSaveFromRevision) {
                pendingSaveFromRevision = -1
                onDismiss()
                return@LaunchedEffect
            }
            if (snap.revision != loadedRevision) {
                selectedAgent = snap.agentKind ?: snap.availableAgents.firstOrNull().orEmpty()
                soulText = snap.soul
                loadedRevision = snap.revision
            }
        }
    }
    if (confirmResetOpen) {
        AlertDialog(
            onDismissRequest = { confirmResetOpen = false },
            title = { Text(snap?.name ?: "Bot", fontWeight = FontWeight.SemiBold) },
            text = { Text(L10n.tr("将创建一个新的 Bot 对话。")) },
            confirmButton = {
                TextButton(
                    onClick = { confirmResetOpen = false; model.resetHostBotSession(); onDismiss() },
                    modifier = Modifier.testTag("orbis-bot-reset-confirm"),
                ) { Text(L10n.tr("开启新对话")) }
            },
            dismissButton = {
                TextButton(onClick = { confirmResetOpen = false }) { Text(L10n.tr("取消")) }
            },
        )
    }
    OrbisBottomSheet(onDismissRequest = onDismiss, maxHeightFraction = 0.78f) {
        Column(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 24.dp).testTag("orbis-bot-settings-sheet"),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(L10n.tr("Bot 设置"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold, color = palette.ink, modifier = Modifier.weight(1f))
                NeumorphIconButton(onClick = onDismiss, icon = OrbisSymbols.Close, contentDescription = L10n.tr("关闭"), compact = true)
            }
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                val agents = snap?.availableAgents.orEmpty()
                if (agents.size > 1) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(L10n.tr("驱动引擎"), style = MaterialTheme.typography.labelLarge, color = palette.muted)
                        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            agents.forEach { kind ->
                                val chosen = selectedAgent == kind
                                val brand = agentBrand(kind)
                                NeumorphSurface(
                                    Modifier.heightIn(min = RemoteUi.TouchTarget).testTag("orbis-bot-agent-$kind").semantics { selected = chosen },
                                    shape = RemoteUi.ControlShape, style = if (chosen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                    shadowScale = 0.45f, onClick = { selectedAgent = kind },
                                ) {
                                    Row(
                                        Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        AgentIcon(brand, Modifier.size(16.dp))
                                        Text(AgentCatalog.botDisplayName(kind), style = MaterialTheme.typography.labelLarge, fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal, color = if (chosen) palette.accent else palette.muted)
                                    }
                                }
                            }
                        }
                    }
                }
                NeumorphTextField(
                    soulText,
                    { soulText = it },
                    modifier = Modifier.testTag("orbis-bot-soul-input"),
                    label = { Text(L10n.tr("偏好与规则")) },
                    minLines = 3,
                    maxLines = 6,
                    enabled = state.e2eReady && !state.botBusy,
                )
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End)) {
                    NeumorphTextButton(
                        L10n.tr("开启新对话"),
                        { confirmResetOpen = true },
                        modifier = Modifier.testTag("orbis-bot-reset"),
                        enabled = state.e2eReady && !state.botBusy && snap != null,
                        dismissOnClick = false,
                    )
                    NeumorphTextButton(
                        L10n.tr("保存"),
                        {
                            snap?.let {
                                pendingSaveFromRevision = it.revision
                                model.configureHostBot(
                                    rev = it.revision,
                                    agent = selectedAgent.ifBlank { null },
                                    soul = soulText,
                                    mem = null,
                                )
                            }
                        },
                        modifier = Modifier.testTag("orbis-bot-save"),
                        enabled = state.e2eReady && !state.botBusy && snap != null,
                        filled = true,
                        dismissOnClick = false,
                    )
                }
            }
        }
    }
}
