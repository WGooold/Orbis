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
    if (snap == null) return L10n.tr("空闲")
    if (snap.needsYouCount > 0) return L10n.tr("{0} 个等待审批", snap.needsYouCount)
    if (snap.runningCount > 0) return L10n.tr("在途任务 {0} 项", snap.runningCount)
    if (snap.status == "running") return L10n.tr("运行中")
    return snap.agentKind?.takeIf(String::isNotBlank)?.let(AgentCatalog::botDisplayName) ?: L10n.tr("空闲")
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
            // Subtle shadow
            drawOval(
                color = if (dark) Color(0x55000000) else Color(0x222A3344),
                topLeft = Offset(13f, 41.4f),
                size = Size(22f, 3.2f),
            )

            withTransform({
                translate(24f, 27f + bobY * 1.6f)
                if (isOffline) rotate(-3f, pivot = Offset.Zero)
            }) {
                // 1. Persona headgear
                drawBotHeadgear(persona, accentCol, bodyBorder, isOffline)

                // 1b. Hermes shoulder wings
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

                // 2. Stubby boxy arms
                drawRoundRect(
                    color = armColor,
                    topLeft = Offset(-17.4f, 0f),
                    size = Size(4.2f, 8.6f),
                    cornerRadius = CornerRadius(1.8f, 1.8f),
                )
                drawRoundRect(
                    color = armColor,
                    topLeft = Offset(13.2f, 0f),
                    size = Size(4.2f, 8.6f),
                    cornerRadius = CornerRadius(1.8f, 1.8f),
                )

                // 3. Tiny boxy feet
                drawRoundRect(
                    color = armColor,
                    topLeft = Offset(-9.5f, 11.2f),
                    size = Size(6.2f, 3.6f),
                    cornerRadius = CornerRadius(1.2f, 1.2f),
                )
                drawRoundRect(
                    color = armColor,
                    topLeft = Offset(3.3f, 11.2f),
                    size = Size(6.2f, 3.6f),
                    cornerRadius = CornerRadius(1.2f, 1.2f),
                )

                // 4. Ceramic boxy chassis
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

                // Top bevel highlight
                drawLine(
                    color = if (dark) Color(0x22FFFFFF) else Color(0xD9FFFFFF),
                    start = Offset(-9.5f, -12.6f),
                    end = Offset(9.5f, -12.6f),
                    strokeWidth = 1.1f,
                    cap = StrokeCap.Round,
                )

                // 5. Recessed dark visor
                drawRoundRect(
                    color = screenBg,
                    topLeft = Offset(-10.6f, -9.6f),
                    size = Size(21.2f, 16.4f),
                    cornerRadius = CornerRadius(3.2f, 3.2f),
                )
                drawRoundRect(
                    color = screenBorder,
                    topLeft = Offset(-10.6f, -9.6f),
                    size = Size(21.2f, 16.4f),
                    cornerRadius = CornerRadius(3.2f, 3.2f),
                    style = Stroke(width = 1.0f),
                )

                // 5b. Codex brow bar / DSH side vents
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

                // 6. Deadpan expressive face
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
                    drawLine(
                        color = eyeCol,
                        start = Offset(-2.6f, 3.1f),
                        end = Offset(2.6f, 3.1f),
                        strokeWidth = 1.45f,
                        cap = StrokeCap.Round,
                    )
                }

                // Chin power LED tinted by persona/status
                drawCircle(
                    color = accentCol,
                    radius = 1.25f,
                    center = Offset(9.8f, 9.6f),
                )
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
            val left = Path().apply {
                moveTo(-5.6f, -13.5f); lineTo(-5.6f, -18.2f); lineTo(-2.6f, -18.2f)
            }
            val right = Path().apply {
                moveTo(5.6f, -13.5f); lineTo(5.6f, -18.2f); lineTo(2.6f, -18.2f)
            }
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotTopBar(
    state: RemoteState,
    runtime: RuntimeSummary?,
    modelLabel: String? = null,
    thinkingLevel: String? = null,
    isChatSyncing: Boolean = false,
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
                        if (runtime != null) {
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
    var coldInput by rememberSaveable(state.hostId) { mutableStateOf("") }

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

    if (activeBotRuntime != null && state.selectedRuntimeId == activeBotRuntime.runtimeId) {
        OrbisBotTheme(agentBrand(activeBotRuntime.agentKind ?: snap?.agentKind)) {
            ChatScreen(
                state = state,
                model = model,
                firstDraftSend = firstDraftSend,
                onFirstDraftSend = onFirstDraftSend,
                onAbandonLaunch = onAbandonLaunch,
                isBotMainChat = true,
                onOpenBotSettings = onOpenBotSettings,
                onOpenWorkerItem = onOpenWorkerItem,
            )
        }
        return
    }

    val autoWakePending = state.e2eReady && snap?.enabled == true && !snap.sessionId.isNullOrBlank() &&
        activeBotRuntime == null && state.botError == null && autoWokenSessionKey != snap.sessionId
    val waking = state.botBusy || autoWakePending
    val canSendCold = state.e2eReady && !state.botBusy && coldInput.isNotBlank() && snap?.enabled != false

    fun sendColdMessage(overrideText: String? = null) {
        val trimmed = (overrideText ?: coldInput).trim()
        if (trimmed.isEmpty() || !state.e2eReady || state.botBusy) return
        if (overrideText == null) coldInput = ""
        model.openHostBot(trimmed)
    }

    OrbisBotTheme(agentBrand(snap?.agentKind)) {
        Scaffold(
            modifier = Modifier.fillMaxSize().testTag("orbis-bot-workspace"),
            containerColor = palette.material.base,
            topBar = {
                Column {
                    OrbisBotTopBar(
                        state = state,
                        runtime = null,
                        onOpenBotSettings = onOpenBotSettings,
                    )
                    OrbisBotTaskStrip(
                        state = state,
                        onOpenItem = onOpenWorkerItem,
                        onDismissItem = { model.dismissHostBotItem(itemId = it) },
                        onClearCompleted = { model.dismissHostBotItem(clearCompleted = true) },
                    )
                }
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
                                value = coldInput,
                                onValueChange = { coldInput = it },
                                modifier = Modifier.weight(1f).testTag("orbis-bot-cold-input"),
                                placeholder = { Text(L10n.tr("向 {0} 交代任务或提问…", snap?.name ?: "Bot")) },
                                minLines = 1,
                                maxLines = 5,
                                enabled = state.e2eReady && !state.botBusy,
                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                                keyboardActions = KeyboardActions(onSend = { sendColdMessage() }),
                            )
                            NeumorphIconButton(
                                onClick = { sendColdMessage() },
                                icon = OrbisSymbols.ArrowUpward,
                                contentDescription = L10n.tr("发送"),
                                enabled = canSendCold,
                                tint = if (canSendCold) palette.accent else palette.faint,
                                modifier = Modifier.padding(bottom = 4.dp).testTag("orbis-bot-cold-send"),
                            )
                        }
                    }
                }
            },
        ) { innerPadding ->
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .padding(horizontal = 24.dp),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    if (waking) {
                        OrbisBotAvatarBadge(
                            status = "running",
                            palette = palette,
                            size = 68.dp,
                            agentKind = snap?.agentKind,
                        )
                        CircularProgressIndicator(
                            modifier = Modifier.size(22.dp),
                            strokeWidth = 2.5.dp,
                            color = palette.accent,
                        )
                        Text(
                            L10n.tr("正在唤醒 {0}…", snap?.name ?: "Bot"),
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.ink,
                            textAlign = TextAlign.Center,
                        )
                    } else if (!state.botError.isNullOrBlank()) {
                        OrbisBotAvatarBadge(
                            status = "failed",
                            palette = palette,
                            size = 68.dp,
                            agentKind = snap?.agentKind,
                        )
                        Text(
                            state.botError,
                            style = MaterialTheme.typography.bodyMedium,
                            color = palette.danger,
                            textAlign = TextAlign.Center,
                        )
                        NeumorphTextButton(
                            L10n.tr("重试"),
                            { model.openHostBot(null) },
                            modifier = Modifier.testTag("orbis-bot-wake-retry"),
                            enabled = state.e2eReady && !state.botBusy,
                            filled = true,
                            dismissOnClick = false,
                        )
                    } else {
                        OrbisBotAvatarBadge(
                            status = "idle",
                            palette = palette,
                            size = 72.dp,
                            agentKind = snap?.agentKind,
                        )
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                snap?.name ?: "Orbis Bot",
                                style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.ink,
                                textAlign = TextAlign.Center,
                            )
                            Text(
                                L10n.tr("常驻个人总管 · 跨项目记忆与任务调度"),
                                style = MaterialTheme.typography.bodySmall,
                                color = palette.muted,
                                textAlign = TextAlign.Center,
                            )
                        }
                        if (state.e2eReady && snap?.enabled != false) {
                            val quickPrompts = listOf(
                                L10n.tr("汇报当前所有项目进展"),
                                L10n.tr("检查待我确认的事项"),
                                L10n.tr("总结最近的工作改动"),
                            )
                            Column(
                                modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                quickPrompts.forEach { promptText ->
                                    NeumorphSurface(
                                        modifier = Modifier
                                            .fillMaxWidth(0.88f)
                                            .border(1.dp, palette.hairline, RoundedCornerShape(14.dp)),
                                        shape = RoundedCornerShape(14.dp),
                                        shadowScale = 0.35f,
                                        onClick = { sendColdMessage(promptText) },
                                    ) {
                                        Text(
                                            promptText,
                                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                                            style = MaterialTheme.typography.labelLarge,
                                            fontWeight = FontWeight.Medium,
                                            color = palette.ink,
                                            textAlign = TextAlign.Center,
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
