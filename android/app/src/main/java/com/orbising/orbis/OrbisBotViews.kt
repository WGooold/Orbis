package com.orbising.orbis

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.clearAndSetSemantics
import kotlinx.coroutines.launch
import android.animation.ValueAnimator
import android.graphics.ImageDecoder
import android.graphics.drawable.AnimatedImageDrawable
import android.os.Build
import android.widget.ImageView
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.viewinterop.AndroidView
import kotlin.math.absoluteValue
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.GridView
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerState
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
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
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ColorMatrix
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.orbising.orbis.NeumorphDialog as AlertDialog
import com.orbising.orbis.OrbisActionIcon as Icon

// CAPSULE-OPTICAL-01 (ADR-0070): concentric nested corner radius & Dynamic Island capsule optical compensation.
internal fun botConcentricRadius(outerRadius: Dp, inset: Dp, minRadius: Dp = 4.dp): Dp =
    maxOf(minRadius, (outerRadius.value - inset.value).roundToInt().dp)

internal fun botCapsuleIconPadding(height: Dp, glyphSize: Dp): Dp {
    val h = maxOf(16f, height.value)
    val d = glyphSize.value
    return if (d < 12f) maxOf(8, (h * 0.34f).roundToInt()).dp
    else maxOf(6, ((h - d) / 2f).roundToInt()).dp
}

internal fun botCapsuleTextPadding(height: Dp): Dp {
    val h = maxOf(16f, height.value)
    return maxOf(10, (h * 0.44f).roundToInt()).dp
}

internal fun botCapsuleOpticalShift(height: Dp, hasLeadingGlyph: Boolean, hasTrailingGlyph: Boolean): Dp {
    if (hasLeadingGlyph == hasTrailingGlyph) return 0.dp
    val shift = maxOf(1, (maxOf(16f, height.value) * 0.05f).roundToInt()).dp
    return if (hasLeadingGlyph) -shift else shift
}

@Composable
internal fun BotStatusCapsuleBadge(
    text: String,
    color: Color,
    background: Color,
    modifier: Modifier = Modifier,
) {
    val h = 22.dp
    val hPad = botCapsuleTextPadding(h)
    Box(
        modifier = modifier
            .heightIn(min = h)
            .clip(CircleShape)
            .background(background)
            .padding(horizontal = hPad, vertical = 2.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = color,
            maxLines = 1,
        )
    }
}

@Composable
internal fun BotCountCapsuleBadge(
    text: String,
    color: Color,
    background: Color,
    modifier: Modifier = Modifier,
    borderColor: Color = Color.Unspecified,
) {
    val h = 22.dp
    val isSingle = text.length <= 1
    val hPad = if (isSingle) 0.dp else botCapsuleTextPadding(h)
    Box(
        modifier = modifier
            .sizeIn(minWidth = h, minHeight = h)
            .clip(CircleShape)
            .background(background)
            .then(if (borderColor != Color.Unspecified) Modifier.border(1.dp, borderColor, CircleShape) else Modifier)
            .padding(horizontal = hPad),
        contentAlignment = Alignment.Center,
    ) {
        MotionText(
            text = text,
            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
            color = color,
            maxLines = 1,
        )
    }
}

@Composable
internal fun rememberOrbisBotAccent(): Color = LocalOrbisPalette.current.accent

@Composable
internal fun OrbisBotTheme(
    @Suppress("UNUSED_PARAMETER") brand: AgentBrand? = null,
    content: @Composable () -> Unit,
) {
    OrbisMaterialTheme(content = content)
}

internal fun botStatusSummary(snap: HostBotSnapshotUi?): String {
    if (snap == null) return L10n.tr("空闲")
    if (!snap.enabled) return L10n.tr("未启用")
    val board = snap.workbench
    if (board.personalCount > 0) return L10n.tr("待确认")
    if (board.runningCount > 0 || board.needsYouCount > 0) return L10n.tr("进行中")
    if (snap.status == "running") return L10n.tr("整理中")
    if (snap.engineKind == "orbis") {
        if (!snap.modelReady) return L10n.tr("等待配置模型")
    } else {
        snap.externalEngineUnavailableReason()?.let { return L10n.tr(it) }
    }
    return L10n.tr("空闲")
}

private fun dispatchPoolAgentLabel(kind: String): String = when (kind) {
    "claude" -> "Claude Code"
    "codex" -> "Codex"
    "codexDesktop" -> "Codex Desktop"
    "gemini" -> "Gemini CLI"
    "agy" -> "Antigravity"
    "agyDesktop" -> "Antigravity Desktop"
    "geminiWeb" -> "Gemini Web"
    "dsh" -> "DeepSeek"
    "dshDesktop" -> "DeepSeek Desktop"
    "pi" -> "Pi"
    "kimiCode" -> "Kimi Code"
    "kimiCodeDesktop" -> "Kimi Desktop"
    "opencode" -> "OpenCode"
    "hermes" -> "Hermes"
    "openclaw" -> "OpenClaw"
    "cursor" -> "Cursor"
    "qwen" -> "Qwen Code"
    else -> kind
}

private fun normalizeDispatchPoolConfig(
    cfg: BotDispatchPoolConfigUi?,
    agents: List<BotDispatchPoolCatalogAgentUi>,
): BotDispatchPoolConfigUi {
    val validKinds = agents.map { it.agentKind }.toSet()
    val baseEnabled = cfg?.enabledAgents ?: agents.filter { it.enabled }.map { it.agentKind }
    val enabled = agents.map { it.agentKind }.filter { it in baseEnabled && it in validKinds }
    val allowed = mutableMapOf<String, List<String>>()
    cfg?.allowedModels?.forEach { (k, list) ->
        if (k in validKinds) {
            val allIds = agents.firstOrNull { it.agentKind == k }?.models?.map { it.id }.orEmpty()
            if (allIds.isEmpty() || list.toSet() != allIds.toSet()) {
                allowed[k] = list
            }
        }
    }
    var dw = cfg?.defaultWorker
    if (dw != null) {
        if (dw.agentKind !in enabled) {
            dw = null
        } else {
            val allowList = allowed[dw.agentKind]
            if (dw.model != null && allowList != null && dw.model !in allowList) {
                dw = dw.copy(model = null)
            }
        }
    }
    return BotDispatchPoolConfigUi(
        enabledAgents = enabled,
        allowedModels = allowed.takeIf { it.isNotEmpty() },
        defaultWorker = dw,
    )
}

@Composable
private fun OrbisBotDispatchPoolSection(
    pool: BotDispatchPoolSnapshotUi,
    draft: BotDispatchPoolConfigUi?,
    expandedAgent: String,
    refreshing: Boolean,
    enabled: Boolean,
    onExpandChange: (String) -> Unit,
    onRefresh: () -> Unit,
    onDraftChange: (BotDispatchPoolConfigUi) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val norm = normalizeDispatchPoolConfig(draft, pool.agents)
    val enabledKinds = norm.enabledAgents.orEmpty()
    val loopMs = InteractionMotion.duration(InteractionMotion.Loop)
    val refreshAngle = if (refreshing && loopMs > 0 && cloudMotionEnabled()) {
        val spin = rememberInfiniteTransition(label = "dispatchPoolRefreshSpin")
        val deg by spin.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = loopMs, easing = androidx.compose.animation.core.LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "dispatchPoolRefreshDeg",
        )
        deg
    } else 0f
    val chipPad = botCapsuleTextPadding(34.dp)

    NeumorphSurface(
        modifier = Modifier.fillMaxWidth().testTag("orbis-bot-dispatch-pool"),
        shape = RoundedCornerShape(24.dp),
        shadowScale = 0.35f,
        contentPadding = 0.dp,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 12.dp)
                .animateContentSize(
                    animationSpec = tween(
                        durationMillis = InteractionMotion.duration(InteractionMotion.Collapse),
                        easing = InteractionMotion.ReplyEase,
                    ),
                ),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    L10n.tr("可调度 Agent 与模型"),
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.ink,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .size(40.dp)
                        .clip(CircleShape)
                        .clickable(enabled = enabled && !refreshing, onClick = onRefresh)
                        .testTag("orbis-bot-dispatch-pool-refresh"),
                    contentAlignment = Alignment.Center,
                ) {
                    androidx.compose.material3.Icon(
                        imageVector = OrbisSymbols.Refresh,
                        contentDescription = L10n.tr(if (refreshing) "正在读取模型…" else "刷新模型列表"),
                        tint = if (refreshing) palette.accent else palette.muted,
                        modifier = Modifier.size(18.dp).graphicsLayer { rotationZ = refreshAngle },
                    )
                }
                InlineInfoButton(
                    message = L10n.tr("勾选允许此 Bot 派工调度的编码 Agent 与模型；未启用的不会暴露给 Bot。跨任务选型偏好可在 MEMORY.md 中记录。"),
                    title = L10n.tr("可调度 Agent 与模型"),
                    tag = "orbis-bot-dispatch-pool-info",
                )
            }

            pool.agents.forEachIndexed { idx, agent ->
                if (idx > 0) {
                    Box(Modifier.fillMaxWidth().height(1.dp).background(palette.hairline.copy(alpha = 0.55f)))
                }
                val kind = agent.agentKind
                val agentOn = kind in enabledKinds
                val allowList = norm.allowedModels?.get(kind)
                val summary = when {
                    !agentOn -> L10n.tr("未启用调度")
                    allowList == null -> when {
                        agent.models.isEmpty() && refreshing -> L10n.tr("正在读取模型…")
                        agent.models.isNotEmpty() -> L10n.tr("全部模型 ({0})", "${agent.models.size}")
                        else -> L10n.tr("全部模型")
                    }
                    allowList.isEmpty() -> L10n.tr("未开放模型")
                    agent.models.isNotEmpty() -> L10n.tr("已选 {0}/{1} 个模型", "${allowList.size}", "${agent.models.size}")
                    else -> L10n.tr("已限定 {0} 个模型", "${allowList.size}")
                }
                val isExpanded = agentOn && expandedAgent == kind && agent.models.isNotEmpty()
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        val brand = knownAgentBrand(kind)
                        if (brand != null) {
                            AgentIcon(
                                brand = brand,
                                modifier = Modifier.size(18.dp),
                                description = null,
                                tintOverride = if (agentOn) null else palette.faint,
                            )
                        }
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                dispatchPoolAgentLabel(kind),
                                style = MaterialTheme.typography.titleSmall,
                                color = if (agentOn) palette.ink else palette.muted,
                            )
                            Text(
                                summary,
                                style = MaterialTheme.typography.labelMedium,
                                color = palette.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (agentOn && agent.models.isNotEmpty()) {
                            NeumorphSurface(
                                modifier = Modifier.height(34.dp),
                                shape = CircleShape,
                                style = if (isExpanded) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                shadowScale = if (isExpanded) 0.4f else 0.25f,
                                onClick = { onExpandChange(if (isExpanded) "" else kind) },
                                enabled = enabled,
                                contentPadding = 0.dp,
                            ) {
                                Box(
                                    modifier = Modifier.fillMaxHeight().padding(horizontal = chipPad),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        L10n.tr(if (isExpanded) "收起" else "模型"),
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = if (isExpanded) FontWeight.SemiBold else FontWeight.Medium,
                                        color = if (isExpanded) palette.accent else palette.muted,
                                    )
                                }
                            }
                        }
                        NeumorphSwitch(
                            checked = agentOn,
                            onCheckedChange = { nextOn ->
                                val nextEnabled = if (nextOn) (enabledKinds + kind).distinct() else enabledKinds.filter { it != kind }
                                if (!nextOn && expandedAgent == kind) onExpandChange("")
                                onDraftChange(norm.copy(enabledAgents = nextEnabled))
                            },
                            enabled = enabled,
                            modifier = Modifier.testTag("orbis-bot-pool-toggle-$kind"),
                        )
                    }
                    AnimatedVisibility(
                        visible = isExpanded,
                        enter = fadeIn(tween(InteractionMotion.duration(InteractionMotion.FadeIn), easing = InteractionMotion.ReplyEase)) +
                            expandVertically(tween(InteractionMotion.duration(InteractionMotion.Collapse), easing = InteractionMotion.ReplyEase)),
                        exit = fadeOut(tween(InteractionMotion.duration(InteractionMotion.FadeOut))) +
                            shrinkVertically(tween(InteractionMotion.duration(InteractionMotion.Exit))),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = 4.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (allowList != null) {
                                NeumorphSurface(
                                    modifier = Modifier.height(34.dp),
                                    shape = CircleShape,
                                    style = NeumorphStyle.Raised,
                                    shadowScale = 0.25f,
                                    onClick = {
                                        val nextMap = norm.allowedModels.orEmpty().toMutableMap().apply { remove(kind) }
                                        onDraftChange(norm.copy(allowedModels = nextMap.takeIf { it.isNotEmpty() }))
                                    },
                                    enabled = enabled,
                                    contentPadding = 0.dp,
                                ) {
                                    Box(
                                        modifier = Modifier.fillMaxHeight().padding(horizontal = chipPad),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(L10n.tr("全选"), style = MaterialTheme.typography.labelMedium, color = palette.muted)
                                    }
                                }
                            }
                            agent.models.forEach { m ->
                                val allowed = allowList == null || m.id in allowList
                                NeumorphSurface(
                                    modifier = Modifier.height(34.dp),
                                    shape = CircleShape,
                                    style = if (allowed) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                    shadowScale = if (allowed) 0.45f else 0.22f,
                                    onClick = {
                                        val allIds = agent.models.map { it.id }
                                        val cur = (allowList ?: allIds).toMutableList()
                                        if (m.id in cur) cur.remove(m.id) else cur.add(m.id)
                                        val nextMap = norm.allowedModels.orEmpty().toMutableMap()
                                        if (allIds.isNotEmpty() && cur.toSet() == allIds.toSet()) nextMap.remove(kind)
                                        else nextMap[kind] = cur
                                        onDraftChange(norm.copy(allowedModels = nextMap.takeIf { it.isNotEmpty() }))
                                    },
                                    enabled = enabled,
                                    contentPadding = 0.dp,
                                ) {
                                    Box(
                                        modifier = Modifier.fillMaxHeight().padding(horizontal = chipPad),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(
                                            m.label,
                                            style = MaterialTheme.typography.labelMedium,
                                            fontWeight = if (allowed) FontWeight.SemiBold else FontWeight.Medium,
                                            color = if (allowed) palette.accent else palette.muted,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            AnimatedVisibility(
                visible = enabledKinds.isNotEmpty(),
                enter = fadeIn(tween(InteractionMotion.duration(InteractionMotion.FadeIn), easing = InteractionMotion.ReplyEase)) +
                    expandVertically(tween(InteractionMotion.duration(InteractionMotion.Collapse), easing = InteractionMotion.ReplyEase)),
                exit = fadeOut(tween(InteractionMotion.duration(InteractionMotion.FadeOut))) +
                    shrinkVertically(tween(InteractionMotion.duration(InteractionMotion.Exit))),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.fillMaxWidth().height(1.dp).background(palette.hairline.copy(alpha = 0.55f)))
                    Text(L10n.tr("默认工人"), style = MaterialTheme.typography.labelLarge, color = palette.muted)
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = 2.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val curDefault = norm.defaultWorker?.agentKind.orEmpty()
                        listOf("" to L10n.tr("自动择优"))
                            .plus(enabledKinds.map { it to dispatchPoolAgentLabel(it) })
                            .forEach { (valKind, label) ->
                                val chosen = curDefault == valKind
                                NeumorphSurface(
                                    modifier = Modifier.height(34.dp),
                                    shape = CircleShape,
                                    style = if (chosen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                    shadowScale = if (chosen) 0.45f else 0.22f,
                                    onClick = {
                                        if (curDefault != valKind) {
                                            val nextDw = if (valKind.isEmpty()) null else BotDispatchDefaultWorkerUi(agentKind = valKind)
                                            onDraftChange(norm.copy(defaultWorker = nextDw))
                                        }
                                    },
                                    enabled = enabled,
                                    contentPadding = 0.dp,
                                ) {
                                    Box(
                                        modifier = Modifier.fillMaxHeight().padding(horizontal = chipPad),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(
                                            label,
                                            style = MaterialTheme.typography.labelMedium,
                                            fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Medium,
                                            color = if (chosen) palette.accent else palette.muted,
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

@Composable
internal fun OrbisBotEngineBadge(
    engineKind: String,
    modifier: Modifier = Modifier,
) {
    if (engineKind.isBlank() || engineKind == "orbis") return
    val palette = LocalOrbisPalette.current
    val brand = knownAgentBrand(engineKind)
    val tint = brand?.accent() ?: palette.muted
    val dark = LocalOrbisDarkTheme.current
    if (brand != null) {
        Box(
            modifier = modifier
                .size(20.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(tint.copy(alpha = if (dark) 0.18f else 0.11f))
                .testTag("orbis-bot-engine-badge-$engineKind"),
            contentAlignment = Alignment.Center,
        ) {
            AgentIcon(
                brand = brand,
                modifier = Modifier.size(13.dp),
                description = botEngineDisplayName(engineKind),
            )
        }
        return
    }
    Text(
        text = botEngineDisplayName(engineKind),
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.Medium,
        color = tint,
        maxLines = 1,
        softWrap = false,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier
            .clip(RoundedCornerShape(6.dp))
            .background(tint.copy(alpha = if (dark) 0.16f else 0.10f))
            .padding(horizontal = 6.dp, vertical = 1.dp)
            .testTag("orbis-bot-engine-badge-$engineKind"),
    )
}

@Composable
private fun OrbisBotEngineIconOption(
    option: BotEngineOptionUi,
    selected: Boolean,
    enabled: Boolean,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val available = option.ready
    val selectable = enabled && (available || selected)
    val brand = if (option.kind == "orbis") null else knownAgentBrand(option.kind)
    val iconAlpha = if (selected) (if (available) 1f else 0.6f) else (if (available) 0.4f else 0.25f)
    val accessibilityText = if (!available && !option.reason.isNullOrBlank()) {
        "${option.label}，${L10n.tr(option.reason)}"
    } else {
        option.label
    }
    Box(
        modifier = modifier
            .size(RemoteUi.TouchTarget)
            .testTag("orbis-bot-engine-${option.kind}")
            .orbisKeyboardFocus()
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                enabled = selectable,
                role = Role.RadioButton,
                onClick = { if (!selected) onSelect(option.kind) },
            )
            .semantics {
                this.selected = selected
                this.contentDescription = accessibilityText
            },
    ) {
        Box(
            modifier = Modifier
                .align(Alignment.Center)
                .size(36.dp),
            contentAlignment = Alignment.Center,
        ) {
            if (selected) AgentIconRecess(Modifier.fillMaxSize(), CircleShape)
            if (brand != null) {
                AgentIcon(
                    brand = brand,
                    modifier = Modifier
                        .size(20.dp)
                        .graphicsLayer { alpha = iconAlpha },
                    description = null,
                    tintOverride = if (selected && available) null else palette.faint,
                )
            } else {
                Icon(
                    OrbisSymbols.Bot,
                    contentDescription = null,
                    tint = if (selected && available) palette.accent else palette.faint,
                    modifier = Modifier
                        .size(20.dp)
                        .graphicsLayer { alpha = iconAlpha },
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun OrbisBotEnginePicker(
    options: List<BotEngineOptionUi>,
    selectedKind: String,
    enabled: Boolean = true,
    onSelect: (String) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val effectiveOptions = options.ifEmpty { DEFAULT_BOT_ENGINE_OPTIONS }
    val selectedOption = effectiveOptions.firstOrNull { it.kind == selectedKind }
    val selectedUnavailable = selectedOption != null && !selectedOption.ready
    val selectedLabel = selectedOption?.label ?: botEngineDisplayName(selectedKind)
    val selectedBrandColor = when {
        selectedUnavailable -> palette.muted
        selectedKind == "orbis" -> palette.accent
        else -> knownAgentBrand(selectedKind)?.accent() ?: palette.accent
    }
    val engineName: @Composable (Modifier) -> Unit = { mod ->
        Box(
            modifier = mod.heightIn(min = RemoteUi.TouchTarget),
            contentAlignment = Alignment.CenterEnd,
        ) {
            Text(
                text = selectedLabel,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = selectedBrandColor,
                textAlign = TextAlign.End,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("orbis-bot-engine-picker"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            L10n.tr("驱动底座"),
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
            color = palette.muted,
        )
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val inlineName = effectiveOptions.size <= 5 && maxWidth >= 324.dp
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    effectiveOptions.forEach { option ->
                        OrbisBotEngineIconOption(
                            option = option,
                            selected = option.kind == selectedKind,
                            enabled = enabled,
                            onSelect = onSelect,
                        )
                    }
                    if (inlineName) {
                        engineName(Modifier.weight(1f))
                    }
                }
                if (!inlineName) {
                    Text(
                        text = selectedLabel,
                        modifier = Modifier.fillMaxWidth(),
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = selectedBrandColor,
                        textAlign = TextAlign.End,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        if (selectedUnavailable && !selectedOption?.reason.isNullOrBlank()) {
            Text(
                text = L10n.tr(selectedOption!!.reason!!),
                style = MaterialTheme.typography.bodySmall,
                color = palette.muted,
            )
        }
    }
}

private fun botShortRepoName(path: String): String =
    path.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifBlank { path }


@Composable
internal fun OrbisBotCharacterAvatar(
    avatarId: String?,
    status: String = "idle",
    size: Dp = 40.dp,
    showStatusDot: Boolean = false,
    ringColor: Color = Color.Unspecified,
    selected: Boolean = false,
    animated: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val treatment = OrbisBotAvatarTreatment(LocalOrbisDarkTheme.current, size, status, selected)
    val resolvedRing = if (ringColor == Color.Unspecified) palette.material.base else ringColor
    val dotColor = when (status) {
        "needs_you" -> palette.warning
        "running" -> palette.success
        "failed" -> palette.danger
        else -> palette.faint
    }
    val shouldAnimate = animated && !treatment.offline && cloudMotionEnabled() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
    val context = LocalContext.current
    val rawRes = botAvatarAnimatedRawRes(avatarId)
    var animatedDrawable by remember(rawRes, shouldAnimate) { mutableStateOf<AnimatedImageDrawable?>(null) }

    LaunchedEffect(rawRes, shouldAnimate) {
        if (!shouldAnimate || Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            animatedDrawable = null
            return@LaunchedEffect
        }
        val decoded = withContext(Dispatchers.IO) {
            runCatching {
                val source = ImageDecoder.createSource(context.resources, rawRes)
                ImageDecoder.decodeDrawable(source) as? AnimatedImageDrawable
            }.getOrNull()
        }
        decoded?.repeatCount = AnimatedImageDrawable.REPEAT_INFINITE
        animatedDrawable = decoded
    }

    DisposableEffect(animatedDrawable) {
        val drawable = animatedDrawable
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            drawable?.start()
        }
        onDispose {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                drawable?.stop()
            }
        }
    }

    val avatarRadius = if (size >= 44.dp) 12.dp else 8.dp
    val avatarShape = RoundedCornerShape(avatarRadius)
    val borderModifier = when {
        selected -> Modifier.border(2.5.dp, palette.accent, avatarShape)
        treatment.outlineWidth > 0.dp -> Modifier.border(treatment.outlineWidth, palette.faint, avatarShape)
        else -> Modifier
    }
    val colorFilter = remember(treatment.saturation) {
        if (treatment.saturation < 1f) ColorFilter.colorMatrix(ColorMatrix().apply { setToSaturation(treatment.saturation) })
        else null
    }

    Box(
        modifier = modifier.size(size),
        contentAlignment = Alignment.Center,
    ) {
        val activeDrawable = animatedDrawable
        if (shouldAnimate && activeDrawable != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            AndroidView(
                factory = { ctx ->
                    ImageView(ctx).apply {
                        scaleType = ImageView.ScaleType.FIT_CENTER
                        adjustViewBounds = true
                    }
                },
                update = { view ->
                    if (view.drawable !== activeDrawable) {
                        view.setImageDrawable(activeDrawable)
                        activeDrawable.start()
                    }
                },
                modifier = Modifier.fillMaxSize().clip(avatarShape).then(borderModifier),
            )
        } else {
            // Keep the silhouette at full strength while toning down the artwork.
            Box(Modifier.fillMaxSize().clip(avatarShape).then(borderModifier)) {
                Image(
                    painter = painterResource(botAvatarDrawableRes(avatarId)),
                    contentDescription = null,
                    contentScale = ContentScale.Fit,
                    alpha = treatment.imageAlpha,
                    colorFilter = colorFilter,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
        if (showStatusDot && status != "idle") {
            val dotSize = maxOf(9.dp, size * 0.27f)
            Box(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .offset(x = 2.dp, y = 2.dp)
                    .size(dotSize)
                    .background(dotColor, CircleShape)
                    .border(2.dp, resolvedRing, CircleShape),
            )
        }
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
        if (status == "running") NeumorphStatusDot(dotColor, pulsing = true)
        else Canvas(Modifier.size(8.dp)) {
            if (hollow) {
                val stroke = OrbisIconLegibility.statusStroke.toPx()
                drawCircle(palette.controlOutline, radius = (size.minDimension - stroke) / 2, style = Stroke(stroke))
            } else drawCircle(color = dotColor)
        }
    }
}

/**
 * Global two-way workspace mode switcher (`Bot 模式` vs `普通模式`).
 * Reusable in both `DesignSettingsScreen` and `OrbisBotSettingsSheet`.
 */
@Composable
internal fun OrbisAppModeSwitcher(
    modifier: Modifier = Modifier,
    onModeChanged: ((OrbisAppMode) -> Unit)? = null,
) {
    val context = LocalContext.current
    LaunchedEffect(context) { OrbisAppModeState.ensureLoaded(context) }
    val currentMode = OrbisAppModeState.current
    val palette = LocalOrbisPalette.current

    Column(
        modifier = modifier.fillMaxWidth().testTag("orbis-app-mode-switcher"),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        listOf(
            Triple(
                OrbisAppMode.Bot,
                L10n.tr("Bot 模式"),
                L10n.tr("聚合工作台管理任务与会话跟踪，通知统一归口"),
            ),
            Triple(
                OrbisAppMode.Classic,
                L10n.tr("普通模式"),
                L10n.tr("显示电脑全部会话列表 按单个会话直连交互与通知"),
            ),
        ).forEach { (mode, title, subtitle) ->
            val selected = currentMode == mode
            NeumorphSurface(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = RemoteUi.TouchTarget)
                    .testTag("orbis-app-mode-${mode.rawValue}")
                    .semantics {
                        this.selected = selected
                        this.role = Role.RadioButton
                    },
                shape = RoundedCornerShape(16.dp),
                style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                shadowScale = 0.4f,
                onClick = {
                    OrbisAppModeState.select(context, mode)
                    onModeChanged?.invoke(mode)
                },
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                        AgentIconRecess(Modifier.fillMaxSize(), CircleShape)
                        if (selected) {
                            Box(Modifier.size(10.dp).background(palette.accent, CircleShape))
                        }
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(
                            title,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (selected) palette.accent else palette.ink,
                        )
                        Text(
                            subtitle,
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotProjectDirsSection(
    state: RemoteState,
    model: RemoteViewModel?,
    selectedDirs: List<String>,
    onSelectedDirsChange: (List<String>) -> Unit,
    isDefaultBot: Boolean = false,
    showSuggestions: Boolean = false,
    onFirstDirPicked: ((String) -> Unit)? = null,
) {
    val palette = LocalOrbisPalette.current
    var browserOpen by remember { mutableStateOf(false) }
    val candidates = remember(state.botSnapshot?.knownDirectories, state.botSnapshot?.deskDigest?.recentWorkspaces) {
        val raw = state.botSnapshot?.knownDirectories.orEmpty() +
            state.botSnapshot?.deskDigest?.recentWorkspaces.orEmpty().map { it.repoPath }
        val seen = LinkedHashSet<String>()
        raw.forEach {
            val trimmed = it.trim()
            if (trimmed.isNotEmpty()) seen.add(trimmed)
        }
        seen.toList()
    }
    val unselectedCandidates = remember(candidates, selectedDirs) {
        candidates.filter { it !in selectedDirs }
    }
    val applyDirs = { rawList: List<String> ->
        val wasEmpty = selectedDirs.isEmpty()
        val cleaned = rawList.map { it.trim() }.filter { it.isNotEmpty() }.distinct().take(16)
        onSelectedDirsChange(cleaned)
        if (wasEmpty && cleaned.isNotEmpty()) {
            onFirstDirPicked?.invoke(botPathBasename(cleaned.first()))
        }
    }
    val addDir = { rawDir: String ->
        val trimmed = rawDir.trim()
        if (trimmed.isNotEmpty() && trimmed !in selectedDirs && selectedDirs.size < 16) {
            val wasEmpty = selectedDirs.isEmpty()
            onSelectedDirsChange(selectedDirs + trimmed)
            if (wasEmpty) onFirstDirPicked?.invoke(botPathBasename(trimmed))
        }
    }

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                if (selectedDirs.isEmpty()) L10n.tr("负责目录")
                else L10n.tr("负责目录 ({0})", selectedDirs.size.toString()),
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
                color = palette.muted,
                modifier = Modifier.weight(1f),
            )
            if (model != null) {
                TextButton(
                    onClick = { browserOpen = true },
                    enabled = state.e2eReady,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    modifier = Modifier.heightIn(min = RemoteUi.TouchTarget).testTag("orbis-bot-browse-computer-dir"),
                ) {
                    Icon(OrbisSymbols.Add, contentDescription = null, tint = palette.accent, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(L10n.tr("添加目录"), style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold, color = palette.accent)
                }
            }
        }
        if (selectedDirs.isEmpty()) {
            Text(
                if (isDefaultBot) L10n.tr("全部工作区")
                else L10n.tr("尚未选择目录"),
                style = MaterialTheme.typography.bodySmall,
                color = palette.muted,
            )
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                selectedDirs.forEachIndexed { idx, dir ->
                    val base = botPathBasename(dir)
                    Surface(
                        shape = RemoteUi.ControlShape,
                        color = palette.material.lift,
                        border = BorderStroke(1.dp, palette.hairline),
                        modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).testTag("orbis-bot-selected-dir-$idx"),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(OrbisSymbols.FolderFill, contentDescription = null, tint = palette.accent, modifier = Modifier.size(16.dp))
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                MiddleEllipsizedText(base, style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.Medium), color = palette.ink)
                                MiddleEllipsizedText(dir, style = MaterialTheme.typography.labelSmall, color = palette.muted)
                            }
                            NeumorphIconButton(
                                onClick = { onSelectedDirsChange(selectedDirs.filterNot { it == dir }) },
                                icon = OrbisSymbols.Close,
                                contentDescription = L10n.tr("移除目录 {0}", base),
                                compact = true,
                                modifier = Modifier.testTag("orbis-bot-remove-dir-$idx"),
                            )
                        }
                    }
                }
            }
        }

        if (showSuggestions && unselectedCandidates.isNotEmpty()) {
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                unselectedCandidates.take(6).forEach { dir ->
                    val base = botPathBasename(dir)
                    val chipHeight = 36.dp
                    val iconPad = botCapsuleIconPadding(chipHeight, 14.dp)
                    val textPad = botCapsuleTextPadding(chipHeight)
                    val shiftX = botCapsuleOpticalShift(chipHeight, hasLeadingGlyph = true, hasTrailingGlyph = false)
                    Box(
                        modifier = Modifier
                            .heightIn(min = RemoteUi.TouchTarget)
                            .clickable(role = Role.Button) { addDir(dir) }
                            .testTag("orbis-bot-known-dir-$base"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Surface(
                            shape = CircleShape,
                            color = palette.material.lift,
                            border = BorderStroke(1.dp, palette.hairline),
                            modifier = Modifier.height(chipHeight),
                        ) {
                            Row(
                                modifier = Modifier
                                    .padding(start = iconPad, end = textPad)
                                    .offset(x = shiftX),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Icon(OrbisSymbols.Add, contentDescription = null, tint = palette.muted, modifier = Modifier.size(14.dp))
                                Text(base, style = MaterialTheme.typography.labelMedium, color = palette.ink, maxLines = 1)
                            }
                        }
                    }
                }
            }
        }
    }

    if (browserOpen && model != null) {
        val owner = state.hostId?.let(model::connectionFor)
        val initialDir = selectedDirs.lastOrNull() ?: candidates.firstOrNull()
        DownloadFileSheet(
            state = state,
            onDismiss = {
                browserOpen = false
                owner?.dismissBrowse(forDownload = true)
            },
            onBrowse = { owner?.browseDownloadDirectory(it) },
            onBrowseInto = { owner?.browseInto(it, forDownload = true) },
            onBrowseUp = { owner?.browseUp(forDownload = true) },
            onDownload = {},
            onOpen = {
                if (!initialDir.isNullOrBlank()) owner?.browseDownloadDirectory(initialDir)
                else owner?.openDownloadBrowser()
            },
            initialSelectedPaths = selectedDirs,
            onSelectPaths = { nextDirs -> applyDirs(nextDirs) },
            directoriesOnly = true,
        )
    }
}

internal fun botTopBarRuntimeTitle(runtime: RuntimeSummary, baseStatus: String): String =
    if (runtime.presentationStatus == "compacting") runtime.presentationTitle else baseStatus

/**
 * Resolves the top-bar model label and thinking badge in parity with iOS (`OrbisBotViews.swift`):
 * - Live runtime `sessionModel` (`liveModelLabel` / `liveThinkingLevel`) always wins when present.
 * - Snapshot `modelLabel` is shown only when the active engine/model is actually available
 *   (`modelReady` for `orbis`, no unavailability reason for external engines).
 * - Snapshot `thinkingLevel` is only a fallback for `orbis` when `modelReady == true` and a model label
 *   is present (never exposing dummy `"off"` on unconfigured Orbis Bots or standby `"off"`/`"medium"`
 *   placeholders on external engines like Codex/Claude/AGY/Pi).
 */
internal fun resolveBotTopBarModelAndThinking(
    snap: HostBotSnapshotUi?,
    liveModelLabel: String?,
    liveThinkingLevel: String?,
): Pair<String?, String?> {
    val modelAvailable = snap?.let {
        if (it.engineKind == "orbis") it.modelReady else it.externalEngineUnavailableReason() == null
    } ?: true
    val resolvedModel = liveModelLabel ?: snap?.modelLabel?.takeIf { modelAvailable }
    val resolvedThinking = liveThinkingLevel
        ?: snap?.thinkingLevel?.takeIf {
            snap.engineKind == "orbis" && snap.modelReady && !resolvedModel.isNullOrBlank()
        }
    return resolvedModel to resolvedThinking
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotTopBar(
    state: RemoteState,
    runtime: RuntimeSummary?,
    model: RemoteViewModel? = null,
    modelLabel: String? = null,
    thinkingLevel: String? = null,
    isChatSyncing: Boolean = false,
    chipScrollState: androidx.compose.foundation.ScrollState? = null,
    sessionMenuItems: @Composable ColumnScope.(dismiss: () -> Unit) -> Unit = {},
    onOpenModelConfig: (() -> Unit)? = null,
    onOpenBotSettings: () -> Unit,
    onOpenWorkbench: () -> Unit,
    onOpenRemoteDesktop: (() -> Unit)? = null,
    onToggleSharedWorkspace: (() -> Unit)? = null,
    sharedWorkspaceOpen: Boolean = false,
    sharedWorkspaceUnread: Boolean = false,
    onSelectBot: ((String) -> Unit)? = null,
    onCreateBot: ((String?, String?, List<String>, String?) -> Unit)? = null,
    onOpenDrawer: (() -> Unit)? = null,
    showDrawerButton: Boolean = false,
) {
    val palette = LocalOrbisPalette.current
    val snap = state.botSnapshot
    val board = remember(snap?.items, snap?.collabGroups, snap?.allowApprovalDelegation) { snap?.workbench }
    val personal = (board?.personalCount ?: 0) > 0
    val count = board?.hintCount ?: 0
    val effectiveStatus = when {
        personal -> "needs_you"
        (board?.runningCount ?: 0) > 0 || (snap?.enabled != false && (snap?.status == "running" || runtime?.status == "running")) -> "running"
        snap?.enabled == false -> "offline"
        else -> runtime?.status ?: snap?.status?.takeUnless { it == "needs_you" } ?: "idle"
    }
    val (resolvedModel, resolvedThinking) = resolveBotTopBarModelAndThinking(
        snap = snap,
        liveModelLabel = modelLabel,
        liveThinkingLevel = thinkingLevel,
    )
    val useInlineSwitcher = onOpenDrawer == null
    val canSwitchBots = useInlineSwitcher && snap != null && onSelectBot != null && (snap.bots.isNotEmpty() || onCreateBot != null)
    val otherBotNeedsAttention = snap?.bots?.any { it.id != snap.botId && it.needsYouCount > 0 } == true
    val normalRunningCount = remember(state.runtimes, snap) {
        state.runtimes.values.count { !isBotOwnedRuntime(it, snap) && it.status == "running" }
    }
    val drawerWarningBadge = otherBotNeedsAttention || AppUpdateController.availableUpdate != null
    val drawerActiveBadge = !drawerWarningBadge && normalRunningCount > 0
    var switcherOpen by remember { mutableStateOf(false) }
    var createDialogOpen by remember { mutableStateOf(false) }
    var actionsMenuOpen by remember { mutableStateOf(false) }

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
            navigationIcon = {
                if (showDrawerButton && onOpenDrawer != null) {
                    Box(modifier = Modifier.padding(start = 6.dp)) {
                        NeumorphIconButton(
                            onClick = onOpenDrawer,
                            icon = OrbisSymbols.Menu,
                            contentDescription = L10n.tr("打开菜单"),
                            size = 40.dp,
                            modifier = Modifier.testTag("orbis-bot-drawer-btn"),
                        )
                        if (drawerWarningBadge || drawerActiveBadge) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(top = 6.dp, end = 6.dp)
                                    .size(8.dp)
                                    .background(if (drawerWarningBadge) palette.warning else palette.accent, CircleShape)
                                    .border(1.5.dp, palette.material.base, CircleShape),
                            )
                        }
                    }
                }
            },
            title = {
                Row(
                    modifier = Modifier.heightIn(min = RemoteUi.TouchTarget),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        modifier = Modifier.size(if (canSwitchBots) 44.dp else 36.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (canSwitchBots) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .size(40.dp)
                                    .testTag("orbis-bot-switcher-btn"),
                                shape = RemoteUi.ControlShape,
                                shadowScale = 0.42f,
                                enabled = state.e2eReady,
                                onClick = { switcherOpen = true },
                            ) {
                                Box(
                                    modifier = Modifier.fillMaxSize(),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    OrbisBotCharacterAvatar(
                                        avatarId = snap?.avatarId,
                                        status = effectiveStatus,
                                        size = 32.dp,
                                        showStatusDot = false,
                                        ringColor = palette.material.lift,
                                    )
                                }
                            }
                            if (otherBotNeedsAttention) {
                                Box(
                                    modifier = Modifier
                                        .align(Alignment.TopEnd)
                                        .size(8.dp)
                                        .background(palette.warning, CircleShape)
                                        .border(1.5.dp, palette.material.base, CircleShape),
                                )
                            }
                        } else {
                            OrbisBotCharacterAvatar(
                                avatarId = snap?.avatarId,
                                status = effectiveStatus,
                                size = 34.dp,
                                showStatusDot = false,
                                ringColor = palette.material.base,
                            )
                        }
                    }
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = RemoteUi.TouchTarget)
                            .clip(RoundedCornerShape(12.dp))
                            .testTag("orbis-bot-topbar-title")
                            .then(
                                if (runtime != null && onOpenModelConfig != null) {
                                    Modifier.clickable(
                                        onClickLabel = L10n.tr("模型与深度"),
                                        onClick = onOpenModelConfig,
                                    )
                                } else {
                                    Modifier
                                },
                            )
                            .padding(horizontal = 2.dp, vertical = 2.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
                    ) {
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
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            if (snap != null && snap.engineKind != "orbis") {
                                OrbisBotEngineBadge(engineKind = snap.engineKind)
                            }
                        }
                        val scope = formatBotProjectScope(snap?.projectDirs.orEmpty())?.takeIf { it.isNotEmpty() }
                        val baseStatus = when {
                            scope != null && !resolvedModel.isNullOrBlank() -> scope
                            scope != null -> "$scope  ${botStatusSummary(snap)}"
                            else -> botStatusSummary(snap)
                        }
                        if (runtime != null) {
                            ChatRuntimeStatus(
                                status = runtime.presentationStatus,
                                title = botTopBarRuntimeTitle(runtime, baseStatus),
                                isChatSyncing = isChatSyncing,
                                modelLabel = resolvedModel,
                                thinkingLevel = resolvedThinking,
                                showStatusLabel = true,
                            )
                        } else {
                            val engineWarning = snap != null && (
                                snap.externalEngineUnavailableReason() != null ||
                                    (snap.engineKind == "orbis" && !snap.modelReady)
                                )
                            Text(
                                buildString {
                                    append(baseStatus)
                                    if (!resolvedModel.isNullOrBlank()) append("  ").append(resolvedModel)
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = if (effectiveStatus == "needs_you" || engineWarning) palette.warning else palette.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            },
            actions = {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(end = 8.dp),
                ) {
                    if (state.canOpenRemoteDesktop && onOpenRemoteDesktop != null) {
                        val topFocusManager = androidx.compose.ui.platform.LocalFocusManager.current
                        NeumorphIconButton(
                            onClick = {
                                topFocusManager.clearFocus()
                                onOpenRemoteDesktop()
                            },
                            icon = OrbisSymbols.RemoteDesktop,
                            contentDescription = L10n.tr("远程桌面"),
                            size = 40.dp,
                            modifier = Modifier.testTag("orbis-bot-remote-desktop"),
                        )
                    }
                    val hint = when {
                        personal -> L10n.tr("工作台 {0} 项待确认", count)
                        count > 0 -> L10n.tr("工作台 任务 {0} 项", count)
                        else -> L10n.tr("打开工作台")
                    }
                    Box {
                        val activeTint = if (personal) palette.warning else if (count > 0) palette.accent else null
                        NeumorphIconButton(
                            onClick = onOpenWorkbench,
                            icon = Icons.Rounded.GridView,
                            contentDescription = hint,
                            tint = activeTint,
                            size = 40.dp,
                            modifier = Modifier.testTag("orbis-bot-workbench-entry"),
                        )
                        androidx.compose.animation.AnimatedVisibility(
                            visible = count > 0,
                            enter = fadeIn(tween(InteractionMotion.duration(InteractionMotion.State), easing = InteractionMotion.ReplyEase)) +
                                scaleIn(tween(InteractionMotion.duration(InteractionMotion.State), easing = InteractionMotion.ReplyEase), initialScale = 0.72f),
                            exit = fadeOut(tween(InteractionMotion.duration(InteractionMotion.Exit))) +
                                scaleOut(tween(InteractionMotion.duration(InteractionMotion.Exit)), targetScale = 0.72f),
                            modifier = Modifier.align(Alignment.TopEnd).offset(x = 2.dp, y = (-3).dp),
                        ) {
                            val tint = if (personal) palette.warning else palette.accent
                            val badgeText = if (count > 99) "99+" else count.toString()
                            val badgeHeight = 20.dp
                            val hPad = if (badgeText.length <= 1) 0.dp else botCapsuleTextPadding(badgeHeight)
                            Box(
                                modifier = Modifier
                                    .clearAndSetSemantics {}
                                    .sizeIn(minWidth = badgeHeight, minHeight = badgeHeight)
                                    .clip(CircleShape)
                                    .background(palette.material.lift)
                                    .background(tint.copy(alpha = 0.14f))
                                    .border(1.dp, palette.material.base, CircleShape)
                                    .padding(horizontal = hPad),
                                contentAlignment = Alignment.Center,
                            ) {
                                MotionText(
                                    text = badgeText,
                                    color = tint,
                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                    Box {
                        NeumorphIconButton(
                            onClick = { actionsMenuOpen = true },
                            icon = Icons.Rounded.MoreVert,
                            contentDescription = L10n.tr("更多操作"),
                            tint = if (sharedWorkspaceOpen) palette.accent else null,
                            size = 40.dp,
                            modifier = Modifier.testTag("bot-session-actions"),
                        )
                        if (sharedWorkspaceUnread && !sharedWorkspaceOpen) {
                            Box(
                                Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(top = 6.dp, end = 6.dp)
                                    .size(8.dp)
                                    .background(palette.accent, CircleShape)
                                    .border(1.5.dp, palette.material.base, CircleShape),
                            )
                        }
                        NeumorphMenu(
                            expanded = actionsMenuOpen,
                            onDismissRequest = { actionsMenuOpen = false },
                        ) {
                            NeumorphMenuItem(
                                text = { Text(L10n.tr("Bot 设置"), color = palette.ink, fontWeight = FontWeight.Medium) },
                                enabled = state.e2eReady,
                                onClick = {
                                    actionsMenuOpen = false
                                    onOpenBotSettings()
                                },
                                leadingIcon = {
                                    Icon(OrbisSymbols.Settings, contentDescription = null, tint = palette.muted, modifier = Modifier.size(18.dp))
                                },
                                modifier = Modifier.testTag("orbis-bot-settings"),
                            )
                            if (state.supportsSharedWorkspace && onToggleSharedWorkspace != null) {
                                NeumorphMenuItem(
                                    text = {
                                        Text(
                                            L10n.tr("工作区"),
                                            color = if (sharedWorkspaceOpen) palette.accent else palette.ink,
                                            fontWeight = if (sharedWorkspaceOpen) FontWeight.SemiBold else FontWeight.Medium,
                                        )
                                    },
                                    enabled = state.e2eReady,
                                    onClick = {
                                        actionsMenuOpen = false
                                        onToggleSharedWorkspace()
                                    },
                                    leadingIcon = {
                                        Icon(
                                            if (sharedWorkspaceOpen) OrbisSymbols.FolderFill else OrbisSymbols.Folder,
                                            contentDescription = null,
                                            tint = if (sharedWorkspaceOpen) palette.accent else palette.muted,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    },
                                    trailingIcon = if (sharedWorkspaceOpen) {
                                        { Icon(OrbisSymbols.Check, contentDescription = null, tint = palette.accent, modifier = Modifier.size(16.dp)) }
                                    } else if (sharedWorkspaceUnread) {
                                        { Box(Modifier.size(8.dp).background(palette.accent, CircleShape)) }
                                    } else null,
                                    modifier = Modifier.testTag("orbis-bot-workspace-btn"),
                                )
                            }
                            if (state.canOpenRemoteDesktop && onOpenRemoteDesktop != null) {
                                val menuFocusManager = androidx.compose.ui.platform.LocalFocusManager.current
                                NeumorphMenuItem(
                                    text = { Text(L10n.tr("远程桌面"), color = palette.ink, fontWeight = FontWeight.Medium) },
                                    enabled = true,
                                    onClick = {
                                        actionsMenuOpen = false
                                        menuFocusManager.clearFocus()
                                        onOpenRemoteDesktop()
                                    },
                                    leadingIcon = {
                                        Icon(OrbisSymbols.RemoteDesktop, contentDescription = null, tint = palette.muted, modifier = Modifier.size(18.dp))
                                    },
                                    modifier = Modifier.testTag("orbis-bot-remote-desktop-menu"),
                                )
                            }
                            sessionMenuItems { actionsMenuOpen = false }
                        }
                    }
                }
            },
        )
        if (switcherOpen && snap != null && onSelectBot != null) {
            OrbisBottomSheet(onDismissRequest = { switcherOpen = false }, maxHeightFraction = 0.72f) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 16.dp, end = 16.dp, bottom = 24.dp)
                        .testTag("orbis-bot-switcher-sheet"),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            L10n.tr("切换 Bot"),
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.ink,
                            modifier = Modifier.weight(1f),
                        )
                        if (onCreateBot != null) {
                            NeumorphTextButton(
                                L10n.tr("新建"),
                                {
                                    switcherOpen = false
                                    createDialogOpen = true
                                },
                                modifier = Modifier.testTag("orbis-bot-create-btn"),
                                enabled = state.e2eReady && !state.botBusy,
                                dismissOnClick = false,
                            )
                        }
                    }
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f, fill = false)
                            .verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        snap.bots.forEach { item ->
                            val selected = item.id == snap.botId
                            val pending = if (selected && board != null) board.needsYouCount else item.needsYouCount
                            val running = if (selected && board != null) board.runningCount else item.runningCount
                            val itemSt = if (pending > 0) "needs_you" else if (running > 0 || (item.enabled && item.status == "running")) "running" else if (!item.enabled) "offline" else "idle"
                            val itemScope = formatBotProjectScope(item.projectDirs)
                            val itemSummary = when {
                                pending > 0 -> L10n.tr("{0} 项待确认", pending)
                                running > 0 -> L10n.tr("{0} 项进行中", running)
                                !item.enabled -> L10n.tr("已停用")
                                !itemScope.isNullOrBlank() -> itemScope
                                !item.specialty.isNullOrBlank() -> item.specialty
                                item.status == "running" -> L10n.tr("处理中")
                                else -> L10n.tr("空闲")
                            }
                            NeumorphSurface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 58.dp)
                                    .testTag("orbis-bot-chip-${item.id}"),
                                shape = RoundedCornerShape(16.dp),
                                style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                shadowScale = if (selected) 0.45f else 0.32f,
                                onClick = {
                                    switcherOpen = false
                                    if (!selected) onSelectBot(item.id)
                                },
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    OrbisBotCharacterAvatar(
                                        avatarId = item.avatarId,
                                        status = itemSt,
                                        size = 40.dp,
                                        showStatusDot = true,
                                        ringColor = palette.material.base,
                                    )
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(2.dp),
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Text(
                                                item.name,
                                                style = MaterialTheme.typography.titleSmall,
                                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                                color = if (selected) palette.accent else palette.ink,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f, fill = false),
                                            )
                                            if (item.engineKind != "orbis") {
                                                OrbisBotEngineBadge(engineKind = item.engineKind)
                                            }
                                        }
                                        Text(
                                            itemSummary,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = if (pending > 0) palette.warning else palette.muted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    if (pending > 0) {
                                        Surface(shape = CircleShape, color = palette.warning) {
                                            Text(
                                                pending.toString(),
                                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                                style = MaterialTheme.typography.labelSmall,
                                                color = Color.White,
                                            )
                                        }
                                    }
                                    if (selected) {
                                        Icon(
                                            OrbisSymbols.Check,
                                            contentDescription = L10n.tr("当前选中"),
                                            tint = palette.accent,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if (createDialogOpen && onCreateBot != null) {
            OrbisBotCreateDialog(
                state = state,
                model = model,
                connected = state.e2eReady,
                onDismiss = { createDialogOpen = false },
                onCreateBot = { name, avatar, dirs, engine ->
                    if (!state.e2eReady || state.botBusy) return@OrbisBotCreateDialog
                    onCreateBot(name, avatar, dirs, engine)
                    createDialogOpen = false
                },
            )
        }
        HorizontalDivider(thickness = 1.dp, color = palette.hairline)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotCreateDialog(
    state: RemoteState,
    model: RemoteViewModel?,
    onDismiss: () -> Unit,
    onCreateBot: (String?, String?, List<String>, String?) -> Unit,
    connected: Boolean = state.e2eReady,
) {
    val palette = LocalOrbisPalette.current
    var newName by remember { mutableStateOf("") }
    var selectedEngineKind by remember { mutableStateOf("orbis") }
    var selectedAvatar by remember { mutableStateOf("rocket") }
    var selectedProjectDirs by remember { mutableStateOf(emptyList<String>()) }
    val engineOptions = state.botSnapshot.resolvedAvailableEngines()
    OrbisBottomSheet(onDismissRequest = onDismiss, maxHeightFraction = 0.86f) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 16.dp, bottom = 20.dp)
                .navigationBarsPadding()
                .testTag("orbis-bot-create-dialog"),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                OrbisBotCharacterAvatar(avatarId = selectedAvatar, size = 44.dp, animated = true)
                Text(
                    newName.trim().ifEmpty { L10n.tr("新建项目 Bot") },
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                NeumorphIconButton(
                    onClick = onDismiss,
                    icon = OrbisSymbols.Close,
                    contentDescription = L10n.tr("关闭"),
                    compact = true,
                )
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                OrbisBotProjectDirsSection(
                    state = state,
                    model = model,
                    selectedDirs = selectedProjectDirs,
                    onSelectedDirsChange = { selectedProjectDirs = it },
                    isDefaultBot = false,
                    showSuggestions = true,
                    onFirstDirPicked = { folderName ->
                        if (newName.isBlank()) newName = folderName
                    },
                )
                NeumorphTextField(
                    value = newName,
                    onValueChange = { newName = it },
                    label = { Text(L10n.tr("项目名称")) },
                    placeholder = { Text(L10n.tr("默认使用首个目录名")) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth().testTag("orbis-bot-create-name"),
                )
                OrbisBotEnginePicker(
                    options = engineOptions,
                    selectedKind = selectedEngineKind,
                    enabled = connected && !state.botBusy,
                    onSelect = { selectedEngineKind = it },
                )
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(L10n.tr("头像"), style = MaterialTheme.typography.labelLarge, color = palette.muted)
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        ORBIS_BOT_AVATAR_CATALOG.chunked(4).forEach { row ->
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                row.forEach { (id, label) ->
                                    val chosen = selectedAvatar == id
                                    Column(
                                        modifier = Modifier
                                            .weight(1f)
                                            .clip(RemoteUi.ControlShape)
                                            .clickable { selectedAvatar = id }
                                            .padding(vertical = 6.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(5.dp),
                                    ) {
                                        OrbisBotCharacterAvatar(avatarId = id, size = 44.dp, selected = chosen, animated = chosen)
                                        Text(
                                            L10n.tr(label),
                                            style = MaterialTheme.typography.labelSmall,
                                            fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal,
                                            color = if (chosen) palette.accent else palette.muted,
                                            maxLines = 1,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            HorizontalDivider(thickness = 1.dp, color = palette.hairline.copy(alpha = 0.55f))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                NeumorphTextButton(
                    text = L10n.tr("取消"),
                    onClick = onDismiss,
                    dismissOnClick = false,
                )
                NeumorphTextButton(
                    text = L10n.tr("创建项目 Bot"),
                    onClick = {
                        if (!connected || state.botBusy || selectedProjectDirs.isEmpty()) return@NeumorphTextButton
                        val engineArg = selectedEngineKind.takeIf {
                            it != "orbis" || !state.botSnapshot?.availableEngines.isNullOrEmpty()
                        }
                        onCreateBot(newName.trim().ifEmpty { null }, selectedAvatar, selectedProjectDirs, engineArg)
                    },
                    enabled = connected && !state.botBusy && selectedProjectDirs.isNotEmpty(),
                    filled = true,
                    dismissOnClick = false,
                    modifier = Modifier.testTag("orbis-bot-create-confirm"),
                )
            }
        }
    }
}

@Composable
internal fun OrbisBotConnectionStrip(
    state: RemoteState,
    onReconnect: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (state.connection == RelayConnection.ONLINE && state.e2eReady) return
    val palette = LocalOrbisPalette.current
    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(palette.material.lift)
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .testTag("orbis-bot-connection-strip"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        ConnectionStatus(
            connection = state.connection,
            e2eReady = state.e2eReady,
            path = state.path,
        )
        Spacer(Modifier.weight(1f))
        NeumorphTextButton(
            text = L10n.tr("重试"),
            onClick = onReconnect,
            dismissOnClick = false,
            modifier = Modifier.testTag("orbis-bot-reconnect-btn"),
        )
    }
    HorizontalDivider(thickness = 1.dp, color = palette.hairline)
}

@Composable
internal fun BotDrawerDepthHost(
    drawerState: DrawerState,
    content: @Composable () -> Unit,
) {
    val density = LocalDensity.current
    val screenWidthDp = LocalConfiguration.current.screenWidthDp
    val drawerWidthPx = with(density) { (screenWidthDp.dp * 0.85f).coerceAtMost(310.dp).toPx() }
    val shiftPx = with(density) { 18.dp.toPx() }
    val animatorsOn = ValueAnimator.areAnimatorsEnabled()
    Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface)) {
        Box(
            Modifier
                .fillMaxSize()
                .graphicsLayer {
                    if (!animatorsOn || drawerWidthPx <= 0f) return@graphicsLayer
                    val rawOffset = drawerState.currentOffset
                    val progress = if (rawOffset.isNaN()) {
                        if (drawerState.targetValue == DrawerValue.Open) 1f else 0f
                    } else {
                        ((rawOffset + drawerWidthPx) / drawerWidthPx).coerceIn(0f, 1f)
                    }
                    if (progress <= 0.002f) return@graphicsLayer
                    val scale = 1f - 0.055f * progress
                    scaleX = scale
                    scaleY = scale
                    translationX = shiftPx * progress
                    shape = RoundedCornerShape((24f * progress).dp)
                    clip = true
                },
        ) {
            content()
        }
    }
}

@Composable
internal fun OrbisBotDrawer(
    state: RemoteState,
    model: RemoteViewModel,
    hosts: List<HostSnapshot>,
    onSelectHost: (String) -> Unit,
    onUnpairHost: (String) -> Unit,
    onAddHost: () -> Unit,
    onSelectBot: (String) -> Unit,
    onCreateBot: (String?, String?, List<String>, String?) -> Unit,
    onOpenRuntime: (RuntimeSummary) -> Unit,
    onOpenSessions: () -> Unit,
    onOpenProviders: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenRemoteDesktop: (() -> Unit)? = null,
    onReconnect: () -> Unit,
    permanent: Boolean = false,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val snap = state.botSnapshot
    val bots = snap?.bots.orEmpty()
    val currentHost = hosts.firstOrNull { it.hostId == state.hostId } ?: hosts.firstOrNull()
    val otherHostPending = remember(hosts, state.hostId) {
        hosts.any { host ->
            host.hostId != state.hostId && (
                host.state.conversations.values.any { it.interactions.isNotEmpty() } ||
                    (host.state.botSnapshot?.workbench?.personalCount ?: 0) > 0
                )
        }
    }
    val normalRuntimes = remember(state.runtimes, snap) {
        state.runtimes.values
            .filterNot { isBotOwnedRuntime(it, snap) }
            .sortedByDescending { it.status == "running" }
    }
    val runningNormalCount = remember(normalRuntimes) { normalRuntimes.count { it.status == "running" } }
    var hostMenuExpanded by remember { mutableStateOf(false) }
    var confirmUnpairHost by remember { mutableStateOf<HostSnapshot?>(null) }
    var createDialogOpen by remember { mutableStateOf(false) }
    val hasUpdateBadge = AppUpdateController.availableUpdate != null
    val secured = state.connection == RelayConnection.ONLINE && state.e2eReady
    val busyConnection = state.connection == RelayConnection.CONNECTING ||
        state.connection == RelayConnection.RECONNECTING ||
        (state.connection == RelayConnection.ONLINE && !state.e2eReady)
    val connectionTone = when {
        secured -> palette.success
        busyConnection -> palette.warning
        else -> palette.muted
    }
    val connectionSummary = if (secured) {
        val route = transportPathLabel(state.path) ?: L10n.tr("中继")
        "${L10n.tr("已连接")}  $route"
    } else {
        connectionStatusText(state)
    }
    val drawerWidth = (LocalConfiguration.current.screenWidthDp.dp * 0.85f).coerceAtMost(310.dp)

    val drawerBody: @Composable () -> Unit = {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .testTag("orbis-bot-drawer"),
        ) {
            // Top zone: tactile ceramic host switcher capsule (no harsh divider)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp)
                    .padding(top = 12.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(Modifier.weight(1f)) {
                    val hostCardRadius = 24.dp
                    val hostCardPad = 12.dp
                    val hostIconRadius = botConcentricRadius(hostCardRadius, hostCardPad)
                    NeumorphSurface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 60.dp)
                            .testTag("orbis-bot-drawer-host-switcher"),
                        shape = RoundedCornerShape(hostCardRadius),
                        style = NeumorphStyle.Raised,
                        shadowScale = 0.45f,
                        onClick = { hostMenuExpanded = true },
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(hostCardPad),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            NeumorphSurface(
                                modifier = Modifier.size(36.dp),
                                shape = RoundedCornerShape(hostIconRadius),
                                style = NeumorphStyle.Pressed,
                                shadowScale = 0.35f,
                            ) {
                                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                    Icon(
                                        OrbisSymbols.Computer,
                                        contentDescription = null,
                                        tint = palette.accent,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            }
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        currentHost?.name ?: state.hostName ?: L10n.tr("已配对电脑"),
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = palette.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    if (otherHostPending) {
                                        Box(
                                            modifier = Modifier
                                                .size(6.dp)
                                                .background(palette.danger, CircleShape),
                                        )
                                    }
                                }
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(6.dp)
                                            .background(connectionTone, CircleShape),
                                    )
                                    Text(
                                        connectionSummary,
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.Medium,
                                        color = if (secured) palette.muted else connectionTone,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (secured) {
                                        Icon(
                                            OrbisSymbols.Lock,
                                            contentDescription = L10n.tr("端到端加密"),
                                            tint = palette.success,
                                            modifier = Modifier.size(11.dp),
                                        )
                                    }
                                }
                            }
                            Icon(
                                OrbisSymbols.KeyboardArrowDown,
                                contentDescription = null,
                                tint = palette.faint,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                    NeumorphMenu(
                        expanded = hostMenuExpanded,
                        onDismissRequest = { hostMenuExpanded = false },
                    ) {
                        hosts.forEach { host ->
                            val active = host.hostId == state.hostId
                            NeumorphMenuItem(
                                text = {
                                    Text(
                                        host.name,
                                        color = if (active) palette.accent else palette.ink,
                                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                    )
                                },
                                onClick = {
                                    hostMenuExpanded = false
                                    if (!active) onSelectHost(host.hostId)
                                },
                                leadingIcon = {
                                    Icon(OrbisSymbols.Computer, contentDescription = null, tint = if (active) palette.accent else palette.muted, modifier = Modifier.size(18.dp))
                                },
                                trailingIcon = if (active) {
                                    { Icon(OrbisSymbols.Check, contentDescription = null, tint = palette.accent, modifier = Modifier.size(16.dp)) }
                                } else null,
                            )
                        }
                        NeumorphMenuItem(
                            text = { Text(L10n.tr("添加电脑"), color = palette.accent, fontWeight = FontWeight.Medium) },
                            onClick = {
                                hostMenuExpanded = false
                                onAddHost()
                            },
                            leadingIcon = { Icon(OrbisSymbols.Add, contentDescription = null, tint = palette.accent, modifier = Modifier.size(18.dp)) },
                        )
                        if (currentHost != null) {
                            NeumorphMenuItem(
                                text = { Text(L10n.tr("取消配对"), color = palette.danger) },
                                onClick = {
                                    hostMenuExpanded = false
                                    confirmUnpairHost = currentHost
                                },
                            )
                        }
                    }
                }
                if (!secured) {
                    NeumorphIconButton(
                        onClick = onReconnect,
                        icon = OrbisSymbols.Refresh,
                        contentDescription = L10n.tr("重试"),
                        compact = true,
                    )
                }
            }

            // Middle zone: focused Bot fleet list (standard sessions live exclusively on the Sessions page)
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp)
                    .padding(bottom = 12.dp),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 4.dp)
                        .padding(top = 6.dp, bottom = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            "Bot",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.muted,
                        )
                        if (bots.size > 1) {
                            BotCountCapsuleBadge(
                                text = bots.size.toString(),
                                color = palette.muted,
                                background = palette.material.lift,
                            )
                        }
                    }
                    val createEnabled = state.e2eReady && !state.botBusy
                    val createHeight = 34.dp
                    val createLeadingPad = botCapsuleIconPadding(createHeight, 13.dp)
                    val createTrailingPad = botCapsuleTextPadding(createHeight)
                    val createShiftX = botCapsuleOpticalShift(createHeight, hasLeadingGlyph = true, hasTrailingGlyph = false)
                    NeumorphSurface(
                        modifier = Modifier
                            .height(createHeight)
                            .testTag("orbis-bot-drawer-create-btn"),
                        shape = CircleShape,
                        style = NeumorphStyle.Raised,
                        shadowScale = 0.35f,
                        enabled = createEnabled,
                        onClick = { createDialogOpen = true },
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxHeight()
                                .background(palette.accent.copy(alpha = if (createEnabled) (if (dark) 0.14f else 0.08f) else 0.03f))
                                .padding(start = createLeadingPad, end = createTrailingPad)
                                .offset(x = createShiftX),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(
                                OrbisSymbols.Add,
                                contentDescription = null,
                                tint = palette.accent.copy(alpha = if (createEnabled) 1f else 0.45f),
                                modifier = Modifier.size(13.dp),
                            )
                            Text(
                                L10n.tr("新建"),
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.accent.copy(alpha = if (createEnabled) 1f else 0.45f),
                                maxLines = 1,
                            )
                        }
                    }
                }

                if (bots.isEmpty()) {
                    Text(
                        if (secured) L10n.tr("正在同步对话…") else L10n.tr("等待电脑连接"),
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.muted,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 16.dp),
                    )
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        bots.forEach { item ->
                            val selected = item.id == snap?.botId
                            val itemSt = if (item.needsYouCount > 0) "needs_you" else if (item.runningCount > 0 || (item.enabled && item.status == "running")) "running" else if (!item.enabled) "offline" else "idle"
                            val itemScope = formatBotProjectScope(item.projectDirs)
                            val itemSummary = when {
                                item.needsYouCount > 0 -> L10n.tr("{0} 项待确认", item.needsYouCount)
                                item.runningCount > 0 -> L10n.tr("{0} 项进行中", item.runningCount)
                                !item.enabled -> L10n.tr("已停用")
                                !itemScope.isNullOrBlank() -> itemScope
                                !item.specialty.isNullOrBlank() -> item.specialty
                                item.status == "running" -> L10n.tr("处理中")
                                else -> L10n.tr("空闲")
                            }
                            val itemShape = RoundedCornerShape(16.dp)
                            val indicatorHeight by animateDpAsState(
                                targetValue = if (selected) 22.dp else 0.dp,
                                animationSpec = tween(
                                    durationMillis = InteractionMotion.duration(InteractionMotion.State),
                                    easing = InteractionMotion.ReplyEase,
                                ),
                                label = "bot-drawer-indicator",
                            )
                            NeumorphSurface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 58.dp)
                                    .semantics { this.selected = selected }
                                    .testTag("orbis-bot-drawer-item-${item.id}"),
                                shape = itemShape,
                                flat = !selected,
                                style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                shadowScale = if (selected) 0.32f else 0.28f,
                                onClick = { onSelectBot(item.id) },
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .then(
                                            if (selected) {
                                                Modifier.background(palette.accent.copy(alpha = if (dark) 0.11f else 0.06f))
                                            } else {
                                                Modifier
                                            },
                                        )
                                        .padding(start = 8.dp, end = 12.dp, top = 9.dp, bottom = 9.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .width(3.dp)
                                            .height(indicatorHeight)
                                            .clip(CircleShape)
                                            .background(palette.accent),
                                    )
                                    OrbisBotCharacterAvatar(
                                        avatarId = item.avatarId,
                                        status = itemSt,
                                        size = 38.dp,
                                        showStatusDot = true,
                                        animated = selected && itemSt == "running",
                                        ringColor = if (selected) palette.accentSoft else palette.material.base,
                                    )
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(2.dp),
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Text(
                                                item.name,
                                                style = MaterialTheme.typography.bodyMedium,
                                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                                color = if (selected) palette.accent else if (item.enabled) palette.ink else palette.muted,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f, fill = false),
                                            )
                                            if (item.engineKind != "orbis") {
                                                OrbisBotEngineBadge(engineKind = item.engineKind)
                                            }
                                        }
                                        Text(
                                            itemSummary,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = if (item.needsYouCount > 0) palette.warning else if (!item.enabled) palette.faint else palette.muted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    if (item.needsYouCount > 0) {
                                        BotCountCapsuleBadge(
                                            text = item.needsYouCount.toString(),
                                            color = palette.warning,
                                            background = palette.warning.copy(alpha = if (dark) 0.22f else 0.14f),
                                        )
                                    } else if (selected) {
                                        Icon(
                                            OrbisSymbols.Check,
                                            contentDescription = L10n.tr("当前选中"),
                                            tint = palette.accent,
                                            modifier = Modifier.size(15.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Bottom zone: secondary push-navigation entries (each opens a full-screen page)
            HorizontalDivider(
                modifier = Modifier.padding(horizontal = 16.dp),
                thickness = 1.dp,
                color = palette.hairline.copy(alpha = 0.6f),
            )
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp)
                    .padding(top = 6.dp, bottom = if (permanent) 12.dp else 10.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                val sessionsBadge = when {
                    runningNormalCount > 0 -> runningNormalCount.toString()
                    normalRuntimes.isNotEmpty() -> normalRuntimes.size.toString()
                    else -> null
                }
                BotDrawerNavRow(
                    icon = OrbisSymbols.ChatBubble,
                    title = L10n.tr("普通会话"),
                    tag = "orbis-bot-drawer-sessions",
                    badgeText = sessionsBadge,
                    badgeAccent = runningNormalCount > 0,
                    showWarningDot = false,
                    dark = dark,
                    palette = palette,
                    onClick = onOpenSessions,
                )
                if (state.canOpenRemoteDesktop && onOpenRemoteDesktop != null) {
                    BotDrawerNavRow(
                        icon = OrbisSymbols.RemoteDesktop,
                        title = L10n.tr("远程桌面"),
                        tag = "orbis-bot-drawer-remote-desktop",
                        badgeText = null,
                        badgeAccent = false,
                        showWarningDot = false,
                        dark = dark,
                        palette = palette,
                        onClick = onOpenRemoteDesktop,
                    )
                }
                BotDrawerNavRow(
                    icon = OrbisSymbols.Tune,
                    title = "Agent",
                    tag = "orbis-bot-drawer-providers",
                    badgeText = null,
                    badgeAccent = false,
                    showWarningDot = false,
                    dark = dark,
                    palette = palette,
                    onClick = onOpenProviders,
                )
                BotDrawerNavRow(
                    icon = OrbisSymbols.Settings,
                    title = L10n.tr("设置"),
                    tag = "orbis-bot-drawer-settings",
                    badgeText = null,
                    badgeAccent = false,
                    showWarningDot = hasUpdateBadge,
                    dark = dark,
                    palette = palette,
                    onClick = onOpenSettings,
                )
            }
        }
    }

    OrbisMaterialTheme {
        if (permanent) {
            Box(
                modifier = Modifier
                    .fillMaxHeight()
                    .background(MaterialTheme.colorScheme.surface)
                    .testTag("drawer-panel"),
            ) {
                drawerBody()
            }
        } else {
            ModalDrawerSheet(
                modifier = Modifier
                    .width(drawerWidth)
                    .background(MaterialTheme.colorScheme.background, MaterialTheme.shapes.extraLarge)
                    .testTag("drawer-panel"),
                drawerShape = MaterialTheme.shapes.extraLarge,
                drawerTonalElevation = 0.dp,
                drawerContainerColor = MaterialTheme.colorScheme.background,
                windowInsets = WindowInsets(0, 0, 0, 0),
                content = { drawerBody() },
            )
        }
    }

    if (createDialogOpen) {
        OrbisBotCreateDialog(
            state = state,
            model = model,
            connected = state.e2eReady,
            onDismiss = { createDialogOpen = false },
            onCreateBot = { name, avatar, dirs, engine ->
                if (!state.e2eReady || state.botBusy) return@OrbisBotCreateDialog
                onCreateBot(name, avatar, dirs, engine)
                createDialogOpen = false
            },
        )
    }
    confirmUnpairHost?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmUnpairHost = null },
            title = { Text(L10n.tr("取消配对")) },
            text = { Text(L10n.tr("确定取消与 {0} 的配对？", target.name)) },
            confirmButton = {
                TextButton(onClick = {
                    confirmUnpairHost = null
                    onUnpairHost(target.hostId)
                }) { Text(L10n.tr("取消配对"), color = palette.danger) }
            },
            dismissButton = {
                TextButton(onClick = { confirmUnpairHost = null }) { Text(L10n.tr("取消")) }
            },
        )
    }
}

@Composable
private fun BotDrawerNavRow(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    title: String,
    tag: String,
    badgeText: String?,
    badgeAccent: Boolean,
    showWarningDot: Boolean,
    dark: Boolean,
    palette: OrbisPalette,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 46.dp)
            .clip(RoundedCornerShape(12.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 10.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = if (badgeAccent) palette.accent else palette.muted,
            modifier = Modifier.size(19.dp),
        )
        Text(
            title,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            color = palette.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (!badgeText.isNullOrBlank()) {
            BotCountCapsuleBadge(
                text = badgeText,
                color = if (badgeAccent) palette.accent else palette.muted,
                background = if (badgeAccent) palette.accent.copy(alpha = if (dark) 0.22f else 0.14f)
                else palette.material.lift,
            )
        } else if (showWarningDot) {
            Box(
                modifier = Modifier
                    .size(7.dp)
                    .background(palette.warning, CircleShape),
            )
        }
        Icon(
            OrbisSymbols.ChevronRight,
            contentDescription = null,
            tint = palette.faint,
            modifier = Modifier.size(16.dp),
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotFormationIcon(
    preset: BotFormationPreset,
    tint: Color,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier.size(16.dp)) {
        val w = size.width
        val h = size.height
        val r = 2.1.dp.toPx()
        val strokeW = 1.6.dp.toPx()
        when (preset) {
            BotFormationPreset.Auto -> {
                drawCircle(color = tint, radius = r * 1.15f, center = Offset(w * 0.5f, h * 0.5f))
                drawCircle(color = tint.copy(alpha = 0.65f), radius = r * 0.72f, center = Offset(w * 0.2f, h * 0.26f))
                drawCircle(color = tint.copy(alpha = 0.65f), radius = r * 0.72f, center = Offset(w * 0.8f, h * 0.74f))
            }
            BotFormationPreset.Review -> {
                val left = Offset(w * 0.22f, h * 0.52f)
                val right = Offset(w * 0.78f, h * 0.52f)
                drawLine(color = tint, start = left, end = right, strokeWidth = strokeW, cap = StrokeCap.Round)
                val arc = Path().apply {
                    moveTo(right.x, right.y - r)
                    quadraticTo(w * 0.5f, h * 0.08f, left.x, left.y - r)
                }
                drawPath(path = arc, color = tint.copy(alpha = 0.8f), style = Stroke(width = strokeW, cap = StrokeCap.Round))
                drawCircle(color = tint, radius = r, center = left)
                drawCircle(color = tint, radius = r, center = right)
            }
            BotFormationPreset.Compare -> {
                val root = Offset(w * 0.2f, h * 0.5f)
                val top = Offset(w * 0.78f, h * 0.24f)
                val bot = Offset(w * 0.78f, h * 0.76f)
                drawLine(color = tint, start = root, end = top, strokeWidth = strokeW, cap = StrokeCap.Round)
                drawLine(color = tint, start = root, end = bot, strokeWidth = strokeW, cap = StrokeCap.Round)
                drawCircle(color = tint, radius = r, center = root)
                drawCircle(color = tint, radius = r, center = top)
                drawCircle(color = tint, radius = r, center = bot)
            }
            BotFormationPreset.Decompose -> {
                val left = Offset(w * 0.16f, h * 0.5f)
                val midTop = Offset(w * 0.5f, h * 0.2f)
                val midBot = Offset(w * 0.5f, h * 0.8f)
                val right = Offset(w * 0.84f, h * 0.5f)
                drawLine(color = tint, start = left, end = midTop, strokeWidth = strokeW)
                drawLine(color = tint, start = left, end = midBot, strokeWidth = strokeW)
                drawLine(color = tint, start = midTop, end = right, strokeWidth = strokeW)
                drawLine(color = tint, start = midBot, end = right, strokeWidth = strokeW)
                drawCircle(color = tint, radius = r * 0.9f, center = left)
                drawCircle(color = tint, radius = r * 0.9f, center = midTop)
                drawCircle(color = tint, radius = r * 0.9f, center = midBot)
                drawCircle(color = tint, radius = r * 0.9f, center = right)
            }
        }
    }
}

@Composable
internal fun OrbisBotFormationSelector(
    selected: BotFormationPreset,
    onSelect: (BotFormationPreset) -> Unit,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    var expanded by remember { mutableStateOf(false) }
    val active = selected != BotFormationPreset.Auto
    val contentColor = when {
        !enabled -> palette.faint
        active -> palette.accent
        else -> palette.muted
    }
    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box {
            Box(
                modifier = Modifier
                    .defaultMinSize(minHeight = RemoteUi.TouchTarget)
                    .clickable(
                        enabled = enabled,
                        role = Role.DropdownList,
                        onClickLabel = L10n.tr("选择协作阵型"),
                    ) { expanded = true }
                    .padding(vertical = 6.dp)
                    .testTag("orbis-bot-formation-selector"),
                contentAlignment = Alignment.CenterStart,
            ) {
                val pillHeight = 30.dp
                val leadPad = botCapsuleIconPadding(pillHeight, 16.dp)
                val trailPad = botCapsuleIconPadding(pillHeight, 14.dp)
                Row(
                    modifier = if (active) {
                        Modifier
                            .height(pillHeight)
                            .clip(CircleShape)
                            .background(palette.accentSoft)
                            .border(1.dp, palette.accent.copy(alpha = 0.55f), CircleShape)
                            .padding(start = leadPad, end = trailPad)
                    } else {
                        Modifier
                            .height(pillHeight)
                            .clip(CircleShape)
                            .padding(horizontal = 6.dp)
                    },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    OrbisBotFormationIcon(preset = selected, tint = contentColor)
                    Text(
                        text = L10n.tr(selected.label),
                        color = contentColor,
                        fontSize = 12.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = 1,
                    )
                    Icon(
                        OrbisSymbols.KeyboardArrowDown,
                        contentDescription = null,
                        tint = contentColor,
                        modifier = Modifier.size(14.dp),
                    )
                }
            }
            NeumorphMenu(
                expanded = expanded,
                onDismissRequest = { expanded = false },
                preferAbove = true,
            ) {
                OrbisBotFormationMenuItems(
                    selected = selected,
                    onSelect = {
                        onSelect(it)
                        expanded = false
                    },
                )
            }
        }
        if (active && enabled) {
            Box(
                modifier = Modifier
                    .size(width = 36.dp, height = RemoteUi.TouchTarget)
                    .clickable(
                        role = Role.Button,
                        onClickLabel = L10n.tr("取消协作阵型"),
                    ) { onSelect(BotFormationPreset.Auto) }
                    .testTag("orbis-bot-formation-clear"),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    OrbisSymbols.Close,
                    contentDescription = L10n.tr("取消协作阵型"),
                    tint = palette.muted,
                    modifier = Modifier.size(15.dp),
                )
            }
        }
    }
}

@Composable
internal fun OrbisBotFormationMenuItems(
    selected: BotFormationPreset,
    onSelect: (BotFormationPreset) -> Unit,
    includeHeader: Boolean = true,
) {
    val palette = LocalOrbisPalette.current
    if (includeHeader) {
        Text(
            text = L10n.tr("协作阵型"),
            style = MaterialTheme.typography.labelSmall,
            color = palette.muted,
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp),
        )
    }
    BotFormationPreset.entries.forEach { preset ->
        val active = preset == selected
        NeumorphMenuItem(
            text = {
                Text(
                    text = L10n.tr(preset.label),
                    color = if (active) palette.accent else palette.ink,
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                )
            },
            onClick = { onSelect(preset) },
            leadingIcon = {
                OrbisBotFormationIcon(
                    preset = preset,
                    tint = if (active) palette.accent else palette.muted,
                )
            },
            trailingIcon = if (active) {
                {
                    Icon(
                        OrbisSymbols.Check,
                        contentDescription = L10n.tr("当前选中"),
                        tint = palette.accent,
                        modifier = Modifier.size(18.dp),
                    )
                }
            } else {
                null
            },
        )
    }
}

@Composable
internal fun OrbisBotEmptyFormationCards(
    selected: BotFormationPreset,
    onPickPreset: (BotFormationPreset) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val presets = remember {
        listOf(BotFormationPreset.Review, BotFormationPreset.Compare, BotFormationPreset.Decompose)
    }
    Column(
        modifier = modifier
            .fillMaxWidth()
            .testTag("orbis-bot-empty-formations"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        presets.forEach { preset ->
            val active = selected == preset
            val iconBoxShape = RoundedCornerShape(botConcentricRadius(16.dp, 10.dp))
            NeumorphSurface(
                modifier = Modifier
                    .fillMaxWidth()
                    .defaultMinSize(minHeight = 56.dp)
                    .border(
                        width = if (active) 1.5.dp else 1.dp,
                        color = if (active) palette.accent else palette.hairline,
                        shape = RemoteUi.ControlShape,
                    )
                    .clickable(role = Role.Button) {
                        onPickPreset(if (active) BotFormationPreset.Auto else preset)
                    }
                    .testTag("orbis-bot-empty-card-${preset.id}"),
                shape = RemoteUi.ControlShape,
                shadowScale = 0.32f,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(34.dp)
                            .clip(iconBoxShape)
                            .background(if (active) palette.accentSoft else palette.material.base)
                            .border(1.dp, if (active) palette.accent.copy(alpha = 0.45f) else palette.hairline, iconBoxShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        OrbisBotFormationIcon(
                            preset = preset,
                            tint = if (active) palette.accent else palette.ink,
                        )
                    }
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = L10n.tr(preset.label),
                            color = if (active) palette.accent else palette.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                        )
                        Text(
                            text = L10n.tr(preset.subtitle),
                            color = palette.muted,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    BotStatusCapsuleBadge(
                        text = if (active) L10n.tr("已选") else L10n.tr("选用"),
                        color = if (active) palette.accent else palette.muted,
                        background = if (active) palette.accentSoft else palette.muted.copy(alpha = 0.12f),
                    )
                }
            }
        }
    }
}

// Match the ordinary session surface. The click target encloses the padding, but
// nested controls and the parent scroll/pager keep their own gestures.
@Composable
internal fun BotWorkbenchCard(
    modifier: Modifier = Modifier,
    onOpen: (() -> Unit)? = null,
    spacing: Dp = 8.dp,
    onLongClick: (() -> Unit)? = null,
    selectionMode: Boolean = false,
    selectionSelected: Boolean? = null,
    contentPadding: Dp = 16.dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    val openLabel = if (onOpen != null && !selectionMode) L10n.tr("打开原会话") else null
    NeumorphSurface(
        modifier = modifier.fillMaxWidth().then(
            if (openLabel == null) Modifier else Modifier.semantics { onClick(label = openLabel, action = null) },
        ),
        onClick = onOpen,
        onLongClick = onLongClick,
        selectionMode = selectionMode,
        selectionSelected = selectionSelected,
        contentPadding = contentPadding,
        pressedColor = androidx.compose.ui.graphics.lerp(MaterialTheme.colorScheme.surface, MaterialTheme.colorScheme.onSurface, 0.05f),
    ) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(spacing), content = content)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotLiveWorkbench(
    state: RemoteState,
    onOpenItem: (BotDispatchItemUi) -> Unit,
    onOpenExternalRuntime: (String, String?) -> Unit,
    onWatchSession: (String, Boolean) -> Unit,
    onControlCollab: (action: String, groupId: String, nodeId: String?, agentKind: String?) -> Unit = { _, _, _, _ -> },
    onStopWorker: (String) -> Unit = {},
    onCloseCards: (WorkbenchCloseRequest) -> Boolean = { false },
    onCloseExternalRuntimes: ((String, Set<String>, RuntimeClosePlan?, Boolean) -> Set<String>)? = null,
    onRespond: (BotDispatchItemUi, String, String?) -> Unit,
    onReturn: () -> Unit,
    onOpenRemoteDesktop: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val snap = state.botSnapshot
    val delegating = snap?.allowApprovalDelegation == true
    val items = snap?.items.orEmpty() // Include all rounds when resolving canvas nodes.
    val board = remember(items, snap?.collabGroups, delegating) { BotWorkbench(items, snap?.collabGroups.orEmpty(), delegating) }
    val cards = rememberWorkbenchActions(state, board, onCloseCards)
    val watchedRuntimeIds = remember(items) { items.mapNotNull { it.runtimeId }.toSet() }
    val activeHostId = state.hostId
    var departingExternals by remember(activeHostId) { mutableStateOf(emptyMap<String, Pair<BotDeskSessionUi, Int>>()) }
    var pendingExternalClose by remember(activeHostId, state.ledger.connection, state.agentModelEpoch, state.e2eReady) {
        mutableStateOf<RuntimeClosePlan?>(null)
    }
    var externalCloseBlockNotice by remember(
        activeHostId, state.ledger.connection, state.agentModelEpoch, state.e2eReady,
        state.runtimeCloseNegotiated, state.runtimeViewCloseNegotiated,
    ) { mutableStateOf<String?>(null) }
    val liveUnwatchedExternals = remember(snap?.deskDigest, watchedRuntimeIds, state.closingRuntimeIds) {
        snap?.deskDigest?.externalSessions.orEmpty().filter {
            !it.watched && it.runtimeId !in watchedRuntimeIds && it.runtimeId !in state.closingRuntimeIds
        }
    }
    val unwatchedExternals = remember(liveUnwatchedExternals, departingExternals) {
        liveUnwatchedExternals.toMutableList().also { rows ->
            departingExternals.values.sortedBy { it.second }.forEach { (row, index) ->
                if (rows.none { it.runtimeId == row.runtimeId }) rows.add(index.coerceAtMost(rows.size), row)
            }
        }
    }
    fun submitExternalClose(hostId: String, ids: Set<String>, plan: RuntimeClosePlan?, confirmed: Boolean): Set<String> {
        val handler = onCloseExternalRuntimes ?: return emptySet()
        val submitted = handler(hostId, ids, plan, confirmed)
        departingExternals = departingExternals + liveUnwatchedExternals.mapIndexedNotNull { index, row ->
            if (row.runtimeId in submitted) row.runtimeId to (row to index) else null
        }
        return submitted
    }
    val requestExternalSwipeClose by rememberUpdatedState(fun(runtimeId: String): Boolean {
        val hostId = state.hostId ?: return false
        if (onCloseExternalRuntimes == null || !state.e2eReady) return false
        val blocked = state.legacyClaudeBackgroundCloseBlock(runtimeId)
        if (blocked != null) {
            externalCloseBlockNotice = blocked
            return false
        }
        if (!state.canCloseRuntime(runtimeId)) return false
        val plan = state.closePlan(setOf(runtimeId))
        if (plan?.requiresConfirmation == true) {
            pendingExternalClose = plan
            return false
        }
        return submitExternalClose(hostId, setOf(runtimeId), plan, false).isNotEmpty()
    })
    externalCloseBlockNotice?.let { reason ->
        AlertDialog(
            onDismissRequest = { externalCloseBlockNotice = null },
            title = { Text(L10n.tr("暂不可关闭")) },
            text = { Text("$reason\n\n${L10n.tr("结束后台任务后重试，或更新电脑端 Orbis。")}") },
            confirmButton = { NeumorphTextButton(L10n.tr("知道了"), { externalCloseBlockNotice = null }) },
        )
    }
    pendingExternalClose?.let { plan ->
        RuntimeCloseDialog(plan, onDismiss = { pendingExternalClose = null }) {
            pendingExternalClose = null
            submitExternalClose(plan.hostId, plan.runtimeIds, plan, true)
        }
    }
    var canvasGroupId by rememberSaveable { mutableStateOf<String?>(null) }
    fun setCanvasGroup(id: String?) { canvasGroupId = id }
    val activeCollabGroup = cards.groups.firstOrNull { it.group.groupId == canvasGroupId }
    LaunchedEffect(canvasGroupId, activeCollabGroup?.group?.groupId) {
        if (canvasGroupId != null && activeCollabGroup == null) setCanvasGroup(null)
    }
    if (activeCollabGroup != null && snap != null) {
        OrbisBottomSheet(onDismissRequest = { setCanvasGroup(null) }, maxHeightFraction = 0.88f) {
            OrbisBotCollabCanvasDialog(
                group = activeCollabGroup.group,
                items = activeCollabGroup.members,
                canOpen = { state.workbenchTarget(it.runtimeId, it.sessionId) != null },
                availableAgents = snap.availableAgents,
                connected = state.e2eReady,
                palette = LocalOrbisPalette.current,
                canCloseTarget = cards::canClose,
                canCloseTargets = cards::canClose,
                onCloseTargets = cards.closeImmediate,
                onDismiss = { setCanvasGroup(null) },
                onOpenItem = onOpenItem,
                onControl = onControlCollab,
            )
        }
    }

    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val dispatchedCount = board.items.size - board.watchedCount
    val hasDecision = board.groups.any { (it.group.status == "draft" || it.group.status == "needs_you") && it.needsPersonalDecision(delegating) } ||
        board.visibleItems.any { it.needsPersonalDecision(delegating) || it.status == "needs_you" }
    Column(modifier.fillMaxSize().background(palette.material.base).testTag("orbis-bot-live-workbench")) {
        TopAppBar(
            modifier = Modifier.testTag("orbis-bot-workbench-header"),
            colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
            navigationIcon = {
                Box(modifier = Modifier.padding(start = 6.dp)) {
                    if (cards.selecting) {
                        NeumorphIconButton(
                            onClick = cards.clear,
                            icon = OrbisSymbols.Close,
                            contentDescription = L10n.tr("退出多选"),
                            size = 40.dp,
                        )
                    } else {
                        NeumorphIconButton(
                            onClick = onReturn,
                            icon = OrbisSymbols.ArrowBack,
                            contentDescription = L10n.tr("返回聊天"),
                            size = 40.dp,
                            modifier = Modifier.testTag("orbis-bot-workbench-return"),
                        )
                    }
                }
            },
            title = {
                if (cards.selecting) MotionText(L10n.tr("已选择 {0} 项", cards.selected.size), style = MaterialTheme.typography.titleLarge)
                else Text(L10n.tr("工作台"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
            },
            actions = {
                SelectionToolbar(selecting = cards.selecting, contentAlignment = Alignment.CenterEnd, normal = {
                    if (state.canOpenRemoteDesktop && onOpenRemoteDesktop != null) {
                        NeumorphIconButton(
                            onClick = onOpenRemoteDesktop,
                            icon = OrbisSymbols.RemoteDesktop,
                            contentDescription = L10n.tr("远程桌面"),
                            size = 40.dp,
                            modifier = Modifier.padding(end = 6.dp).testTag("orbis-bot-workbench-remote-desktop"),
                        )
                    } else {
                        Spacer(Modifier.width(4.dp))
                    }
                }, selected = {
                    NeumorphTextButton(
                        text = L10n.tr("关闭"), onClick = { cards.close(cards.selected) },
                        enabled = state.e2eReady, danger = true,
                        modifier = Modifier.padding(end = 6.dp).semantics { contentDescription = L10n.tr("关闭选中卡片") },
                    )
                })
            },
        )
        HorizontalDivider(thickness = 1.dp, color = palette.hairline)
        if ((snap == null || (snap.revision == 0 && board.hintCount == 0 && unwatchedExternals.isEmpty())) && state.connection != RelayConnection.OFFLINE && state.botError.isNullOrBlank()) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .navigationBarsPadding(),
            ) {
                BotWorkbenchSkeleton()
            }
        } else if (board.hintCount == 0 && unwatchedExternals.isEmpty() && cards.records.isEmpty()) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .testTag("orbis-bot-workbench-empty"),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                    modifier = Modifier.padding(horizontal = 32.dp, vertical = 24.dp),
                ) {
                    NeumorphSurface(
                        modifier = Modifier.size(60.dp),
                        shape = CircleShape,
                        style = NeumorphStyle.Pressed,
                        shadowScale = 0.4f,
                    ) {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Icon(Icons.Rounded.GridView, contentDescription = null, tint = palette.muted, modifier = Modifier.size(26.dp))
                        }
                    }
                    Text(L10n.tr("暂无任务或跟踪会话"), style = MaterialTheme.typography.bodyLarge, color = palette.muted)
                }
            }
        } else {
        Column(
            Modifier.weight(1f).align(Alignment.CenterHorizontally).widthIn(max = 760.dp).fillMaxWidth()
                .navigationBarsPadding()
                .verticalScroll(rememberScrollState())
                .padding(top = 8.dp, bottom = 20.dp)
                .animateContentSize(
                    animationSpec = tween(
                        durationMillis = InteractionMotion.duration(InteractionMotion.Collapse),
                        easing = InteractionMotion.ReplyEase,
                    ),
                ),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            AnimatedVisibility(
                visible = hasDecision,
                enter = fadeIn(tween(InteractionMotion.duration(InteractionMotion.Panel), easing = InteractionMotion.ReplyEase)) +
                    expandVertically(tween(InteractionMotion.duration(InteractionMotion.Collapse), easing = InteractionMotion.ReplyEase)),
                exit = fadeOut(tween(InteractionMotion.duration(InteractionMotion.Exit))) +
                    shrinkVertically(tween(InteractionMotion.duration(InteractionMotion.Exit))),
            ) {
                OrbisBotDecisionDock(state, onRespond, onOpenItem, onControlCollab, ::setCanvasGroup)
            }
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (snap == null && state.connection != RelayConnection.OFFLINE && state.botError.isNullOrBlank()) {
                    BotWorkbenchSkeleton()
                } else if (board.hintCount == 0 && unwatchedExternals.isEmpty()) {
                    Column(
                        Modifier.fillMaxWidth().padding(vertical = 72.dp).testTag("orbis-bot-workbench-empty"),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        NeumorphSurface(
                            modifier = Modifier.size(60.dp),
                            shape = CircleShape,
                            style = NeumorphStyle.Pressed,
                            shadowScale = 0.4f,
                        ) {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                Icon(Icons.Rounded.GridView, contentDescription = null, tint = palette.muted, modifier = Modifier.size(26.dp))
                            }
                        }
                        Text(L10n.tr("暂无任务或跟踪会话"), style = MaterialTheme.typography.bodyLarge, color = palette.muted)
                    }
                } else {
                    val summaryParts = buildList {
                        if (board.personalCount > 0) add(Triple(L10n.tr("{0} 项待确认", board.personalCount), palette.warning, true))
                        if (board.runningCount > 0) add(Triple(L10n.tr("{0} 项进行中", board.runningCount), palette.accent, true))
                        if (board.groups.isNotEmpty()) add(Triple(L10n.tr("{0} 个协作组", board.groups.size), palette.muted, false))
                        if (dispatchedCount > 0 && board.runningCount == 0) add(Triple(L10n.tr("{0} 项任务", dispatchedCount), palette.muted, false))
                        if (board.watchedCount > 0) add(Triple(L10n.tr("{0} 项跟踪", board.watchedCount), palette.muted, false))
                        if (board.groups.isEmpty() && board.items.isEmpty() && unwatchedExternals.isNotEmpty()) {
                            add(Triple(L10n.tr("电脑运行会话 {0} 个", unwatchedExternals.size), palette.muted, false))
                        }
                    }
                    if (summaryParts.isNotEmpty()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .padding(horizontal = 4.dp, vertical = 2.dp),
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            summaryParts.forEach { (label, tint, showDot) ->
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    if (showDot) {
                                        Box(Modifier.size(6.dp).background(tint, CircleShape))
                                    }
                                    MotionText(
                                        text = label,
                                        style = MaterialTheme.typography.labelMedium.copy(
                                            fontWeight = if (showDot) FontWeight.SemiBold else FontWeight.Medium,
                                        ),
                                        color = tint,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }
                }
                val renderItem: @Composable (BotDispatchItemUi, Boolean, Boolean) -> Unit = { item, grouped, allowGroupedClose ->
                    // A snapshot can reorder the board between pointer down and release.
                    key(item.id, item.runtimeId, item.sessionId) {
                        OrbisBotWorkbenchItemRow(
                            grouped = grouped,
                            allowGroupedClose = allowGroupedClose,
                            cards = cards,
                            state = state,
                            item = item,
                            palette = palette,
                            onOpen = { onOpenItem(item) },
                            onUnwatch = { item.runtimeId?.let { onWatchSession(it, false) } },
                            onStop = { onStopWorker(item.id) },
                        )
                    }
                }
                val (pending, other) = cards.items.partition { it.needsPersonalDecision(delegating) }
                pending.forEach { item -> renderItem(item, false, false) }
                cards.groups.sortedByDescending { it.needsPersonalDecision(delegating) }.forEach { card ->
                    val group = card.group
                    key(group.groupId) {
                    var showingMembers by rememberSaveable(group.groupId) { mutableStateOf(false) }
                    val groupTargets = remember(card) { card.closeTargets() }
                    val closableGroup = groupTargets.isNotEmpty()
                    val groupLeaving = group.groupId in cards.departingGroupIds
                    val groupSelected = closableGroup && groupTargets.all { it in cards.selected }
                    val groupSelect = { if (!groupSelected) cards.toggleGroup(groupTargets) }
                    SwipeCloseBox(
                        modifier = Modifier.fillMaxWidth().then(if (groupLeaving) Modifier.clearAndSetSemantics {} else Modifier),
                        enabled = closableGroup && !showingMembers && !groupLeaving,
                        selecting = cards.selecting,
                        identity = group.groupId to groupTargets,
                        progressTag = "orbis-bot-collab-group-${group.groupId}-close-progress",
                        departure = group.groupId.takeIf { groupLeaving },
                        onDeparted = { cards.onGroupDeparted(group.groupId) },
                        onClose = { cards.close(groupTargets) },
                        needsReview = { groupTargets.any { it.kind == WorkbenchCloseKind.Stop } },
                    ) { swipe, dragging ->
                        val groupSemantics = if (closableGroup) {
                            Modifier.semantics {
                                selected = groupSelected
                                if (!cards.selecting) {
                                    onLongClick(L10n.tr("选择卡片")) { groupSelect(); true }
                                    customActions = listOf(CustomAccessibilityAction(L10n.tr("关闭协作组")) { cards.close(groupTargets); true })
                                } else onClick(L10n.tr("选择卡片"), action = null)
                            }
                        } else Modifier
                        val groupLongPress = if (closableGroup && !showingMembers && !cards.selecting && !groupLeaving) {
                            Modifier.pointerInput(group.groupId, groupTargets) {
                                detectTapGestures(onLongPress = { cards.toggleGroup(groupTargets) })
                            }
                        } else Modifier
                        BotWorkbenchCard(
                            modifier = swipe.testTag("orbis-bot-collab-group-${group.groupId}").then(groupSemantics).then(groupLongPress),
                            onOpen = if (closableGroup && cards.selecting && !groupLeaving) ({ cards.toggleGroup(groupTargets) }) else null,
                            onLongClick = if (closableGroup && !showingMembers && !cards.selecting && !groupLeaving) groupSelect else null,
                            selectionMode = closableGroup && cards.selecting,
                            selectionSelected = if (closableGroup) groupSelected else null,
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                BotStatusCapsuleBadge(
                                    text = collabModeDisplayName(group.mode),
                                    color = palette.accent,
                                    background = palette.accentSoft,
                                )
                                Text(
                                    group.title,
                                    modifier = Modifier.weight(1f),
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = palette.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                val groupStatusColor = collabStatusColor(card.status, palette)
                                BotStatusCapsuleBadge(
                                    text = collabNodeStatusDisplayName(card.status),
                                    color = groupStatusColor,
                                    background = groupStatusColor.copy(alpha = 0.14f),
                                )
                                if (closableGroup && cards.selecting) OrbisSelectionIndicator(groupSelected, true)
                            }
                            Text(
                                workbenchProgress(card),
                                style = MaterialTheme.typography.labelMedium,
                                color = if (card.status == "needs_you") palette.warning else palette.muted,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            botWorkbenchTime(group.createdAt)?.let { time ->
                                Text(time, style = MaterialTheme.typography.labelSmall, color = palette.muted)
                            }
                            OrbisBotCollabMiniStrip(
                                group = group,
                                palette = palette,
                                onOpenCanvas = {
                                    if (dragging || groupLeaving) return@OrbisBotCollabMiniStrip
                                    if (cards.selecting && closableGroup) cards.toggleGroup(groupTargets)
                                    else setCanvasGroup(group.groupId)
                                },
                            )
                            if (card.members.isNotEmpty()) {
                                NeumorphTextButton(
                                    text = L10n.tr("节点任务（{0}）", card.members.size) + "  " + L10n.tr(if (showingMembers) "收起" else "展开"),
                                    onClick = { if (!dragging && !groupLeaving) showingMembers = !showingMembers },
                                    dismissOnClick = false,
                                    modifier = Modifier.testTag("orbis-bot-members-${group.groupId}"),
                                )
                                if (showingMembers) card.members.forEach { item -> renderItem(item, true, group.isDispatchGroup) }
                            }
                            if (group.status == "draft") {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    NeumorphTextButton(
                                        text = L10n.tr("调整阵型"),
                                        onClick = { if (!dragging) setCanvasGroup(group.groupId) },
                                        dismissOnClick = false,
                                    )
                                    NeumorphTextButton(
                                        text = L10n.tr("开始执行"),
                                        onClick = { if (!dragging) onControlCollab("start_collab_group", group.groupId, null, null) },
                                        enabled = state.e2eReady && !state.botBusy,
                                        filled = true,
                                        dismissOnClick = false,
                                        modifier = Modifier.testTag("orbis-bot-workbench-start-${group.groupId}"),
                                    )
                                }
                            }
                        }
                    }
                    }
                }
                other.forEach { item -> renderItem(item, false, false) }

                if (unwatchedExternals.isNotEmpty()) {
                    Text(
                        L10n.tr("电脑其他运行会话（{0}）", unwatchedExternals.size),
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Medium,
                        color = palette.muted,
                        modifier = Modifier.padding(start = 4.dp, top = 4.dp),
                    )
                    unwatchedExternals.forEach { ext ->
                        val runtime = state.runtimes[ext.runtimeId]
                        val leaving = ext.runtimeId in departingExternals
                        val canOpen = !leaving && state.workbenchTarget(ext.runtimeId, ext.sessionId) != null
                        val swipeExplainsBlock = onCloseExternalRuntimes != null && !leaving && state.e2eReady &&
                            state.legacyClaudeBackgroundCloseBlock(ext.runtimeId) != null
                        val canClose = onCloseExternalRuntimes != null && !leaving && state.hostId != null &&
                            state.e2eReady && state.canCloseRuntime(ext.runtimeId)
                        val viewOnly = runtime?.viewOnlyClose ?: (ext.agentKind in AgentCatalog.viewOnlyCloseKinds)
                        SwipeCloseBox(
                            modifier = Modifier.fillMaxWidth().then(if (leaving) Modifier.clearAndSetSemantics {} else Modifier),
                            enabled = canClose || swipeExplainsBlock,
                            selecting = cards.selecting,
                            identity = ext.runtimeId to ext.agentKind,
                            progressTag = "orbis-bot-external-${ext.runtimeId}-close-progress",
                            departure = ext.runtimeId.takeIf { leaving },
                            onDeparted = { departingExternals -= ext.runtimeId },
                            onClose = { requestExternalSwipeClose(ext.runtimeId) },
                            needsReview = { state.closeImpact(ext.runtimeId)?.needsConfirmation == true },
                            viewOnly = viewOnly,
                            swipeExplainsBlock = swipeExplainsBlock,
                        ) { swipe, dragging ->
                            BotWorkbenchCard(
                                modifier = swipe.testTag("orbis-bot-external-${ext.runtimeId}"),
                                onOpen = if (canOpen && !cards.selecting) ({ if (!dragging) onOpenExternalRuntime(ext.runtimeId, ext.sessionId) }) else null,
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    AgentIcon(agentBrand(ext.agentKind), Modifier.size(18.dp))
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(2.dp),
                                    ) {
                                        Text(
                                            ext.title,
                                            style = MaterialTheme.typography.labelLarge,
                                            fontWeight = FontWeight.Medium,
                                            color = palette.ink,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            botShortRepoName(ext.cwd),
                                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                            color = palette.muted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    NeumorphTextButton(
                                        text = L10n.tr("加入跟踪"),
                                        onClick = { if (!dragging) onWatchSession(ext.runtimeId, true) },
                                        enabled = state.e2eReady && !state.botBusy && !cards.selecting && !leaving,
                                        dismissOnClick = false,
                                        modifier = Modifier.testTag("orbis-bot-watch-${ext.runtimeId}"),
                                    )
                                }
                            }
                        }
                    }

                }
            }
            OrbisBotSettledArchiveBar(cards)
        }
        }
    }
}

private fun workbenchProgress(card: BotWorkbenchGroup): String {
    val group = card.group
    fun stage(node: BotCollabNodeUi): String {
        val status = if (node.status == "completed" && node.verdict == "request_changes") "rejected" else node.status
        val label = if (status == "running" && node.role == "reviewer") L10n.tr("审查中") else collabNodeStatusDisplayName(status)
        return AgentCatalog.botDisplayName(node.agentKind) + " " + label
    }
    val pending = card.members.firstOrNull { it.status == "needs_you" }
    val sequence = card.sequence
    val active = group.nodes.filter { it.status == "running" || it.status == "rejected" || it.verdict == "request_changes" }
    val progress = when {
        card.status == "draft" -> L10n.tr("草案待确认，零 Token 预览")
        pending != null -> AgentCatalog.botDisplayName(pending.agentKind) + " " + L10n.tr("待确认")
        card.status != "running" -> collabNodeStatusDisplayName(card.status)
        sequence.isNotEmpty() -> sequence.joinToString(" → ", transform = ::stage)
        active.isNotEmpty() -> active.take(2).joinToString(" + ", transform = ::stage)
        else -> collabNodeStatusDisplayName(card.status)
    }
    return buildList {
        add("${group.nodes.count { it.status == "completed" }}/${group.nodes.size}")
        if (group.currentRound > 1) add(L10n.tr("第 {0} 轮", group.currentRound))
        if (card.status == "needs_you" && pending == null && group.nodes.any { it.verdict == "request_changes" }) {
            add(L10n.tr("已驳回"))
        }
        add(progress)
    }.joinToString("  ")
}

@Composable
private fun OrbisBotWorkbenchItemRow(
    grouped: Boolean,
    allowGroupedClose: Boolean = false,
    cards: WorkbenchCardActions,
    state: RemoteState,
    item: BotDispatchItemUi,
    palette: OrbisPalette,
    onOpen: () -> Unit,
    onUnwatch: () -> Unit,
    onStop: () -> Unit,
) {
    val canOpen = state.workbenchTarget(item.runtimeId, item.sessionId) != null
    val originLabel = when {
        item.isWatched -> L10n.tr("跟踪")
        item.isGeminiMcp -> "Gemini MCP"
        else -> L10n.tr("任务")
    }
    val statusLabel = when (item.status) {
        "needs_you" -> L10n.tr("待确认")
        "running" -> L10n.tr("运行中")
        "failed" -> L10n.tr("失败")
        else -> L10n.tr("已完成")
    }
    val statusColor = when (item.status) {
        "needs_you" -> palette.warning
        "running" -> palette.success
        "failed" -> palette.danger
        else -> palette.accent
    }
    val detailLine = when {
        grouped && item.status == "needs_you" -> AgentCatalog.botDisplayName(item.agentKind)
        item.status == "needs_you" -> item.pendingAction?.title ?: item.pendingPrompt ?: L10n.tr("等待你的确认")
        !item.activitySummary.isNullOrBlank() -> item.activitySummary
        !item.summary.isNullOrBlank() -> item.summary
        else -> buildString {
            append(AgentCatalog.botDisplayName(item.agentKind))
            val repo = botShortRepoName(item.repoPath.ifBlank { item.cwd })
            if (repo.isNotBlank()) append("  ").append(repo)
            if (!item.branch.isNullOrBlank()) append(" (").append(item.branch).append(")")
        }
    }

    val target = if (grouped && !allowGroupedClose) null else item.closeTarget()
    val interactive = !cards.selecting && target !in cards.departing
    ClosableWorkbenchCard(
        tag = "orbis-bot-item-${item.id}", target = target, actions = cards,
        onOpen = if (canOpen) onOpen else null,
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            BotStatusCapsuleBadge(
                text = originLabel,
                color = if (item.isWatched) palette.muted else palette.accent,
                background = if (item.isWatched) palette.muted.copy(alpha = 0.12f) else palette.accentSoft,
            )
            if (item.isWatched && item.isGeminiMcp) {
                BotStatusCapsuleBadge(
                    text = "Gemini MCP",
                    color = palette.accent,
                    background = palette.accentSoft,
                )
            }
            AgentIcon(agentBrand(item.agentKind), Modifier.size(16.dp))
            Text(
                item.title,
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = palette.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (item.round > 1) {
                Text(
                    L10n.tr("第 {0} 轮", item.round),
                    style = MaterialTheme.typography.labelSmall,
                    color = palette.muted,
                )
            }
            BotStatusCapsuleBadge(
                text = statusLabel,
                color = statusColor,
                background = statusColor.copy(alpha = 0.14f),
            )
            if (target != null && cards.selecting) OrbisSelectionIndicator(target in cards.selected, true)
        }

        botWorkbenchTime(item.createdAt, item.isWatched)?.let { time ->
            Text(time, style = MaterialTheme.typography.labelSmall, color = palette.muted)
        }
        BotActivityLog(item.id, item.activityLog, palette.muted, interactive)

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                detailLine,
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.bodySmall,
                color = if (item.status == "needs_you") palette.warning else palette.muted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if ((item.diffAdditions ?: 0) > 0 || (item.diffDeletions ?: 0) > 0) {
                Text(
                    "+${item.diffAdditions ?: 0} -${item.diffDeletions ?: 0}",
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                    color = palette.muted,
                )
            }
        }

        if (item.status == "running" && (!item.isWatched || !item.runtimeId.isNullOrBlank())) {
            if (!interactive) Spacer(Modifier.height(RemoteUi.TouchTarget)) else NeumorphTextButton(
                text = if (item.isWatched) L10n.tr("取消跟踪") else L10n.tr("停止"),
                onClick = if (item.isWatched) onUnwatch else onStop,
                dismissOnClick = false,
                modifier = Modifier.align(Alignment.End),
            )
        }
    }
}

/**
 * Single-line settled archive strip (`结项单行归档`).
 * Never renders bulky cards in the chat flow.
 */
@Composable
internal fun OrbisBotSettledArchiveBar(
    cards: WorkbenchCardActions,
    modifier: Modifier = Modifier,
) {
    val records = cards.records
    if (records.isEmpty()) return
    val palette = LocalOrbisPalette.current
    var expanded by rememberSaveable { mutableStateOf(false) }
    val latest = records.last()

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 2.dp)
            .clip(RemoteUi.ControlShape)
            .background(palette.material.lift.copy(alpha = 0.72f))
            .border(1.dp, palette.hairline, RemoteUi.ControlShape)
            .testTag("orbis-bot-settled-archive"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 40.dp)
                .clickable(role = Role.Button) {
                    if (expanded) cards.clearReceipts()
                    expanded = !expanded
                }
                .padding(horizontal = 12.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(OrbisSymbols.CheckCircleFill, contentDescription = null, tint = palette.muted, modifier = Modifier.size(14.dp))
            Text(
                buildString {
                    append(L10n.tr("已确认结项"))
                    append("  ")
                    append(latest.title)
                    if (cards.receiptCount > 1) append("  ").append(L10n.tr("共 {0} 条", cards.receiptCount))
                },
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.labelMedium,
                color = palette.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Icon(
                OrbisSymbols.KeyboardArrowDown,
                contentDescription = null,
                tint = palette.faint,
                modifier = Modifier.size(16.dp).rotate(if (expanded) 180f else 0f),
            )
        }
        OrbisCollapse(expanded = expanded) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                records.asReversed().forEach { rec ->
                    key(rec.id) {
                        val target = rec.closeTarget()
                        ClosableWorkbenchCard("orbis-bot-settled-${rec.id}", target, cards) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    buildString {
                                        append(if (rec.origin == "watched") "[${L10n.tr("跟踪")}] " else "[${L10n.tr("任务")}] ")
                                        append(rec.title)
                                        if (rec.summary.isNotBlank()) append("  ").append(rec.summary)
                                    },
                                    modifier = Modifier.weight(1f),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = palette.muted,
                                )
                                if (cards.selecting) OrbisSelectionIndicator(target in cards.selected, true)
                            }
                        }
                    }
                }
            }
        }
    }
}

internal fun botDockDecision(kind: String, optionId: String): String = when {
    kind == "approval" && optionId == "approve_once" -> "approve_once"
    optionId == "reject" || optionId == "deny" -> "reject"
    else -> "select"
}

/**
 * Floating 0-Token Decision Dock (`吸底拍板坞`) anchored directly above the composer
 * whenever an active dispatch or watched session enters `needs_you`.
 */
@Composable
internal fun OrbisBotDecisionDock(
    state: RemoteState,
    onRespond: (BotDispatchItemUi, String, String?) -> Unit,
    onOpenItem: (BotDispatchItemUi) -> Unit,
    onControlCollab: (action: String, groupId: String, nodeId: String?, agentKind: String?) -> Unit = { _, _, _, _ -> },
    onInspectCollabGroup: (String) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val snap = state.botSnapshot ?: return
    val palette = LocalOrbisPalette.current
    val board = snap.workbench
    val actionableGroup = board.groups.firstOrNull {
        (it.group.status == "draft" || it.group.status == "needs_you") && it.needsPersonalDecision(snap.allowApprovalDelegation)
    }?.group
    val pendingItem = board.visibleItems.firstOrNull { it.needsPersonalDecision(snap.allowApprovalDelegation) }
        ?: if (actionableGroup == null) board.visibleItems.firstOrNull { it.status == "needs_you" } else null
    if (pendingItem == null && actionableGroup == null) return
    val pendingCount = board.personalCount

    if (pendingItem != null) {
        val action = pendingItem.pendingAction
        val canOpen = state.workbenchTarget(pendingItem.runtimeId, pendingItem.sessionId) != null
        key(pendingItem.id, action?.requestId) {
            BotWorkbenchCard(
                modifier = modifier.padding(horizontal = 16.dp, vertical = 6.dp).testTag("orbis-bot-decision-dock"),
                onOpen = if (canOpen) ({ onOpenItem(pendingItem) }) else null,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OrbisBotStatusDot(status = "needs_you", palette = palette)
                    Text(
                        pendingItem.title,
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (pendingCount > 1) {
                        BotCountCapsuleBadge(
                            text = "+${pendingCount - 1}",
                            color = palette.warning,
                            background = palette.warning.copy(alpha = 0.16f),
                        )
                    }
                }
                Text(
                    if (action == null && pendingItem.agentKind == "claude") L10n.tr("等待电脑端处理，请检查 Claude Code 终端")
                    else action?.prompt?.takeIf(String::isNotBlank)
                        ?: action?.title?.takeIf(String::isNotBlank)
                        ?: pendingItem.pendingPrompt?.takeIf(String::isNotBlank)
                        ?: L10n.tr("需要你确认下一步操作"),
                    style = MaterialTheme.typography.bodySmall,
                    color = palette.ink,
                    maxLines = if (action?.options?.firstOrNull()?.id == "delegate_mcp_always") Int.MAX_VALUE else 3,
                    overflow = TextOverflow.Ellipsis,
                )
                action?.commandPreview?.takeIf(String::isNotBlank)?.let { cmd ->
                    Text(
                        cmd,
                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                        color = palette.muted,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(palette.material.lift)
                            .padding(8.dp),
                    )
                }
                if (action != null) Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (action.requestId.startsWith("delivery-")) {
                        NeumorphTextButton(
                            text = L10n.tr("停止"),
                            onClick = { onRespond(pendingItem, "reject", null) },
                            enabled = state.e2eReady && !state.botBusy,
                            dismissOnClick = false,
                        )
                    } else if (action.options.isNotEmpty()) {
                        action.options.take(3).forEach { opt ->
                            val isApprove = opt.tone == "primary" || opt.id == "approve" || opt.id == "allow"
                            val isDanger = opt.tone == "danger" || opt.id == "reject" || opt.id == "deny"
                            val decision = botDockDecision(action.kind, opt.id)
                            NeumorphTextButton(
                                text = opt.label,
                                onClick = { onRespond(pendingItem, decision, opt.id) },
                                enabled = state.e2eReady && !state.botBusy,
                                filled = isApprove,
                                danger = isDanger,
                                dismissOnClick = false,
                                modifier = Modifier.testTag("orbis-bot-dock-opt-${opt.id}"),
                            )
                        }
                    } else if (action.kind != "approval") {
                        NeumorphTextButton(
                            text = L10n.tr("拒绝"),
                            onClick = { onRespond(pendingItem, "reject", null) },
                            enabled = state.e2eReady && !state.botBusy,
                            danger = true,
                            dismissOnClick = false,
                            modifier = Modifier.testTag("orbis-bot-dock-reject"),
                        )
                        NeumorphTextButton(
                            text = L10n.tr("批准继续"),
                            onClick = { onRespond(pendingItem, "approve_once", null) },
                            enabled = state.e2eReady && !state.botBusy,
                            filled = true,
                            dismissOnClick = false,
                            modifier = Modifier.testTag("orbis-bot-dock-approve"),
                        )
                    }
                }
            }
        }
        return
    }

    val group = actionableGroup ?: return
    val isDraft = group.status == "draft"
    val escalatedRev = remember(group) { pendingEscalatedReviewer(group) }

    BotWorkbenchCard(
        modifier = modifier.padding(horizontal = 16.dp, vertical = 6.dp).testTag("orbis-bot-decision-dock"),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OrbisBotStatusDot(status = if (isDraft) "running" else "needs_you", palette = palette)
            Text(
                text = when {
                    isDraft -> L10n.tr("草案待确认  {0}", group.title)
                    escalatedRev != null -> L10n.tr("审查达上限  {0}", group.title)
                    else -> group.title
                },
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = palette.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (pendingCount > 1) {
                val badgeTint = if (isDraft) palette.accent else palette.warning
                BotCountCapsuleBadge(
                    text = "+${pendingCount - 1}",
                    color = badgeTint,
                    background = badgeTint.copy(alpha = 0.16f),
                )
            }
            Text(
                L10n.tr("查看画布"),
                modifier = Modifier
                    .clickable(role = Role.Button) { onInspectCollabGroup(group.groupId) }
                    .padding(horizontal = 6.dp, vertical = 4.dp),
                style = MaterialTheme.typography.labelMedium,
                color = palette.accent,
            )
        }
        Text(
            text = when {
                isDraft -> L10n.tr("共 {0} 个协作节点，零 Token 预览中，可点开换将或直接启动", group.nodes.size)
                escalatedRev != null -> escalatedRev.summary ?: escalatedRev.activitySummary ?: L10n.tr("审查未通过，已保留现场")
                else -> L10n.tr("协作已暂停，可在对话中说明下一步")
            },
            style = MaterialTheme.typography.bodySmall,
            color = palette.ink,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (isDraft) {
                NeumorphTextButton(
                    text = L10n.tr("调整阵型"),
                    onClick = { onInspectCollabGroup(group.groupId) },
                    dismissOnClick = false,
                )
                NeumorphTextButton(
                    text = L10n.tr("开始执行"),
                    onClick = { onControlCollab("start_collab_group", group.groupId, null, null) },
                    enabled = state.e2eReady && !state.botBusy,
                    filled = true,
                    dismissOnClick = false,
                    modifier = Modifier.testTag("orbis-bot-dock-start-draft"),
                )
            } else if (escalatedRev != null) {
                NeumorphTextButton(
                    text = L10n.tr("再跑一轮"),
                    onClick = { onControlCollab("retry_collab_node", group.groupId, escalatedRev.nodeId, null) },
                    enabled = state.e2eReady && !state.botBusy,
                    dismissOnClick = false,
                )
            }
        }
    }
}

/**
 * BOT-DECISION-01: Floating decision dock pinned directly above the Bot main chat composer.
 * Prioritizes blocking worker approvals and surfaces non-blocking Bot async decision cards
 * without shifting or re-measuring the transcript list.
 */
@Composable
internal fun OrbisBotChatDecisionDock(
    state: RemoteState,
    onRespondItem: (BotDispatchItemUi, String, String?) -> Unit,
    onRespondDecision: (decisionId: String, action: String, optionIds: List<String>?, note: String?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val snap = state.botSnapshot ?: return
    val palette = LocalOrbisPalette.current
    val blockingItem = snap.workbench.visibleItems.firstOrNull {
        it.needsPersonalDecision(snap.allowApprovalDelegation)
    }
    val decisions = snap.asyncDecisions
    val hasContent = blockingItem != null || decisions.isNotEmpty()
    val decisionIds = remember(decisions) { decisions.map { it.decisionId } }

    var collapsed by rememberSaveable(snap.botId) { mutableStateOf(false) }
    var activeIndex by rememberSaveable(snap.botId) { mutableStateOf(0) }
    var selectedIds by remember(snap.botId) { mutableStateOf(setOf<String>()) }
    var customMode by remember(snap.botId) { mutableStateOf(false) }
    var customText by remember(snap.botId) { mutableStateOf("") }
    var knownIds by remember(snap.botId) { mutableStateOf<List<String>>(emptyList()) }

    LaunchedEffect(decisionIds) {
        val prev = knownIds.toSet()
        if (decisionIds.any { it !in prev }) {
            collapsed = false
        }
        knownIds = decisionIds
        if (decisionIds.isEmpty()) {
            activeIndex = 0
            selectedIds = emptySet()
            customMode = false
            customText = ""
        } else if (activeIndex >= decisionIds.size) {
            activeIndex = (decisionIds.size - 1).coerceAtLeast(0)
            selectedIds = emptySet()
            customMode = false
            customText = ""
        }
    }
    LaunchedEffect(activeIndex) {
        selectedIds = emptySet()
        customMode = false
        customText = ""
    }

    AnimatedVisibility(
        visible = hasContent,
        enter = fadeIn(tween(InteractionMotion.duration(InteractionMotion.Panel), easing = InteractionMotion.ReplyEase)) +
            expandVertically(tween(InteractionMotion.duration(InteractionMotion.Collapse), easing = InteractionMotion.ReplyEase)),
        exit = fadeOut(tween(InteractionMotion.duration(InteractionMotion.Exit))) +
            shrinkVertically(tween(InteractionMotion.duration(InteractionMotion.Exit))),
        modifier = modifier,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 4.dp),
        ) {
            if (collapsed) {
                val isBlocking = blockingItem != null
                val tint = if (isBlocking) palette.warning else palette.accent
                val total = (if (isBlocking) 1 else 0) + decisions.size
                val previewTitle = blockingItem?.title ?: decisions.firstOrNull()?.title.orEmpty()
                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 40.dp)
                        .testTag("orbis-bot-chat-decision-collapsed"),
                    shape = RoundedCornerShape(20.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.42f,
                    onClick = { collapsed = false },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OrbisBotStatusDot(
                            status = when {
                                isBlocking -> "needs_you"
                                snap.status == "running" -> "running"
                                else -> "idle"
                            },
                            palette = palette,
                        )
                        Text(
                            text = if (isBlocking) L10n.tr("待确认") else L10n.tr("待选"),
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = tint,
                        )
                        BotCountCapsuleBadge(
                            text = "$total",
                            color = tint,
                            background = tint.copy(alpha = 0.16f),
                        )
                        Text(
                            text = previewTitle,
                            modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.labelMedium,
                            color = palette.muted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Icon(
                            Icons.Filled.ExpandLess,
                            contentDescription = L10n.tr("展开决策卡"),
                            tint = palette.muted,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            } else if (blockingItem != null) {
                val action = blockingItem.pendingAction
                BotWorkbenchCard(
                    modifier = Modifier.testTag("orbis-bot-chat-blocking-dock"),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OrbisBotStatusDot(status = "needs_you", palette = palette)
                        Text(
                            text = blockingItem.title,
                            modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (decisions.isNotEmpty()) {
                            BotCountCapsuleBadge(
                                text = "+${decisions.size}",
                                color = palette.accent,
                                background = palette.accent.copy(alpha = 0.14f),
                            )
                        }
                        IconButton(onClick = { collapsed = true }, modifier = Modifier.size(32.dp)) {
                            Icon(Icons.Filled.ExpandMore, contentDescription = L10n.tr("收起决策卡"), tint = palette.muted)
                        }
                    }
                    Text(
                        text = if (action == null && blockingItem.agentKind == "claude") L10n.tr("等待电脑端处理，请检查 Claude Code 终端")
                        else action?.prompt?.takeIf(String::isNotBlank)
                            ?: action?.title?.takeIf(String::isNotBlank)
                            ?: blockingItem.pendingPrompt?.takeIf(String::isNotBlank)
                            ?: L10n.tr("需要你确认下一步操作"),
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.muted,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (action != null) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (action.options.isNotEmpty()) {
                                action.options.take(3).forEach { opt ->
                                    val isApprove = opt.tone == "primary" || opt.id == "approve" || opt.id == "allow" || opt.id == "approve_once"
                                    val isDanger = opt.tone == "danger" || opt.id == "reject" || opt.id == "deny"
                                    val decision = botDockDecision(action.kind, opt.id)
                                    NeumorphTextButton(
                                        text = opt.label,
                                        onClick = { onRespondItem(blockingItem, decision, opt.id) },
                                        enabled = state.e2eReady && !state.botBusy,
                                        filled = isApprove,
                                        danger = isDanger,
                                        dismissOnClick = false,
                                    )
                                }
                            } else if (action.kind != "approval") {
                                NeumorphTextButton(
                                    text = L10n.tr("拒绝"),
                                    onClick = { onRespondItem(blockingItem, "reject", null) },
                                    enabled = state.e2eReady && !state.botBusy,
                                    danger = true,
                                    dismissOnClick = false,
                                )
                                NeumorphTextButton(
                                    text = L10n.tr("批准一次"),
                                    onClick = { onRespondItem(blockingItem, "approve_once", null) },
                                    enabled = state.e2eReady && !state.botBusy,
                                    filled = true,
                                    dismissOnClick = false,
                                )
                            }
                        }
                    }
                }
            } else if (decisions.isNotEmpty()) {
                val safeIndex = activeIndex.coerceIn(0, decisions.lastIndex)
                val decision = decisions[safeIndex]
                val total = decisions.size
                val compactRow = !decision.isMultiSelect && decision.options.size <= 3 &&
                    decision.options.all { it.description.isNullOrBlank() && it.label.length <= 10 }

                key(decision.decisionId) {
                    BotWorkbenchCard(
                        modifier = Modifier.testTag("orbis-bot-async-decision-card"),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            OrbisBotStatusDot(
                                status = if (snap.status == "running") "running" else "idle",
                                palette = palette,
                            )
                            Text(
                                text = decision.title,
                                modifier = Modifier.weight(1f),
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.ink,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (total > 1) {
                                IconButton(
                                    onClick = { activeIndex = (safeIndex - 1 + total) % total },
                                    modifier = Modifier.size(28.dp),
                                ) {
                                    Icon(Icons.Filled.ChevronLeft, contentDescription = null, tint = palette.muted, modifier = Modifier.size(18.dp))
                                }
                                Text(
                                    text = "${safeIndex + 1}/$total",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = palette.accent,
                                )
                                IconButton(
                                    onClick = { activeIndex = (safeIndex + 1) % total },
                                    modifier = Modifier.size(28.dp),
                                ) {
                                    Icon(Icons.Filled.ChevronRight, contentDescription = null, tint = palette.muted, modifier = Modifier.size(18.dp))
                                }
                            }
                            IconButton(
                                onClick = { collapsed = true },
                                modifier = Modifier.size(32.dp),
                            ) {
                                Icon(Icons.Filled.ExpandMore, contentDescription = L10n.tr("收起决策卡"), tint = palette.muted, modifier = Modifier.size(18.dp))
                            }
                            IconButton(
                                onClick = { onRespondDecision(decision.decisionId, "dismiss", null, null) },
                                enabled = state.e2eReady,
                                modifier = Modifier.size(32.dp),
                            ) {
                                Icon(Icons.Filled.Close, contentDescription = L10n.tr("暂不处理"), tint = palette.muted, modifier = Modifier.size(16.dp))
                            }
                        }

                        if (decision.prompt.isNotBlank()) {
                            Text(
                                text = decision.prompt,
                                style = MaterialTheme.typography.bodySmall,
                                color = palette.muted,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }

                        decision.defaultHint?.takeIf(String::isNotBlank)?.let { hint ->
                            Text(
                                text = hint,
                                style = MaterialTheme.typography.labelSmall,
                                color = palette.accent.copy(alpha = 0.85f),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }

                        if (customMode) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                NeumorphSurface(
                                    modifier = Modifier
                                        .weight(1f)
                                        .heightIn(min = 44.dp),
                                    shape = RoundedCornerShape(12.dp),
                                    style = NeumorphStyle.Pressed,
                                    shadowScale = 0.4f,
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 12.dp, vertical = 10.dp),
                                        contentAlignment = Alignment.CenterStart,
                                    ) {
                                        if (customText.isEmpty()) {
                                            Text(
                                                text = L10n.tr("输入补充说明"),
                                                style = MaterialTheme.typography.bodyMedium,
                                                color = palette.muted,
                                            )
                                        }
                                        androidx.compose.foundation.text.BasicTextField(
                                            value = customText,
                                            onValueChange = { customText = it },
                                            modifier = Modifier.fillMaxWidth(),
                                            textStyle = MaterialTheme.typography.bodyMedium.copy(color = palette.ink),
                                            cursorBrush = androidx.compose.ui.graphics.SolidColor(palette.accent),
                                            singleLine = true,
                                        )
                                    }
                                }
                                NeumorphTextButton(
                                    text = L10n.tr("发送"),
                                    onClick = {
                                        val trimmed = customText.trim()
                                        if (trimmed.isNotEmpty()) {
                                            onRespondDecision(decision.decisionId, "custom", null, trimmed)
                                            customText = ""
                                            customMode = false
                                        }
                                    },
                                    enabled = state.e2eReady && customText.isNotBlank(),
                                    filled = true,
                                    dismissOnClick = false,
                                )
                            }
                        } else if (compactRow) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                decision.options.forEach { opt ->
                                    val isDanger = opt.tone == "danger"
                                    val isPrimary = opt.recommended || opt.tone == "primary"
                                    NeumorphTextButton(
                                        text = opt.label,
                                        onClick = { onRespondDecision(decision.decisionId, "select", listOf(opt.id), null) },
                                        enabled = state.e2eReady,
                                        filled = isPrimary,
                                        danger = isDanger,
                                        dismissOnClick = false,
                                        modifier = Modifier
                                            .weight(1f)
                                            .testTag("orbis-bot-async-opt-${opt.id}"),
                                    )
                                }
                            }
                        } else {
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                decision.options.forEach { opt ->
                                    val selected = opt.id in selectedIds
                                    val isDanger = opt.tone == "danger"
                                    val isPrimary = opt.recommended || opt.tone == "primary"
                                    NeumorphSurface(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .heightIn(min = RemoteUi.TouchTarget)
                                            .testTag("orbis-bot-async-opt-${opt.id}")
                                            .clickable(
                                                enabled = state.e2eReady,
                                                role = Role.Button,
                                            ) {
                                                if (decision.isMultiSelect) {
                                                    selectedIds = if (selected) selectedIds - opt.id else selectedIds + opt.id
                                                } else {
                                                    onRespondDecision(decision.decisionId, "select", listOf(opt.id), null)
                                                }
                                            },
                                        shape = RoundedCornerShape(12.dp),
                                        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                        shadowScale = 0.4f,
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 12.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            if (decision.isMultiSelect) {
                                                Icon(
                                                    if (selected) Icons.Filled.CheckCircle else Icons.Outlined.RadioButtonUnchecked,
                                                    contentDescription = null,
                                                    tint = if (selected) palette.accent else palette.muted,
                                                    modifier = Modifier.size(18.dp),
                                                )
                                            }
                                            Column(
                                                modifier = Modifier.weight(1f),
                                                verticalArrangement = Arrangement.spacedBy(2.dp),
                                            ) {
                                                Text(
                                                    text = opt.label,
                                                    style = MaterialTheme.typography.labelLarge,
                                                    fontWeight = FontWeight.SemiBold,
                                                    color = when {
                                                        isDanger -> palette.danger
                                                        isPrimary || selected -> palette.accent
                                                        else -> palette.ink
                                                    },
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                                opt.description?.takeIf(String::isNotBlank)?.let { desc ->
                                                    Text(
                                                        text = desc,
                                                        style = MaterialTheme.typography.bodySmall,
                                                        color = palette.muted,
                                                        maxLines = 2,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                            }
                                            if (opt.recommended && !decision.isMultiSelect) {
                                                BotStatusCapsuleBadge(
                                                    text = L10n.tr("推荐"),
                                                    color = palette.accent,
                                                    background = palette.accent.copy(alpha = 0.14f),
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        if (decision.isMultiSelect || decision.allowCustomInput) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                if (decision.allowCustomInput) {
                                    TextButton(
                                        onClick = {
                                            customMode = !customMode
                                            if (!customMode) customText = ""
                                        },
                                    ) {
                                        Text(
                                            text = if (customMode) L10n.tr("返回选项") else L10n.tr("补充说明"),
                                            style = MaterialTheme.typography.labelMedium,
                                            color = palette.muted,
                                        )
                                    }
                                } else {
                                    Spacer(Modifier.width(1.dp))
                                }
                                if (decision.isMultiSelect && !customMode) {
                                    NeumorphTextButton(
                                        text = L10n.tr("确认选择"),
                                        onClick = {
                                            val ordered = decision.options.map { it.id }.filter { it in selectedIds }
                                            if (ordered.isNotEmpty()) {
                                                onRespondDecision(decision.decisionId, "select", ordered, null)
                                                selectedIds = emptySet()
                                            }
                                        },
                                        enabled = state.e2eReady && selectedIds.isNotEmpty(),
                                        filled = true,
                                        dismissOnClick = false,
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

/** Both pages stay composed: switching pages must not replace a draft or reset either scroll owner. */
@Composable
internal fun BotWorkspacePages(
    botId: String? = null,
    requestedWorkbench: Boolean?,
    onPageRequestConsumed: () -> Unit,
    onOpenDrawer: (() -> Unit)? = null,
    workbench: @Composable (onReturn: () -> Unit) -> Unit,
    chat: @Composable (onOpen: () -> Unit) -> Unit,
) {
    val pager = rememberPagerState(initialPage = if (requestedWorkbench == true) 0 else 1, pageCount = { 2 })
    val focus = LocalFocusManager.current
    val scope = rememberCoroutineScope()
    val phone = LocalConfiguration.current.smallestScreenWidthDp < 600
    fun navigate(page: Int) {
        if (page == 0) focus.clearFocus(force = true)
        scope.launch {
            pager.animateScrollToPage(
                page = page,
                animationSpec = tween(
                    durationMillis = InteractionMotion.duration(InteractionMotion.Page),
                    easing = InteractionMotion.ReplyEase,
                ),
            )
        }
    }
    var pageOwner by rememberSaveable { mutableStateOf(botId) }
    LaunchedEffect(requestedWorkbench, botId) {
        if (requestedWorkbench != null) {
            pager.scrollToPage(if (requestedWorkbench) 0 else 1)
            onPageRequestConsumed()
        } else if (pageOwner != null && botId != null && pageOwner != botId) {
            pager.scrollToPage(1)
        }
        if (botId != null) pageOwner = botId
    }
    LaunchedEffect(pager.currentPage) {
        if (pager.currentPage == 0) focus.clearFocus(force = true)
    }
    val active = LocalPageActive.current
    BackHandler(enabled = active && pager.currentPage == 0) { navigate(1) }

    // The pager claims horizontal drags before the surrounding drawer. Only hand off
    // unused rightward motion from chat, never the swipe returning from the workbench.
    val openDrawer by rememberUpdatedState(onOpenDrawer)
    val threshold = with(LocalDensity.current) { 56.dp.toPx() }
    val drawerSwipe = remember(pager, threshold) {
        object : NestedScrollConnection {
            private var distance = 0f

            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if (source != NestedScrollSource.UserInput) return Offset.Zero
                if (pager.settledPage != 1 || consumed.x != 0f || available.x < 0f) {
                    distance = 0f
                    return Offset.Zero
                }
                distance += available.x
                return Offset(available.x, 0f)
            }

            override suspend fun onPreFling(available: Velocity): Velocity {
                val shouldOpen = distance >= threshold && pager.settledPage == 1
                distance = 0f
                if (!shouldOpen) return Velocity.Zero
                openDrawer?.invoke()
                return Velocity(available.x, 0f)
            }
        }
    }
    val animatorsEnabled = ValueAnimator.areAnimatorsEnabled()
    HorizontalPager(
        state = pager, beyondViewportPageCount = 1, userScrollEnabled = phone,
        // Keep saved page IDs stable, but place the workbench to the right of Bot chat.
        reverseLayout = true,
        modifier = Modifier.fillMaxSize().testTag("orbis-bot-pages")
            .then(if (active && phone && onOpenDrawer != null) Modifier.nestedScroll(drawerSwipe) else Modifier),
    ) { index ->
        val visible = pager.currentPage == index
        CompositionLocalProvider(LocalPageActive provides (active && visible)) {
            Box(
                (if (visible) Modifier.fillMaxSize() else Modifier.fillMaxSize().clearAndSetSemantics {})
                    .graphicsLayer {
                        if (!animatorsEnabled) return@graphicsLayer
                        val offset = ((pager.currentPage - index) + pager.currentPageOffsetFraction)
                            .absoluteValue
                            .coerceIn(0f, 1f)
                        val scale = 1f - 0.035f * offset
                        scaleX = scale
                        scaleY = scale
                        alpha = 1f - 0.14f * offset
                    },
            ) {
                if (index == 0) {
                    key(botId) { workbench { navigate(1) } }
                } else {
                    AnimatedContent(
                        targetState = botId ?: "default",
                        transitionSpec = {
                            if (initialState == "default") {
                                androidx.compose.animation.EnterTransition.None togetherWith androidx.compose.animation.ExitTransition.None
                            } else {
                                val fadeOutMs = InteractionMotion.duration(InteractionMotion.FadeOut)
                                val fadeInMs = InteractionMotion.duration(InteractionMotion.FadeIn)
                                (fadeIn(tween(fadeInMs, delayMillis = fadeOutMs, easing = InteractionMotion.ReplyEase)) +
                                    scaleIn(tween(fadeInMs, delayMillis = fadeOutMs, easing = InteractionMotion.ReplyEase), initialScale = 0.985f))
                                    .togetherWith(fadeOut(tween(fadeOutMs)))
                            }
                        },
                        label = "bot-switch-fade-through",
                    ) { _ ->
                        chat { navigate(0) }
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
    requestedWorkbench: Boolean? = null,
    onPageRequestConsumed: () -> Unit = {},
    firstDraftSend: FirstDraftSend? = null,
    onFirstDraftSend: () -> Unit = {},
    onAbandonLaunch: (String) -> Unit = {},
    onOpenBotSettings: () -> Unit,
    onOpenDownloads: () -> Unit,
    onOpenRemoteDesktop: (() -> Unit)? = null,
    onOpenRemoteDesktopFromWorkbench: (() -> Unit)? = onOpenRemoteDesktop,
    onOpenWorkerItem: (BotDispatchItemUi) -> Unit,
    onOpenDirectRuntime: (RuntimeSummary) -> Unit = {},
    onOpenExternalSession: ((String) -> Unit)? = null,
    onOpenDrawer: (() -> Unit)? = null,
    showDrawerButton: Boolean = false,
) {
    val snap = state.botSnapshot
    var autoWokenSessionKey by rememberSaveable(state.hostId, snap?.botId) { mutableStateOf<String?>(null) }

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

    val effectiveBotRuntime = remember(activeBotRuntime, state.runtimes, snap) {
        activeBotRuntime ?: resolveEffectiveBotRuntime(state.runtimes, snap)
    }
    key(state.hostId) {
        BotWorkspacePages(
            botId = snap?.botId,
            requestedWorkbench = requestedWorkbench,
            onPageRequestConsumed = onPageRequestConsumed,
            onOpenDrawer = if (showDrawerButton) onOpenDrawer else null,
            workbench = { onReturn ->
                OrbisBotTheme {
                    OrbisBotLiveWorkbench(
                        state = state,
                        onOpenItem = onOpenWorkerItem,
                        onOpenExternalRuntime = { rid, sid ->
                            when (val target = state.workbenchTarget(rid, sid)) {
                                is WorkbenchTarget.Live -> onOpenDirectRuntime(target.runtime)
                                is WorkbenchTarget.Saved -> {
                                    if (onOpenExternalSession != null) onOpenExternalSession(target.sessionId)
                                    else model.openSession(target.hostId, target.sessionId)
                                }
                                null -> Unit
                            }
                        },
                        onWatchSession = { rid, watch -> model.watchHostBotSession(rid, watch) },
                        onStopWorker = { itemId -> model.controlHostBot(action = "stop_worker", itemId = itemId) },
                        onCloseCards = model::closeWorkbenchCards,
                        onCloseExternalRuntimes = model::closeRuntimesOn,
                        onControlCollab = { action, groupId, nodeId, agentKind ->
                            model.controlHostBot(action = action, groupId = groupId, nodeId = nodeId, agentKind = agentKind)
                        },
                        onRespond = { item, decision, optionId ->
                            val reqId = item.pendingAction?.requestId ?: return@OrbisBotLiveWorkbench
                            model.respondHostBotAction(item.id, reqId, decision, optionId)
                        },
                        onReturn = onReturn,
                        onOpenRemoteDesktop = onOpenRemoteDesktopFromWorkbench,
                    )
                }
            },
        ) { onOpenWorkbench ->
            val botChipScrollState = rememberScrollState()
            val phase = resolveBotChatPresentationPhase(
                hasReadyChat = effectiveBotRuntime != null,
                hasActiveRuntime = effectiveBotRuntime != null,
                connected = state.e2eReady,
                supportsHostBot = state.supportsHostBot,
                botSnapshot = snap,
                botBusy = state.botBusy,
                botError = state.botError,
                disconnected = state.connection == RelayConnection.OFFLINE,
            )

            // A Bot snapshot and its first transcript are one destination, not two
            // pages to cross-fade. Keep identity isolation for actual Bot switches.
            key(snap?.botId) {
                val showActiveChat = phase == BotChatPresentationPhase.ActiveChat
                val activeRt = effectiveBotRuntime
                if (showActiveChat && activeRt != null) {
                    // Runtime selection ownership lives in MainActivity (resolveBotTabRuntimeSelection) so blocking overlays
                    // and worker sessions can clear or switch selectedRuntimeId without underlay ping-pong sync storms.
                    OrbisBotTheme {
                        ChatScreen(
                            state = state,
                            model = model,
                            firstDraftSend = firstDraftSend,
                            onFirstDraftSend = onFirstDraftSend,
                            onAbandonLaunch = onAbandonLaunch,
                            isBotMainChat = true,
                            overrideRuntimeId = activeRt.runtimeId,
                            botChipScrollState = botChipScrollState,
                            onOpenBotSettings = onOpenBotSettings,
                            onOpenBotDrawer = onOpenDrawer,
                            showBotDrawerButton = showDrawerButton,
                            onOpenWorkbench = onOpenWorkbench,
                            onOpenRemoteDesktop = onOpenRemoteDesktop,
                        )
                    }
                } else {
                    OrbisBotColdChat(state, model, activeBotRuntime, phase, onOpenBotSettings, onOpenWorkbench, onOpenDrawer, showDrawerButton, onOpenDownloads, onOpenRemoteDesktop)
                }
            }
        }
    }
}

@Composable
private fun OrbisBotColdChat(
    state: RemoteState,
    model: RemoteViewModel,
    activeBotRuntime: RuntimeSummary?,
    phase: BotChatPresentationPhase,
    onOpenBotSettings: () -> Unit,
    onOpenWorkbench: () -> Unit,
    onOpenDrawer: (() -> Unit)?,
    showDrawerButton: Boolean,
    onOpenDownloads: () -> Unit,
    onOpenRemoteDesktop: (() -> Unit)? = null,
) {
    val palette = LocalOrbisPalette.current
    val snap = state.botSnapshot
    val owner = state.hostId?.let(model::connectionFor)
    val botId = snap?.botId ?: owner?.openingBotId ?: "default"
    var directiveInput by remember(owner, botId) { mutableStateOf(owner?.openingDraft(botId).orEmpty()) }
    var selectedFormationId by rememberSaveable(state.hostId, snap?.botId) { mutableStateOf(BotFormationPreset.Auto.id) }
    val selectedFormation = BotFormationPreset.entries.firstOrNull { it.id == selectedFormationId } ?: BotFormationPreset.Auto
    val coldInputFocusRequester = remember { FocusRequester() }

    fun issueDirective(overrideText: String? = null) {
        val rawTrimmed = (overrideText ?: directiveInput).trim()
        if (rawTrimmed.isEmpty() || !state.e2eReady || state.botBusy || snap?.enabled == false || owner == null) return
        owner.openHostBot(applyBotFormationPrefix(selectedFormation, rawTrimmed), botId,
            draft = directiveInput.takeIf { overrideText == null })
    }

    val waking = phase == BotChatPresentationPhase.Loading
    val disconnected = phase == BotChatPresentationPhase.Disconnected
    val loadingStatusText = when {
        state.connection == RelayConnection.ONLINE && !state.e2eReady ->
            L10n.tr("正在等待电脑连接：请确认电脑上的 Orbis Host 已打开，APP 会自动重连")
        !state.e2eReady -> L10n.tr("正在连接电脑…")
        activeBotRuntime != null -> L10n.tr("正在加载会话…")
        else -> L10n.tr("正在启动 Bot…")
    }
    val canCompose = owner != null && state.supportsHostBot && snap?.enabled != false && !state.botBusy
    val canSend = canCompose && state.e2eReady
    val canSendDirective = canSend && directiveInput.isNotBlank()

    OrbisBotTheme {
        Scaffold(
            modifier = Modifier.fillMaxSize().testTag("orbis-bot-workspace"),
            containerColor = palette.material.base,
            topBar = {
                Column {
                    OrbisBotTopBar(
                        state = state,
                        onOpenWorkbench = onOpenWorkbench,
                        runtime = activeBotRuntime,
                        model = model,
                        sessionMenuItems = { dismiss ->
                            if (state.hostId != null) {
                                val activeDownloadCount = state.downloads.values.count { it.status == "queued" || it.status == "downloading" }
                                NeumorphMenuItem(
                                    text = {
                                        Text(
                                            if (activeDownloadCount > 0) L10n.tr("{0} 个文件正在下载", activeDownloadCount)
                                            else L10n.tr("打开下载"),
                                            color = palette.ink,
                                            fontWeight = FontWeight.Medium,
                                        )
                                    },
                                    onClick = { dismiss(); onOpenDownloads() },
                                    leadingIcon = {
                                        Icon(OrbisSymbols.Download, contentDescription = null, tint = palette.muted, modifier = Modifier.size(18.dp))
                                    },
                                    modifier = Modifier.testTag("chat-downloads"),
                                )
                            }
                        },
                        onOpenBotSettings = onOpenBotSettings,
                        onOpenRemoteDesktop = onOpenRemoteDesktop,
                        onSelectBot = { model.selectHostBot(it) },
                        onCreateBot = { n, a, dirs, engine -> model.createHostBot(name = n, avatarId = a, projectDirs = dirs, engineKind = engine) },
                        onOpenDrawer = onOpenDrawer,
                        showDrawerButton = showDrawerButton,
                    )
                    OrbisBotConnectionStrip(state = state, onReconnect = model::retryFeedbackConnection)
                }
            },
            bottomBar = {
                Surface(
                    modifier = Modifier.imePadding(),
                    color = MaterialTheme.colorScheme.surface,
                ) {
                    Column {
                        val coldComposerEnabled = canCompose
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .navigationBarsPadding()
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                        ) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .border(1.dp, palette.hairline, RoundedCornerShape(24.dp)),
                                shape = RoundedCornerShape(24.dp),
                                style = NeumorphStyle.Raised,
                                shadowScale = 0.45f,
                            ) {
                                Column(Modifier.fillMaxWidth()) {
                                    androidx.compose.foundation.text.BasicTextField(
                                        value = directiveInput,
                                        onValueChange = { directiveInput = it; owner?.saveOpeningDraft(botId, it) },
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .focusRequester(coldInputFocusRequester)
                                            .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 6.dp)
                                            .testTag("orbis-bot-cold-input"),
                                        enabled = coldComposerEnabled,
                                        textStyle = MaterialTheme.typography.bodyLarge.copy(color = palette.ink),
                                        cursorBrush = androidx.compose.ui.graphics.SolidColor(palette.accent),
                                        minLines = 1,
                                        maxLines = 4,
                                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                                        keyboardActions = KeyboardActions(onSend = { issueDirective() }),
                                        decorationBox = { inner ->
                                            Box(Modifier.fillMaxWidth()) {
                                                if (directiveInput.isEmpty()) {
                                                    Text(
                                                        text = L10n.tr("向 {0} 发送指令或提问…", snap?.name ?: "Orbis Bot"),
                                                        style = MaterialTheme.typography.bodyLarge,
                                                        color = palette.muted,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                                inner()
                                            }
                                        },
                                    )
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(start = 10.dp, end = 8.dp, bottom = 6.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        OrbisBotFormationSelector(
                                            selected = selectedFormation,
                                            onSelect = { selectedFormationId = it.id },
                                            enabled = coldComposerEnabled,
                                        )
                                        Spacer(Modifier.weight(1f))
                                        NeumorphIconButton(
                                            onClick = { issueDirective() },
                                            icon = OrbisSymbols.ArrowUpward,
                                            contentDescription = L10n.tr("发送"),
                                            enabled = canSendDirective,
                                            tint = if (canSendDirective) palette.accent else palette.faint,
                                            size = 40.dp,
                                            modifier = Modifier.testTag("orbis-bot-cold-send"),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            },
        ) { innerPadding ->
            if (disconnected) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(innerPadding)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 24.dp, vertical = 32.dp)
                        .testTag("orbis-bot-disconnected"),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    OrbisBotCharacterAvatar(
                        avatarId = snap?.avatarId,
                        status = "failed",
                        size = 64.dp,
                        showStatusDot = true,
                        ringColor = palette.material.base,
                        animated = false,
                    )
                    Text(
                        L10n.tr("电脑未连接，请重新连接"),
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.ink,
                        textAlign = TextAlign.Center,
                    )
                    Text(
                        L10n.tr("暂时无法连接电脑，请检查网络并确认电脑上的 Orbis Host 已打开"),
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.muted,
                        textAlign = TextAlign.Center,
                    )
                    NeumorphTextButton(
                        text = L10n.tr("重新连接"),
                        onClick = model::retryFeedbackConnection,
                        filled = true,
                        dismissOnClick = false,
                        modifier = Modifier.testTag("orbis-bot-disconnected-retry"),
                    )
                }
            } else if (waking) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(innerPadding)
                        .testTag("orbis-bot-loading-skeleton"),
                ) {
                    ChatTranscriptSkeleton(statusText = loadingStatusText)
                }
            } else {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 24.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                val engineNotReady = snap?.externalEngineUnavailableReason() != null
                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .border(1.dp, palette.hairline, RemoteUi.CardShape)
                        .testTag("orbis-bot-duty-card"),
                    shape = RemoteUi.CardShape,
                    shadowScale = 0.4f,
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        OrbisBotCharacterAvatar(
                            avatarId = snap?.avatarId,
                            status = if (!state.botError.isNullOrBlank()) "failed" else if (waking) "running" else if (engineNotReady) "needs_you" else "idle",
                            size = 56.dp,
                            showStatusDot = true,
                            ringColor = palette.material.lift,
                            animated = state.botError.isNullOrBlank() && !engineNotReady,
                        )
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    when {
                                        !state.e2eReady -> L10n.tr("正在连接电脑…")
                                        waking -> L10n.tr("正在启动 Bot…")
                                        !state.botError.isNullOrBlank() -> L10n.tr("唤醒未完成")
                                        else -> botStatusSummary(snap)
                                    },
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = when {
                                        !state.botError.isNullOrBlank() -> palette.danger
                                        engineNotReady -> palette.warning
                                        else -> palette.ink
                                    },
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
                                    ?: if (engineNotReady && snap != null) botEngineDisplayName(snap.engineKind)
                                    else L10n.tr("可跨仓库派发任务或跟踪电脑上的现有会话"),
                                style = MaterialTheme.typography.bodySmall,
                                color = if (!state.botError.isNullOrBlank()) palette.danger else palette.muted,
                            )
                        }
                        if (state.e2eReady && !waking && activeBotRuntime == null) {
                            NeumorphTextButton(
                                text = if (!state.botError.isNullOrBlank()) L10n.tr("重试") else L10n.tr("进入对话"),
                                onClick = { if (snap == null) model.refreshHostBot() else model.openHostBot(null) },
                                enabled = !state.botBusy,
                                filled = true,
                                dismissOnClick = false,
                                modifier = Modifier.testTag("orbis-bot-wake-retry"),
                            )
                        }
                    }
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .testTag("orbis-bot-quick-prompts"),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (state.canOpenRemoteDesktop && onOpenRemoteDesktop != null) {
                        val promptHeight = 38.dp
                        val leadPad = botCapsuleIconPadding(promptHeight, 16.dp)
                        val trailPad = botCapsuleTextPadding(promptHeight)
                        val shiftX = botCapsuleOpticalShift(promptHeight, hasLeadingGlyph = true, hasTrailingGlyph = false)
                        val dark = LocalOrbisDarkTheme.current
                        Box(
                            modifier = Modifier.heightIn(min = RemoteUi.TouchTarget),
                            contentAlignment = Alignment.Center,
                        ) {
                            NeumorphSurface(
                                modifier = Modifier.height(promptHeight).testTag("orbis-bot-cold-remote-desktop"),
                                shape = CircleShape,
                                shadowScale = 0.28f,
                                enabled = true,
                                onClick = onOpenRemoteDesktop,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxHeight()
                                        .background(palette.accent.copy(alpha = if (dark) 0.14f else 0.08f))
                                        .padding(start = leadPad, end = trailPad)
                                        .offset(x = shiftX),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Icon(
                                        OrbisSymbols.RemoteDesktop,
                                        contentDescription = null,
                                        tint = palette.accent,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Text(
                                        L10n.tr("远程桌面"),
                                        style = MaterialTheme.typography.labelLarge,
                                        fontWeight = FontWeight.SemiBold,
                                        color = palette.accent,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }
                    listOf(
                        L10n.tr("查看当前项目状态"),
                        L10n.tr("总结今天的工作进度"),
                        L10n.tr("检查未提交的改动"),
                    ).forEach { prompt ->
                        val promptHeight = 38.dp
                        val textPad = botCapsuleTextPadding(promptHeight)
                        Box(
                            modifier = Modifier.heightIn(min = RemoteUi.TouchTarget),
                            contentAlignment = Alignment.Center,
                        ) {
                            NeumorphSurface(
                                modifier = Modifier.height(promptHeight),
                                shape = CircleShape,
                                shadowScale = 0.28f,
                                enabled = canSend,
                                onClick = { issueDirective(prompt) },
                            ) {
                                Box(
                                    modifier = Modifier.fillMaxHeight().padding(horizontal = textPad),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        prompt,
                                        style = MaterialTheme.typography.labelLarge,
                                        color = palette.ink,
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotSettingsSheet(
    state: RemoteState,
    model: RemoteViewModel,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val palette = LocalOrbisPalette.current
    val snap = state.botSnapshot
    var activeDocKey by rememberSaveable { mutableStateOf("soul") }
    var soulText by rememberSaveable { mutableStateOf("") }
    var savedSoul by rememberSaveable { mutableStateOf("") }
    var memoryText by rememberSaveable { mutableStateOf("") }
    var savedMemory by rememberSaveable { mutableStateOf("") }
    var topicNames by remember { mutableStateOf(emptyList<String>()) }
    var savedTopics by remember { mutableStateOf(emptyMap<String, String>()) }
    var draftTopics by remember { mutableStateOf(emptyMap<String, String>()) }
    var selectedAvatarId by rememberSaveable { mutableStateOf("mochi") }
    var savedAvatarId by rememberSaveable { mutableStateOf("mochi") }
    var selectedEngineKind by rememberSaveable { mutableStateOf("orbis") }
    var savedEngineKind by rememberSaveable { mutableStateOf("orbis") }
    var confirmEngineSwitchOpen by remember { mutableStateOf(false) }
    var confirmDiscardOpen by remember { mutableStateOf(false) }
    var sheetResetNonce by remember { mutableIntStateOf(0) }
    var showCodexPermissionInfo by remember(state.hostId, snap?.botId) { mutableStateOf(false) }
    var editedProjectDirs by rememberSaveable { mutableStateOf(emptyList<String>()) }
    var savedProjectDirs by rememberSaveable { mutableStateOf(emptyList<String>()) }
    var allowApprovalDelegation by rememberSaveable { mutableStateOf(false) }
    var savedAllowApprovalDelegation by rememberSaveable { mutableStateOf(false) }
    var workerPermissions by remember(state.hostId, snap?.botId) {
        mutableStateOf(snap?.codexWorkerPermissions.orEmpty())
    }
    var savedWorkerPermissions by remember(state.hostId, snap?.botId) {
        mutableStateOf(snap?.codexWorkerPermissions.orEmpty())
    }
    var editingPermissions by remember(state.hostId, snap?.botId) { mutableStateOf(false) }
    var draftDispatchPool by remember(state.hostId, snap?.botId) {
        mutableStateOf(snap?.dispatchPool?.config)
    }
    var savedDispatchPool by remember(state.hostId, snap?.botId) {
        mutableStateOf(snap?.dispatchPool?.config)
    }
    var expandedPoolAgent by remember(state.hostId, snap?.botId) { mutableStateOf("") }
    var isRefreshingPool by remember(state.hostId, snap?.botId) { mutableStateOf(false) }
    val permissionSettings = snap?.codexWorkerPermissionSettings.orEmpty()
    if (editingPermissions && permissionSettings.isNotEmpty()) {
        SessionControlDialog(L10n.tr("Codex 子会话权限"), { editingPermissions = false }) {
            var category by remember { mutableStateOf<String?>(null) }
            var proposed by remember { mutableStateOf(workerPermissions) }
            PermissionSettingChoices(permissionSettings, category, proposed, snap?.codexWorkerPermissions.orEmpty(),
                enabled = state.e2eReady && !state.botBusy, modifier = Modifier.weight(1f), onCategory = { category = it },
                onSelect = { id, value -> proposed = proposed + (id to value) })
            NeumorphTextButton(L10n.tr("确认"), filled = true, dismissOnClick = false,
                onClick = sheetCloseAction { workerPermissions = proposed; editingPermissions = false },
                modifier = Modifier.fillMaxWidth().padding(16.dp))
        }
    }
    var autoTidyUp by rememberSaveable { mutableStateOf(true) }
    var savedAutoTidyUp by rememberSaveable { mutableStateOf(true) }
    var lookAroundEnabled by rememberSaveable { mutableStateOf(false) }
    var savedLookAroundEnabled by rememberSaveable { mutableStateOf(false) }
    var loadedBotId by rememberSaveable { mutableStateOf("") }
    var loadedRevision by rememberSaveable { mutableIntStateOf(-1) }
    var pendingSaveResultSeq by rememberSaveable { mutableIntStateOf(-1) }
    var confirmResetOpen by rememberSaveable { mutableStateOf(false) }
    var confirmDeleteOpen by rememberSaveable { mutableStateOf(false) }
    var confirmDeleteTopic by rememberSaveable { mutableStateOf<String?>(null) }
    var scheduleEditorOpen by remember { mutableStateOf(false) }
    var editingSchedule by remember { mutableStateOf<BotScheduleUi?>(null) }
    var confirmDeleteSchedule by remember { mutableStateOf<BotScheduleUi?>(null) }

    val activeTopicName = activeDocKey.removePrefix("topic:").takeIf { activeDocKey.startsWith("topic:") && it.isNotEmpty() }

    LaunchedEffect(state.hostId, state.e2eReady, state.supportsHostBot) {
        if (state.e2eReady && state.supportsHostBot) {
            model.refreshHostBot()
            if (snap?.dispatchPool?.agents?.any { it.models.isEmpty() } == true) {
                isRefreshingPool = true
                model.controlHostBot("refresh_dispatch_pool")
            }
        }
    }
    LaunchedEffect(state.botPoolRefreshSequence) {
        isRefreshingPool = false
    }
    LaunchedEffect(isRefreshingPool) {
        if (isRefreshingPool) {
            kotlinx.coroutines.delay(4_500L)
            isRefreshingPool = false
        }
    }
    LaunchedEffect(snap?.botId, snap?.revision) {
        if (snap != null) {
            val botSwitched = loadedBotId.isNotEmpty() && loadedBotId != snap.botId
            if (!botSwitched && snap.revision == loadedRevision) return@LaunchedEffect
            val isInitial = botSwitched || loadedRevision < 0
            val nextTopicNames = snap.memoryTopics.map { it.topic }
            val nextSavedTopics = snap.memoryTopics.associate { it.topic to it.content }
            val nextAvatarId = resolvedBotAvatarId(snap.avatarId)
            val nextEngineKind = snap.engineKind.ifBlank { "orbis" }
            val nextPerms = snap.codexWorkerPermissions
            val nextPool = snap.dispatchPool?.let { normalizeDispatchPoolConfig(it.config, it.agents) }

            if (isInitial) {
                soulText = snap.soul
                memoryText = snap.memory
                draftTopics = nextSavedTopics
                selectedAvatarId = nextAvatarId
                selectedEngineKind = nextEngineKind
                confirmEngineSwitchOpen = false
                confirmDiscardOpen = false
                editedProjectDirs = snap.projectDirs
                allowApprovalDelegation = snap.allowApprovalDelegation
                autoTidyUp = snap.autoTidyUp
                lookAroundEnabled = snap.lookAroundEnabled
                workerPermissions = nextPerms
                draftDispatchPool = nextPool
                expandedPoolAgent = ""
                editingPermissions = false
                if (botSwitched) {
                    scheduleEditorOpen = false
                    editingSchedule = null
                    confirmDeleteSchedule = null
                }
                if (botSwitched || (activeTopicName != null && activeTopicName !in nextSavedTopics)) {
                    activeDocKey = "soul"
                }
            } else {
                // Preserve locally modified fields on background snapshot updates for the same bot.
                if (soulText == savedSoul) soulText = snap.soul
                if (memoryText == savedMemory) memoryText = snap.memory
                if (selectedAvatarId == savedAvatarId) selectedAvatarId = nextAvatarId
                if (selectedEngineKind == savedEngineKind) selectedEngineKind = nextEngineKind
                if (selectedEngineKind == nextEngineKind) confirmEngineSwitchOpen = false
                if (editedProjectDirs == savedProjectDirs) editedProjectDirs = snap.projectDirs
                if (allowApprovalDelegation == savedAllowApprovalDelegation) allowApprovalDelegation = snap.allowApprovalDelegation
                if (autoTidyUp == savedAutoTidyUp) autoTidyUp = snap.autoTidyUp
                if (lookAroundEnabled == savedLookAroundEnabled) lookAroundEnabled = snap.lookAroundEnabled
                if (workerPermissions == savedWorkerPermissions) workerPermissions = nextPerms
                if (draftDispatchPool == savedDispatchPool) draftDispatchPool = nextPool
                draftTopics = nextTopicNames.associateWith { topic ->
                    val prevDraft = draftTopics[topic]
                    val prevSaved = savedTopics[topic]
                    val wasDirty = prevDraft != null && prevSaved != null && prevDraft != prevSaved
                    if (wasDirty) prevDraft!! else nextSavedTopics[topic].orEmpty()
                }
                if (activeTopicName != null && activeTopicName !in nextSavedTopics) {
                    activeDocKey = "memory"
                }
            }

            savedSoul = snap.soul
            savedMemory = snap.memory
            topicNames = nextTopicNames
            savedTopics = nextSavedTopics
            savedAvatarId = nextAvatarId
            savedEngineKind = nextEngineKind
            savedProjectDirs = snap.projectDirs
            savedAllowApprovalDelegation = snap.allowApprovalDelegation
            savedAutoTidyUp = snap.autoTidyUp
            savedLookAroundEnabled = snap.lookAroundEnabled
            savedWorkerPermissions = nextPerms
            savedDispatchPool = nextPool
            loadedBotId = snap.botId
            loadedRevision = snap.revision
        }
    }
    LaunchedEffect(snap?.botId, snap?.dispatchPool) {
        if (snap != null && snap.botId == loadedBotId) {
            val nextPool = snap.dispatchPool?.let { normalizeDispatchPoolConfig(it.config, it.agents) }
            if (draftDispatchPool == savedDispatchPool) {
                draftDispatchPool = nextPool
            }
            savedDispatchPool = nextPool
        }
    }
    LaunchedEffect(state.botResultSequence) {
        if (pendingSaveResultSeq >= 0 && state.botResultSequence > pendingSaveResultSeq) {
            pendingSaveResultSeq = -1
            val status = state.botLastResultStatus
            if (status == "applied" || status == "unchanged") {
                onDismiss()
            }
        }
    }

    if (confirmResetOpen) {
        AlertDialog(
            onDismissRequest = { confirmResetOpen = false },
            title = { Text(snap?.name ?: "Orbis Bot", fontWeight = FontWeight.SemiBold) },
            text = { Text(L10n.tr("确定开启新的 Bot 对话？当前对话仍保留在历史记录中。")) },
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

    val isDirty = loadedRevision >= 0 && snap != null && snap.botId == loadedBotId && (
        soulText != savedSoul ||
            memoryText != savedMemory ||
            topicNames.any { topic -> (draftTopics[topic] ?: savedTopics[topic].orEmpty()) != savedTopics[topic].orEmpty() } ||
            allowApprovalDelegation != savedAllowApprovalDelegation ||
            autoTidyUp != savedAutoTidyUp ||
            lookAroundEnabled != savedLookAroundEnabled ||
            selectedAvatarId != savedAvatarId ||
            editedProjectDirs != savedProjectDirs ||
            selectedEngineKind != savedEngineKind ||
            (permissionSettings.isNotEmpty() && workerPermissions != snap.codexWorkerPermissions) ||
            (snap.dispatchPool != null &&
                normalizeDispatchPoolConfig(draftDispatchPool, snap.dispatchPool.agents) !=
                normalizeDispatchPoolConfig(savedDispatchPool, snap.dispatchPool.agents))
        )
    val sheetScrollState = rememberScrollState()

    key(sheetResetNonce) {
    OrbisBottomSheet(
        onDismissRequest = {
            if (isDirty) {
                confirmDiscardOpen = true
                sheetResetNonce++
            } else {
                onDismiss()
            }
        },
        maxHeightFraction = 0.88f,
    ) {
        BackHandler(enabled = isDirty && !confirmDiscardOpen) {
            confirmDiscardOpen = true
        }
        Column(
            Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 16.dp, bottom = 24.dp)
                .testTag("orbis-bot-settings-sheet"),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    L10n.tr("Bot 设置"),
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.ink,
                    modifier = Modifier.weight(1f),
                )
                NeumorphIconButton(
                    onClick = { if (isDirty) confirmDiscardOpen = true else onDismiss() },
                    icon = OrbisSymbols.Close,
                    contentDescription = L10n.tr("关闭"),
                    compact = true,
                    modifier = Modifier.testTag("orbis-bot-settings-close"),
                )
            }
            Column(
                Modifier.weight(1f, fill = false).verticalScroll(sheetScrollState),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(L10n.tr("Bot 头像"), style = MaterialTheme.typography.labelLarge, color = palette.muted)
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        ORBIS_BOT_AVATAR_CATALOG.forEach { (id, _) ->
                            val chosen = selectedAvatarId == id
                            Box(
                                modifier = Modifier
                                    .clip(RemoteUi.ControlShape)
                                    .clickable { selectedAvatarId = id }
                                    .padding(4.dp),
                            ) {
                                OrbisBotCharacterAvatar(avatarId = id, size = 46.dp, selected = chosen, animated = chosen)
                            }
                        }
                    }
                }

                OrbisBotProjectDirsSection(
                    state = state,
                    model = model,
                    selectedDirs = editedProjectDirs,
                    onSelectedDirsChange = { editedProjectDirs = it },
                    isDefaultBot = snap?.isDefault ?: true,
                )

                OrbisBotEnginePicker(
                    options = snap.resolvedAvailableEngines(),
                    selectedKind = selectedEngineKind,
                    enabled = state.e2eReady && !state.botBusy,
                    onSelect = { selectedEngineKind = it },
                )

                val poolSnap = snap?.dispatchPool
                if (poolSnap != null && poolSnap.agents.isNotEmpty()) {
                    OrbisBotDispatchPoolSection(
                        pool = poolSnap,
                        draft = draftDispatchPool,
                        expandedAgent = expandedPoolAgent,
                        refreshing = isRefreshingPool,
                        enabled = state.e2eReady && !state.botBusy && pendingSaveResultSeq < 0,
                        onExpandChange = { expandedPoolAgent = it },
                        onRefresh = {
                            if (!isRefreshingPool) {
                                isRefreshingPool = true
                                model.controlHostBot("refresh_dispatch_pool")
                            }
                        },
                        onDraftChange = { draftDispatchPool = normalizeDispatchPoolConfig(it, poolSnap.agents) },
                    )
                }

                if (permissionSettings.isNotEmpty()) {
                    val summary = permissionSettings.mapNotNull { setting ->
                        setting.options.find { it.value.isNotEmpty() && it.value == workerPermissions[setting.id] }?.let {
                            "${L10n.hostText(setting.label)}: ${L10n.hostText(it.label)}"
                        }
                    }.joinToString("  ").ifEmpty { L10n.hostText("跟随原生默认") }
                    NeumorphSurface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RemoteUi.CardShape,
                        shadowScale = 0.35f,
                        contentPadding = 0.dp,
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 56.dp)
                                .clickable(enabled = state.e2eReady && !state.botBusy) { editingPermissions = true }
                                .padding(start = 16.dp, end = 6.dp, top = 10.dp, bottom = 10.dp)
                                .testTag("orbis-bot-codex-permissions"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(L10n.tr("Codex 子会话权限"), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = palette.ink)
                                Text(summary, style = MaterialTheme.typography.labelMedium, color = palette.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            InlineInfoButton(
                                message = L10n.tr("新建可写 Codex 任务和协作节点默认请求完全访问，不改变审批策略。生效后可联网，文件读写不受工作区限制，仍受电脑账户权限约束。可改选工作区可写、只读或跟随原生默认。"),
                                title = L10n.tr("Codex 子会话权限"),
                                tag = "orbis-bot-codex-permissions-info",
                            )
                            Icon(OrbisSymbols.ChevronRight, contentDescription = null, tint = palette.faint, modifier = Modifier.size(16.dp))
                        }
                    }
                }

                NeumorphSurface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(24.dp),
                    shadowScale = 0.35f,
                    contentPadding = 0.dp,
                ) {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(L10n.tr("允许自动审批低风险权限"), style = MaterialTheme.typography.titleMedium, color = palette.ink)
                                Text(L10n.tr("仅限低风险的单次只读请求"), style = MaterialTheme.typography.labelMedium, color = palette.muted)
                            }
                            NeumorphSwitch(
                                checked = allowApprovalDelegation,
                                onCheckedChange = { allowApprovalDelegation = it },
                                enabled = state.e2eReady && !state.botBusy,
                                modifier = Modifier.testTag("orbis-bot-toggle-delegation"),
                            )
                        }
                        Box(Modifier.fillMaxWidth().padding(vertical = 4.dp).height(1.dp).background(palette.hairline.copy(alpha = 0.6f)))
                        Row(
                            modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(L10n.tr("自动整理记忆"), style = MaterialTheme.typography.titleMedium, color = palette.ink)
                            }
                            NeumorphSwitch(
                                checked = autoTidyUp,
                                onCheckedChange = { autoTidyUp = it },
                                enabled = state.e2eReady && !state.botBusy,
                                modifier = Modifier.testTag("orbis-bot-toggle-autotidy"),
                            )
                        }
                        Box(Modifier.fillMaxWidth().padding(vertical = 4.dp).height(1.dp).background(palette.hairline.copy(alpha = 0.6f)))
                        Row(
                            modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(L10n.tr("空闲定期检查"), style = MaterialTheme.typography.titleMedium, color = palette.ink)
                                Text(L10n.tr("定期检查工作树测试与停滞任务"), style = MaterialTheme.typography.labelMedium, color = palette.muted)
                            }
                            NeumorphSwitch(
                                checked = lookAroundEnabled,
                                onCheckedChange = { lookAroundEnabled = it },
                                enabled = state.e2eReady && !state.botBusy,
                                modifier = Modifier.testTag("orbis-bot-toggle-lookaround"),
                            )
                        }
                    }
                }

                if (state.supportsHostBotSchedules) {
                    OrbisBotSchedulesSection(
                        state = state,
                        schedules = snap?.schedules.orEmpty(),
                        onAddSchedule = {
                            editingSchedule = null
                            scheduleEditorOpen = true
                        },
                        onEditSchedule = { target ->
                            editingSchedule = target
                            scheduleEditorOpen = true
                        },
                        onToggleSchedule = { target, nextEnabled ->
                            model.toggleBotSchedule(target.id, nextEnabled, snap?.botId)
                        },
                        onRunNow = { target ->
                            model.runBotScheduleNow(target.id, snap?.botId)
                        },
                        onDeleteSchedule = { target ->
                            confirmDeleteSchedule = target
                        },
                    )
                }

                // Rules & Memory (SOUL.md / MEMORY.md / memory/*.md)
                val activeDocValue = when {
                    activeDocKey == "soul" -> soulText
                    activeDocKey == "memory" -> memoryText
                    activeTopicName != null -> draftTopics[activeTopicName] ?: savedTopics[activeTopicName].orEmpty()
                    else -> soulText
                }
                val activeDocLabel = when {
                    activeDocKey == "soul" -> "SOUL.md"
                    activeDocKey == "memory" -> "MEMORY.md"
                    activeTopicName != null -> "memory/$activeTopicName.md"
                    else -> "SOUL.md"
                }
                val activeDocTag = when {
                    activeDocKey == "soul" -> "orbis-bot-soul-input"
                    activeDocKey == "memory" -> "orbis-bot-memory-input"
                    else -> "orbis-bot-topic-input"
                }

                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            L10n.tr("准则与记忆"),
                            style = MaterialTheme.typography.labelLarge,
                            color = palette.muted,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            activeDocValue.length.toString(),
                            style = MaterialTheme.typography.labelSmall,
                            color = palette.muted,
                        )
                        if (activeTopicName != null) {
                            Text(
                                L10n.tr("删除专题"),
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.danger,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable(enabled = state.e2eReady && !state.botBusy && snap != null) {
                                        confirmDeleteTopic = activeTopicName
                                    }
                                    .padding(horizontal = 6.dp, vertical = 2.dp)
                                    .testTag("orbis-bot-delete-topic"),
                            )
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val docTabs = buildList {
                            add(Triple("soul", "SOUL.md", soulText != savedSoul))
                            add(Triple("memory", "MEMORY.md", memoryText != savedMemory))
                            topicNames.forEach { topic ->
                                val draftVal = draftTopics[topic] ?: savedTopics[topic].orEmpty()
                                add(Triple("topic:$topic", "$topic.md", draftVal != savedTopics[topic].orEmpty()))
                            }
                        }
                        docTabs.forEach { (key, label, dirty) ->
                            val selected = activeDocKey == key
                            val tabHeight = 34.dp
                            val startPad = botCapsuleTextPadding(tabHeight)
                            val endPad = if (dirty) botCapsuleIconPadding(tabHeight, 6.dp) else startPad
                            val shiftX = botCapsuleOpticalShift(tabHeight, hasLeadingGlyph = false, hasTrailingGlyph = dirty)
                            Surface(
                                shape = CircleShape,
                                color = if (selected) palette.material.lift else palette.material.base,
                                border = BorderStroke(
                                    1.dp,
                                    if (selected) palette.accent.copy(alpha = 0.65f) else palette.hairline,
                                ),
                                modifier = Modifier
                                    .height(tabHeight)
                                    .clip(CircleShape)
                                    .clickable { activeDocKey = key }
                                    .testTag("orbis-bot-doc-tab-$key"),
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxHeight()
                                        .padding(start = startPad, end = endPad)
                                        .offset(x = shiftX),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    Text(
                                        label,
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                        color = if (selected) palette.accent else palette.muted,
                                        maxLines = 1,
                                    )
                                    if (dirty) {
                                        Box(
                                            Modifier
                                                .size(6.dp)
                                                .background(palette.warning, CircleShape),
                                        )
                                    }
                                }
                            }
                        }
                    }

                    NeumorphTextField(
                        activeDocValue,
                        { nextText ->
                            when {
                                activeDocKey == "soul" -> soulText = nextText
                                activeDocKey == "memory" -> memoryText = nextText
                                activeTopicName != null -> draftTopics = draftTopics + (activeTopicName to nextText)
                            }
                        },
                        modifier = Modifier.fillMaxWidth().testTag(activeDocTag),
                        placeholder = { Text(activeDocLabel) },
                        minLines = 6,
                        maxLines = 14,
                        enabled = state.e2eReady && !state.botBusy,
                    )
                }

                if (snap != null) {
                    BotConnectorsSection(state = state, model = model, snap = snap)
                }

                if (!state.botError.isNullOrBlank()) {
                    Text(
                        state.botError,
                        style = MaterialTheme.typography.labelMedium,
                        color = palette.danger,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                    )
                }
            }

            if (confirmDeleteSchedule != null) {
                val targetSchedule = confirmDeleteSchedule!!
                AlertDialog(
                    onDismissRequest = { confirmDeleteSchedule = null },
                    title = { Text(L10n.tr("确认删除定时任务"), fontWeight = FontWeight.SemiBold) },
                    text = { Text(targetSchedule.name) },
                    confirmButton = {
                        TextButton(
                            onClick = {
                                confirmDeleteSchedule = null
                                model.deleteBotSchedule(targetSchedule.id, snap?.botId)
                            },
                            modifier = Modifier.testTag("bot_schedule_delete_confirm"),
                        ) { Text(L10n.tr("删除定时任务"), color = palette.danger) }
                    },
                    dismissButton = {
                        TextButton(onClick = { confirmDeleteSchedule = null }) { Text(L10n.tr("取消")) }
                    },
                )
            }

            if (scheduleEditorOpen && state.supportsHostBotSchedules) {
                BotScheduleEditorSheet(
                    state = state,
                    snap = snap,
                    initial = editingSchedule,
                    onDismiss = {
                        scheduleEditorOpen = false
                        editingSchedule = null
                    },
                    onSave = { draft ->
                        model.upsertBotSchedule(draft, snap?.botId)
                    },
                )
            }

            if (confirmDeleteTopic != null && snap != null) {
                val targetTopic = confirmDeleteTopic!!
                AlertDialog(
                    onDismissRequest = { confirmDeleteTopic = null },
                    title = { Text(L10n.tr("确认删除专题")) },
                    text = { Text("memory/$targetTopic.md") },
                    confirmButton = {
                        TextButton(onClick = {
                            confirmDeleteTopic = null
                            activeDocKey = "memory"
                            model.configureHostBot(
                                rev = snap.revision,
                                memoryTopics = listOf(HostBotMemoryTopicPatch(topic = targetTopic, content = null)),
                            )
                        }) { Text(L10n.tr("确认删除"), color = palette.danger) }
                    },
                    dismissButton = {
                        TextButton(onClick = { confirmDeleteTopic = null }) { Text(L10n.tr("取消")) }
                    },
                )
            }

            if (snap != null && !snap.isDefault) {
                NeumorphTextButton(
                    L10n.tr("删除 Bot"),
                    { confirmDeleteOpen = true },
                    modifier = Modifier.fillMaxWidth().testTag("orbis-bot-delete"),
                    enabled = state.e2eReady && !state.botBusy,
                    danger = true,
                    dismissOnClick = false,
                )
            }
            if (confirmDeleteOpen && snap != null) {
                AlertDialog(
                    onDismissRequest = { confirmDeleteOpen = false },
                    title = { Text(L10n.tr("删除 Bot")) },
                    text = { Text(L10n.tr("将移除该 Bot 的独立配置、准则与长期记忆目录，不影响电脑上的代码仓库与其他会话。")) },
                    confirmButton = {
                        TextButton(onClick = {
                            confirmDeleteOpen = false
                            model.deleteHostBot(snap.botId)
                            onDismiss()
                        }) { Text(L10n.tr("确认删除"), color = palette.danger) }
                    },
                    dismissButton = {
                        TextButton(onClick = { confirmDeleteOpen = false }) { Text(L10n.tr("取消")) }
                    },
                )
            }
            fun submitSettingsSave(target: HostBotSnapshotUi) {
                val soulPatch = soulText.takeIf { v -> v != savedSoul }
                val memoryPatch = memoryText.takeIf { v -> v != savedMemory }
                val topicPatches = topicNames.mapNotNull { topic ->
                    val draftVal = draftTopics[topic] ?: savedTopics[topic].orEmpty()
                    if (draftVal != savedTopics[topic].orEmpty()) HostBotMemoryTopicPatch(topic, draftVal) else null
                }
                val delegationPatch = allowApprovalDelegation.takeIf { v -> v != savedAllowApprovalDelegation }
                val tidyPatch = autoTidyUp.takeIf { v -> v != savedAutoTidyUp }
                val lookAroundPatch = lookAroundEnabled.takeIf { v -> v != savedLookAroundEnabled }
                val avatarPatch = selectedAvatarId.takeIf { v -> v != savedAvatarId }
                val dirsPatch = editedProjectDirs.takeIf { v -> v != savedProjectDirs }
                val enginePatch = selectedEngineKind.takeIf { v -> v != savedEngineKind }
                val permPatch = workerPermissions.takeIf { values ->
                    permissionSettings.isNotEmpty() && values != target.codexWorkerPermissions
                }
                val poolPatch = target.dispatchPool?.let { pool ->
                    val normDraft = normalizeDispatchPoolConfig(draftDispatchPool, pool.agents)
                    val normSaved = normalizeDispatchPoolConfig(savedDispatchPool, pool.agents)
                    normDraft.takeIf { it != normSaved }
                }
                if (soulPatch == null && memoryPatch == null && topicPatches.isEmpty() &&
                    delegationPatch == null && tidyPatch == null && lookAroundPatch == null &&
                    avatarPatch == null && dirsPatch == null && enginePatch == null &&
                    permPatch == null && poolPatch == null
                ) {
                    onDismiss()
                    return
                }
                pendingSaveResultSeq = state.botResultSequence
                model.configureHostBot(
                    rev = target.revision,
                    soul = soulPatch,
                    mem = memoryPatch,
                    allowApprovalDelegation = delegationPatch,
                    codexWorkerPermissions = permPatch,
                    autoTidyUp = tidyPatch,
                    lookAroundEnabled = lookAroundPatch,
                    avatarId = avatarPatch,
                    projectDirs = dirsPatch,
                    memoryTopics = topicPatches.takeIf { list -> list.isNotEmpty() },
                    engineKind = enginePatch,
                    dispatchPool = poolPatch,
                )
            }
            if (confirmDiscardOpen) {
                AlertDialog(
                    onDismissRequest = { confirmDiscardOpen = false },
                    title = { Text(L10n.tr("放弃更改"), fontWeight = FontWeight.SemiBold) },
                    text = {},
                    confirmButton = {
                        TextButton(
                            onClick = {
                                confirmDiscardOpen = false
                                onDismiss()
                            },
                            modifier = Modifier.testTag("orbis-bot-discard-confirm"),
                        ) { Text(L10n.tr("放弃更改"), color = palette.danger) }
                    },
                    dismissButton = {
                        TextButton(
                            onClick = { confirmDiscardOpen = false },
                            modifier = Modifier.testTag("orbis-bot-discard-cancel"),
                        ) { Text(L10n.tr("取消")) }
                    },
                )
            }
            if (confirmEngineSwitchOpen && selectedEngineKind != savedEngineKind && snap != null) {
                AlertDialog(
                    onDismissRequest = { confirmEngineSwitchOpen = false },
                    title = { Text(L10n.tr("切换底座"), fontWeight = FontWeight.SemiBold) },
                    text = { Text(L10n.tr("切换底座将开启新对话，记忆与工作台任务会保留。")) },
                    confirmButton = {
                        TextButton(
                            onClick = {
                                confirmEngineSwitchOpen = false
                                submitSettingsSave(snap)
                            },
                            enabled = state.e2eReady && !state.botBusy && snap.botId == loadedBotId,
                            modifier = Modifier.testTag("orbis-bot-engine-switch-confirm"),
                        ) { Text(L10n.tr("确认切换")) }
                    },
                    dismissButton = {
                        TextButton(onClick = { confirmEngineSwitchOpen = false }) { Text(L10n.tr("取消")) }
                    },
                )
            }
            HorizontalDivider(thickness = 1.dp, color = palette.hairline.copy(alpha = 0.55f))
            Row(Modifier.fillMaxWidth().navigationBarsPadding(), horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End)) {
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
                        snap?.let { currentSnap ->
                            if (selectedEngineKind != savedEngineKind) {
                                confirmEngineSwitchOpen = true
                            } else {
                                submitSettingsSave(currentSnap)
                            }
                        }
                    },
                    modifier = Modifier.testTag("orbis-bot-save"),
                    enabled = state.e2eReady && !state.botBusy && snap != null && snap.botId == loadedBotId,
                    filled = true,
                    dismissOnClick = false,
                )
            }
        }
    }
    }
}

@Composable
internal fun BotActivityLog(id: String, lines: List<String>, color: androidx.compose.ui.graphics.Color, interactive: Boolean = true) {
    if (lines.isEmpty()) return
    var expanded by remember(id) { mutableStateOf(false) }
    Text(
        (if (expanded) "▾ " else "▸ ") + L10n.tr("任务活动"),
        modifier = (if (interactive) Modifier.clickable { expanded = !expanded } else Modifier).padding(vertical = 4.dp),
        color = color,
        style = MaterialTheme.typography.labelSmall,
    )
    if (expanded) Text(lines.joinToString("\n"), color = color, style = MaterialTheme.typography.bodySmall)
}

@Composable
private fun BotScheduleStatusBadge(
    status: String?,
    enabled: Boolean = true,
    autoDisabledReason: String? = null,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val label = botScheduleStatusLabel(status, enabled, autoDisabledReason) ?: return
    val color = when {
        !enabled && !autoDisabledReason.isNullOrBlank() -> palette.danger
        status == "running" -> palette.accent
        status == "succeeded" -> palette.success
        status == "failed" -> palette.danger
        status == "missed" -> palette.warning
        else -> palette.muted
    }
    BotStatusCapsuleBadge(
        text = label,
        color = color,
        background = color.copy(alpha = 0.14f),
        modifier = modifier,
    )
}

private fun botScheduleClockText(schedule: BotScheduleUi): String {
    if (schedule.triggerKind == "once" || schedule.preset == "once") {
        val ms = schedule.onceAt
        if (ms != null && ms > 0L) {
            val zone = runCatching { java.time.ZoneId.of(schedule.timezone.trim()) }.getOrNull() ?: java.time.ZoneId.systemDefault()
            val dt = java.time.Instant.ofEpochMilli(ms).atZone(zone)
            return String.format(java.util.Locale.US, "%02d:%02d", dt.hour, dt.minute)
        }
        return L10n.tr("单次")
    }
    if (schedule.preset == "hourly") {
        return String.format(java.util.Locale.US, ":%02d", schedule.minute ?: 0)
    }
    if (schedule.hour != null && schedule.minute != null) {
        return String.format(java.util.Locale.US, "%02d:%02d", schedule.hour, schedule.minute)
    }
    return "CRON"
}

private fun botScheduleCadenceShort(schedule: BotScheduleUi): String {
    if (schedule.triggerKind == "once" || schedule.preset == "once") return L10n.tr("单次")
    return when (schedule.preset) {
        "hourly" -> L10n.tr("每小时")
        "daily" -> L10n.tr("每天")
        "weekdays" -> L10n.tr("工作日")
        "weekly" -> when (schedule.dayOfWeek) {
            0 -> L10n.tr("周日")
            1 -> L10n.tr("周一")
            2 -> L10n.tr("周二")
            3 -> L10n.tr("周三")
            4 -> L10n.tr("周四")
            5 -> L10n.tr("周五")
            6 -> L10n.tr("周六")
            else -> L10n.tr("每周")
        }
        else -> "Cron"
    }
}

private fun botScheduleDayActive(schedule: BotScheduleUi, day: Int): Boolean = when (schedule.preset) {
    "daily", "hourly" -> true
    "weekdays" -> day in 1..5
    "weekly" -> (schedule.dayOfWeek ?: 1) == day
    else -> false
}

private fun botScheduleModeLabel(actionKind: String): String = when (actionKind) {
    "worker" -> L10n.tr("直派工人")
    "command" -> L10n.tr("脚本命令")
    else -> L10n.tr("唤醒总管")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun OrbisBotSchedulesSection(
    state: RemoteState,
    schedules: List<BotScheduleUi>,
    onAddSchedule: () -> Unit,
    onEditSchedule: (BotScheduleUi) -> Unit,
    onToggleSchedule: (BotScheduleUi, Boolean) -> Unit,
    onRunNow: (BotScheduleUi) -> Unit,
    onDeleteSchedule: (BotScheduleUi) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val activeCount = remember(schedules) { schedules.count { it.enabled } }
    val nextUpcoming = remember(schedules) {
        schedules.filter { it.enabled && (it.nextRunAt ?: 0L) > 0L }.minByOrNull { it.nextRunAt ?: Long.MAX_VALUE }
    }
    var filterMode by remember { mutableStateOf("all") }
    val visibleSchedules = remember(schedules, filterMode) {
        when (filterMode) {
            "active" -> schedules.filter { it.enabled }
            "paused" -> schedules.filter { !it.enabled }
            else -> schedules
        }
    }
    var expandedScheduleId by remember { mutableStateOf<String?>(null) }
    val controlsEnabled = state.e2eReady && !state.botBusy

    Column(
        modifier = Modifier.fillMaxWidth().testTag("bot_schedules_section"),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                L10n.tr("定时任务"),
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
                color = palette.ink,
            )
            if (schedules.isNotEmpty()) {
                BotStatusCapsuleBadge(
                    text = L10n.tr("{0} 项启用", activeCount.toString()),
                    color = if (activeCount > 0) palette.accent else palette.muted,
                    background = (if (activeCount > 0) palette.accent else palette.muted).copy(alpha = 0.13f),
                )
            }
            Spacer(Modifier.weight(1f))
            TextButton(
                onClick = onAddSchedule,
                enabled = controlsEnabled && schedules.size < 32,
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                modifier = Modifier
                    .heightIn(min = RemoteUi.TouchTarget)
                    .testTag("bot_schedule_add"),
            ) {
                Icon(OrbisSymbols.Add, contentDescription = null, tint = if (controlsEnabled && schedules.size < 32) palette.accent else palette.faint, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(4.dp))
                Text(
                    L10n.tr("新建定时任务"),
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = if (controlsEnabled && schedules.size < 32) palette.accent else palette.faint,
                )
            }
        }

        // Next-Up Spotlight Banner
        if (nextUpcoming != null && (nextUpcoming.nextRunAt ?: 0L) > 0L) {
            NeumorphSurface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                style = NeumorphStyle.Pressed,
                shadowScale = 0.32f,
                contentPadding = 0.dp,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(palette.accent),
                    )
                    Text(
                        text = L10n.tr("即将运行"),
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.accent,
                    )
                    Text(
                        text = nextUpcoming.name,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Medium,
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = formatBotScheduleTimestamp(nextUpcoming.nextRunAt!!, nextUpcoming.timezone),
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.muted,
                    )
                }
            }
        }

        // Segmented Porcelain Filter Track (M25 depth transfer)
        if (schedules.size >= 2) {
            NeumorphSurface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                style = NeumorphStyle.Pressed,
                shadowScale = 0.3f,
                contentPadding = 3.dp,
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    listOf(
                        "all" to L10n.tr("全部"),
                        "active" to L10n.tr("已启用"),
                        "paused" to L10n.tr("已暂停"),
                    ).forEach { (key, label) ->
                        val selected = filterMode == key
                        if (selected) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 36.dp),
                                shape = RoundedCornerShape(13.dp),
                                style = NeumorphStyle.Raised,
                                shadowScale = 0.38f,
                                contentPadding = 0.dp,
                                onClick = { filterMode = key },
                            ) {
                                Box(
                                    modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = label,
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = palette.accent,
                                    )
                                }
                            }
                        } else {
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 36.dp)
                                    .clip(RoundedCornerShape(13.dp))
                                    .clickable(role = Role.RadioButton) { filterMode = key },
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = label,
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = palette.muted,
                                )
                            }
                        }
                    }
                }
            }
        }

        NeumorphSurface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(24.dp),
            shadowScale = 0.35f,
            contentPadding = 0.dp,
        ) {
            if (schedules.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 56.dp)
                        .padding(horizontal = 16.dp, vertical = 16.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Text(
                        L10n.tr("暂无定时任务"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.muted,
                    )
                }
            } else {
                Column(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    visibleSchedules.forEachIndexed { index, schedule ->
                        if (index > 0) {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .height(1.dp)
                                    .background(palette.hairline.copy(alpha = 0.55f)),
                            )
                        }
                        val isExpanded = expandedScheduleId == schedule.id
                        val showWeekDots = schedule.preset in setOf("daily", "weekdays", "weekly")
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .animateContentSize()
                                .testTag("bot_schedule_row_${schedule.id}"),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 58.dp)
                                    .padding(vertical = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                // Left: Recessed Porcelain Chronometer Clock Well
                                NeumorphSurface(
                                    modifier = Modifier
                                        .width(62.dp)
                                        .height(52.dp),
                                    shape = RoundedCornerShape(12.dp),
                                    style = NeumorphStyle.Pressed,
                                    shadowScale = 0.34f,
                                    contentPadding = 0.dp,
                                    onClick = { expandedScheduleId = if (isExpanded) null else schedule.id },
                                ) {
                                    Box(Modifier.fillMaxSize()) {
                                        Box(
                                            modifier = Modifier
                                                .align(Alignment.TopEnd)
                                                .padding(6.dp)
                                                .size(6.dp)
                                                .clip(CircleShape)
                                                .then(
                                                    if (schedule.enabled) Modifier.background(palette.accent)
                                                    else Modifier.border(1.5.dp, palette.muted.copy(alpha = 0.6f), CircleShape),
                                                ),
                                        )
                                        Column(
                                            modifier = Modifier.align(Alignment.Center),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                        ) {
                                            Text(
                                                text = botScheduleClockText(schedule),
                                                style = MaterialTheme.typography.titleSmall,
                                                fontWeight = FontWeight.SemiBold,
                                                color = if (schedule.enabled) palette.ink else palette.muted,
                                                maxLines = 1,
                                            )
                                            Text(
                                                text = botScheduleCadenceShort(schedule),
                                                style = MaterialTheme.typography.labelSmall,
                                                color = if (schedule.enabled) palette.accent else palette.muted,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                }

                                // Center: Title, Status & 7-Day Rhythm Strip
                                Column(
                                    modifier = Modifier
                                        .weight(1f)
                                        .heightIn(min = RemoteUi.TouchTarget)
                                        .clip(RoundedCornerShape(12.dp))
                                        .clickable(role = Role.Button) {
                                            expandedScheduleId = if (isExpanded) null else schedule.id
                                        }
                                        .padding(vertical = 4.dp),
                                    verticalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = schedule.name,
                                            style = MaterialTheme.typography.titleSmall,
                                            fontWeight = FontWeight.SemiBold,
                                            color = if (schedule.enabled) palette.ink else palette.muted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false),
                                        )
                                        BotScheduleStatusBadge(
                                            status = schedule.lastRunStatus,
                                            enabled = schedule.enabled,
                                            autoDisabledReason = schedule.autoDisabledReason,
                                        )
                                    }
                                    if (showWeekDots) {
                                        Row(
                                            horizontalArrangement = Arrangement.spacedBy(3.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            listOf(
                                                1 to L10n.tr("一"),
                                                2 to L10n.tr("二"),
                                                3 to L10n.tr("三"),
                                                4 to L10n.tr("四"),
                                                5 to L10n.tr("五"),
                                                6 to L10n.tr("六"),
                                                0 to L10n.tr("日"),
                                            ).forEach { (day, ch) ->
                                                val active = botScheduleDayActive(schedule, day)
                                                Box(
                                                    modifier = Modifier
                                                        .size(18.dp)
                                                        .clip(CircleShape)
                                                        .background(
                                                            if (active) palette.accent.copy(alpha = if (schedule.enabled) 0.14f else 0.06f)
                                                            else palette.muted.copy(alpha = 0.08f),
                                                        ),
                                                    contentAlignment = Alignment.Center,
                                                ) {
                                                    Text(
                                                        text = ch,
                                                        style = MaterialTheme.typography.labelSmall,
                                                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                                        color = if (active) (if (schedule.enabled) palette.accent else palette.muted) else palette.muted.copy(alpha = 0.45f),
                                                    )
                                                }
                                            }
                                        }
                                    } else {
                                        Text(
                                            text = formatBotScheduleSummary(schedule),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = palette.muted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }

                                NeumorphSwitch(
                                    checked = schedule.enabled,
                                    onCheckedChange = { next -> onToggleSchedule(schedule, next) },
                                    enabled = controlsEnabled,
                                    modifier = Modifier
                                        .testTag("bot_schedule_toggle_${schedule.id}")
                                        .semantics {
                                            contentDescription = if (schedule.enabled) L10n.tr("暂停定时任务") else L10n.tr("启用定时任务")
                                        },
                                )
                            }

                            AnimatedVisibility(
                                visible = isExpanded,
                                enter = expandVertically() + fadeIn(),
                                exit = shrinkVertically() + fadeOut(),
                            ) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 8.dp, bottom = 6.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    // Recessed Payload & Precheck Well
                                    val payloadText = if (schedule.actionKind == "command") schedule.command.orEmpty() else schedule.prompt.orEmpty()
                                    if (payloadText.isNotBlank() || !schedule.precheckCommand.isNullOrBlank()) {
                                        NeumorphSurface(
                                            modifier = Modifier.fillMaxWidth(),
                                            shape = RoundedCornerShape(12.dp),
                                            style = NeumorphStyle.Pressed,
                                            shadowScale = 0.28f,
                                            contentPadding = 0.dp,
                                        ) {
                                            Column(
                                                modifier = Modifier.fillMaxWidth().padding(10.dp),
                                                verticalArrangement = Arrangement.spacedBy(4.dp),
                                            ) {
                                                Row(
                                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                ) {
                                                    Text(
                                                        text = botScheduleModeLabel(schedule.actionKind),
                                                        style = MaterialTheme.typography.labelSmall,
                                                        fontWeight = FontWeight.SemiBold,
                                                        color = palette.accent,
                                                    )
                                                    if (schedule.enabled && (schedule.nextRunAt ?: 0L) > 0L) {
                                                        Text(
                                                            text = formatBotScheduleTimestamp(schedule.nextRunAt!!, schedule.timezone),
                                                            style = MaterialTheme.typography.labelSmall,
                                                            color = palette.muted,
                                                        )
                                                    }
                                                }
                                                if (payloadText.isNotBlank()) {
                                                    Text(
                                                        text = payloadText.replace("·", " "),
                                                        style = MaterialTheme.typography.bodySmall,
                                                        color = palette.ink,
                                                        maxLines = 2,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                                schedule.precheckCommand?.takeIf { it.isNotBlank() }?.let { pre ->
                                                    Text(
                                                        text = "${L10n.tr("前置检查")}  ${pre.replace("·", " ")}",
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = palette.muted,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                            }
                                        }
                                    }

                                    // Single-Row Balanced 3-Action Bar (Zero 2-row wrapping!)
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        NeumorphTextButton(
                                            text = L10n.tr("立即运行"),
                                            onClick = { onRunNow(schedule) },
                                            enabled = controlsEnabled,
                                            filled = true,
                                            icon = OrbisSymbols.Refresh,
                                            dismissOnClick = false,
                                            modifier = Modifier.weight(1.15f).testTag("bot_schedule_run_${schedule.id}"),
                                        )
                                        NeumorphTextButton(
                                            text = L10n.tr("编辑"),
                                            onClick = { onEditSchedule(schedule) },
                                            enabled = controlsEnabled,
                                            icon = OrbisSymbols.Edit,
                                            dismissOnClick = false,
                                            modifier = Modifier.weight(1f).testTag("bot_schedule_edit_${schedule.id}"),
                                        )
                                        NeumorphTextButton(
                                            text = L10n.tr("删除"),
                                            onClick = { onDeleteSchedule(schedule) },
                                            enabled = controlsEnabled,
                                            danger = true,
                                            icon = OrbisSymbols.Delete,
                                            dismissOnClick = false,
                                            modifier = Modifier.weight(0.95f).testTag("bot_schedule_delete_${schedule.id}"),
                                        )
                                    }

                                    Column(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            L10n.tr("运行记录"),
                                            style = MaterialTheme.typography.labelMedium,
                                            fontWeight = FontWeight.SemiBold,
                                            color = palette.muted,
                                        )
                                        if (schedule.recentRuns.isEmpty()) {
                                            Text(
                                                L10n.tr("暂无运行记录"),
                                                style = MaterialTheme.typography.bodySmall,
                                                color = palette.muted,
                                            )
                                        } else {
                                            schedule.recentRuns.forEach { run ->
                                                Column(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .clip(RoundedCornerShape(12.dp))
                                                        .background(palette.material.base.copy(alpha = 0.55f))
                                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                                    verticalArrangement = Arrangement.spacedBy(3.dp),
                                                ) {
                                                    Row(
                                                        modifier = Modifier.fillMaxWidth(),
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                    ) {
                                                        BotScheduleStatusBadge(status = run.status)
                                                        Text(
                                                            text = if (run.trigger == "manual") L10n.tr("手动触发") else L10n.tr("定时触发"),
                                                            style = MaterialTheme.typography.labelSmall,
                                                            color = palette.muted,
                                                        )
                                                        Spacer(Modifier.weight(1f))
                                                        val runTime = if (run.startedAt > 0L) run.startedAt else run.scheduledFor
                                                        if (runTime > 0L) {
                                                            Text(
                                                                text = formatBotScheduleTimestamp(runTime, schedule.timezone),
                                                                style = MaterialTheme.typography.labelSmall,
                                                                color = palette.muted,
                                                            )
                                                        }
                                                    }
                                                    run.summary?.takeIf { it.isNotBlank() }?.let { summary ->
                                                        Text(
                                                            text = summary.replace("·", " "),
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
                    }
                }
            }
        }
    }
}

@Composable
private fun BotScheduleChoiceChip(
    label: String,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    NeumorphSurface(
        modifier = modifier
            .heightIn(min = RemoteUi.TouchTarget)
            .semantics {
                this.selected = selected
                this.role = Role.RadioButton
            },
        shape = RemoteUi.ControlShape,
        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = 0.35f,
        enabled = enabled,
        onClick = onClick,
    ) {
        Box(
            modifier = Modifier
                .heightIn(min = RemoteUi.TouchTarget)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (selected) palette.accent else palette.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun BotScheduleTimeStepper(
    label: String,
    value: Int,
    range: IntRange,
    enabled: Boolean,
    onValueChange: (Int) -> Unit,
    tagPrefix: String,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val span = (range.last - range.first + 1).coerceAtLeast(1)
    fun wrap(v: Int): Int = range.first + ((v - range.first) % span + span) % span

    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = palette.muted,
        )
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            NeumorphSurface(
                modifier = Modifier
                    .size(RemoteUi.TouchTarget)
                    .testTag("${tagPrefix}_dec"),
                shape = RemoteUi.ControlShape,
                shadowScale = 0.35f,
                enabled = enabled,
                onClick = { onValueChange(wrap(value - 1)) },
            ) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("−", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = palette.ink)
                }
            }
            NeumorphTextField(
                value = String.format(java.util.Locale.US, "%02d", value.coerceIn(range)),
                onValueChange = { text ->
                    val digits = text.filter { it.isDigit() }.takeLast(2)
                    if (digits.isEmpty()) {
                        onValueChange(range.first)
                    } else {
                        digits.toIntOrNull()?.let { parsed ->
                            onValueChange(parsed.coerceIn(range))
                        }
                    }
                },
                enabled = enabled,
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                textStyle = MaterialTheme.typography.titleMedium.copy(
                    fontWeight = FontWeight.SemiBold,
                    textAlign = TextAlign.Center,
                ),
                modifier = Modifier
                    .width(76.dp)
                    .testTag("${tagPrefix}_input"),
            )
            NeumorphSurface(
                modifier = Modifier
                    .size(RemoteUi.TouchTarget)
                    .testTag("${tagPrefix}_inc"),
                shape = RemoteUi.ControlShape,
                shadowScale = 0.35f,
                enabled = enabled,
                onClick = { onValueChange(wrap(value + 1)) },
            ) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("+", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = palette.ink)
                }
            }
        }
    }
}

private val ONCE_DATETIME_FORMATTER: java.time.format.DateTimeFormatter =
    java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm", java.util.Locale.US)

private fun formatOnceDateTimeInput(epochMs: Long, timezone: String): String {
    val zone = runCatching { java.time.ZoneId.of(timezone.trim()) }.getOrNull() ?: java.time.ZoneId.systemDefault()
    return ONCE_DATETIME_FORMATTER.format(java.time.Instant.ofEpochMilli(epochMs).atZone(zone))
}

private fun parseOnceDateTimeInput(raw: String, timezone: String): Long? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    val zone = runCatching { java.time.ZoneId.of(timezone.trim()) }.getOrNull() ?: java.time.ZoneId.systemDefault()
    return runCatching {
        java.time.LocalDateTime.parse(trimmed, ONCE_DATETIME_FORMATTER).atZone(zone).toInstant().toEpochMilli()
    }.getOrNull()
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun BotScheduleEditorSheet(
    state: RemoteState,
    snap: HostBotSnapshotUi?,
    initial: BotScheduleUi?,
    onDismiss: () -> Unit,
    onSave: (BotScheduleUpsertDraft) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val defaultTz = remember {
        val raw = java.util.TimeZone.getDefault().id.trim()
        val m = Regex("^(?:GMT|UTC)([+-]\\d{2}:\\d{2})$", RegexOption.IGNORE_CASE).matchEntire(raw)
        when {
            raw.isEmpty() -> "UTC"
            m != null -> if (m.groupValues[1] == "+00:00" || m.groupValues[1] == "-00:00") "UTC" else m.groupValues[1]
            else -> raw
        }
    }
    var name by rememberSaveable(initial?.id) { mutableStateOf(initial?.name.orEmpty()) }
    var preset by rememberSaveable(initial?.id) {
        mutableStateOf(
            when {
                initial == null -> "daily"
                initial.triggerKind == "once" || initial.preset == "once" -> "once"
                initial.preset in setOf("hourly", "daily", "weekdays", "weekly", "custom") -> initial.preset
                else -> "custom"
            },
        )
    }
    var hour by rememberSaveable(initial?.id) { mutableIntStateOf((initial?.hour ?: 9).coerceIn(0, 23)) }
    var minute by rememberSaveable(initial?.id) { mutableIntStateOf((initial?.minute ?: 0).coerceIn(0, 59)) }
    var dayOfWeek by rememberSaveable(initial?.id) { mutableIntStateOf((initial?.dayOfWeek ?: 1).coerceIn(0, 6)) }
    var timezone by rememberSaveable(initial?.id) {
        mutableStateOf(initial?.timezone?.takeIf { it.isNotBlank() } ?: defaultTz)
    }
    var cronExpression by rememberSaveable(initial?.id) {
        mutableStateOf(
            initial?.expression?.takeIf { it.isNotBlank() }
                ?: "0 9 * * 1-5",
        )
    }
    val initialOnceMs = remember(initial?.id) {
        initial?.onceAt?.takeIf { it > 0L }
            ?: ((System.currentTimeMillis() / 60_000L + 60L) * 60_000L)
    }
    var onceDateTimeText by rememberSaveable(initial?.id) {
        mutableStateOf(formatOnceDateTimeInput(initialOnceMs, initial?.timezone?.takeIf { it.isNotBlank() } ?: defaultTz))
    }
    var actionKind by rememberSaveable(initial?.id) {
        mutableStateOf(initial?.actionKind?.takeIf { it in setOf("foreman", "worker", "command") } ?: "foreman")
    }
    var promptText by rememberSaveable(initial?.id) { mutableStateOf(initial?.prompt.orEmpty()) }
    var commandText by rememberSaveable(initial?.id) { mutableStateOf(initial?.command.orEmpty()) }
    var selectedAgentKind by rememberSaveable(initial?.id) { mutableStateOf(initial?.agentKind.orEmpty()) }
    var worktreeMode by rememberSaveable(initial?.id) {
        mutableStateOf(initial?.worktreeMode?.takeIf { it == "isolated" || it == "existing" } ?: "isolated")
    }
    var cwdText by rememberSaveable(initial?.id) { mutableStateOf(initial?.cwd.orEmpty()) }
    var precheckExpanded by rememberSaveable(initial?.id) {
        mutableStateOf(!initial?.precheckCommand.isNullOrBlank())
    }
    var precheckCommandText by rememberSaveable(initial?.id) { mutableStateOf(initial?.precheckCommand.orEmpty()) }
    var pendingSaveSeq by remember { mutableIntStateOf(-1) }

    LaunchedEffect(state.botResultSequence) {
        if (pendingSaveSeq >= 0 && state.botResultSequence > pendingSaveSeq) {
            pendingSaveSeq = -1
            val status = state.botLastResultStatus
            if (status == "applied" || status == "unchanged") {
                onDismiss()
            }
        }
    }

    val directoryCandidates = remember(snap?.projectDirs, snap?.knownDirectories, snap?.deskDigest?.recentWorkspaces) {
        val scoped = snap?.projectDirs.orEmpty().map { it.trim() }.filter { it.isNotEmpty() }
        if (scoped.isNotEmpty()) {
            scoped.distinct()
        } else {
            (snap?.knownDirectories.orEmpty() + snap?.deskDigest?.recentWorkspaces.orEmpty().map { it.repoPath })
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .distinct()
        }
    }
    val workerAgents = remember(snap?.availableAgents, initial?.agentKind) {
        buildList {
            snap?.availableAgents.orEmpty().forEach { k ->
                val trimmed = k.trim()
                if (trimmed.isNotEmpty() && trimmed !in this) add(trimmed)
            }
            initial?.agentKind?.trim()?.takeIf { it.isNotEmpty() && it !in this }?.let(::add)
        }
    }

    val controlsEnabled = state.e2eReady && !state.botBusy
    val parsedOnceMs = remember(onceDateTimeText, timezone) { parseOnceDateTimeInput(onceDateTimeText, timezone) }
    val triggerValid = when (preset) {
        "once" -> parsedOnceMs != null && parsedOnceMs > 0L
        "custom" -> cronExpression.trim().isNotEmpty() && timezone.trim().isNotEmpty()
        else -> hour in 0..23 && minute in 0..59 && timezone.trim().isNotEmpty()
    }
    val actionValid = when (actionKind) {
        "command" -> commandText.trim().isNotEmpty()
        else -> promptText.trim().isNotEmpty()
    }
    val canSave = controlsEnabled && name.trim().isNotEmpty() && triggerValid && actionValid

    OrbisBottomSheet(
        onDismissRequest = onDismiss,
        maxHeightFraction = 0.90f,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 16.dp, bottom = 24.dp)
                .testTag("bot_schedule_editor_sheet"),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = if (initial == null) L10n.tr("新建定时任务") else L10n.tr("编辑定时任务"),
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.ink,
                    modifier = Modifier.weight(1f),
                )
                NeumorphIconButton(
                    onClick = onDismiss,
                    icon = OrbisSymbols.Close,
                    contentDescription = L10n.tr("关闭"),
                    compact = true,
                    modifier = Modifier.testTag("bot_schedule_editor_close"),
                )
            }

            // Live Chronometer Preview Banner (Recessed Porcelain Well)
            NeumorphSurface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                style = NeumorphStyle.Pressed,
                shadowScale = 0.34f,
                contentPadding = 0.dp,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        text = when (preset) {
                            "once" -> L10n.tr("单次")
                            "custom" -> "CRON"
                            "hourly" -> String.format(java.util.Locale.US, ":%02d", minute)
                            else -> String.format(java.util.Locale.US, "%02d:%02d", hour, minute)
                        },
                        style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.accent,
                    )
                    Box(Modifier.width(1.dp).height(22.dp).background(palette.hairline))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = when (preset) {
                                "hourly" -> L10n.tr("每小时")
                                "daily" -> L10n.tr("每天")
                                "weekdays" -> L10n.tr("工作日")
                                "weekly" -> listOf(L10n.tr("周日"), L10n.tr("周一"), L10n.tr("周二"), L10n.tr("周三"), L10n.tr("周四"), L10n.tr("周五"), L10n.tr("周六"))[dayOfWeek.coerceIn(0, 6)]
                                "once" -> L10n.tr("单次")
                                else -> L10n.tr("自定义 Cron")
                            },
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.ink,
                        )
                        Text(
                            text = botScheduleModeLabel(actionKind),
                            style = MaterialTheme.typography.labelSmall,
                            color = palette.muted,
                        )
                    }
                }
            }

            Column(
                modifier = Modifier
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                NeumorphTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(L10n.tr("任务名称")) },
                    singleLine = true,
                    enabled = controlsEnabled,
                    modifier = Modifier.fillMaxWidth().testTag("bot_schedule_name_input"),
                )

                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        L10n.tr("触发频率"),
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.muted,
                    )
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf(
                            "hourly" to L10n.tr("每小时"),
                            "daily" to L10n.tr("每天"),
                            "weekdays" to L10n.tr("工作日"),
                            "weekly" to L10n.tr("每周"),
                            "once" to L10n.tr("单次"),
                            "custom" to L10n.tr("自定义 Cron"),
                        ).forEach { (key, label) ->
                            BotScheduleChoiceChip(
                                label = label,
                                selected = preset == key,
                                enabled = controlsEnabled,
                                onClick = { preset = key },
                                modifier = Modifier.testTag("bot_schedule_preset_$key"),
                            )
                        }
                    }
                }

                when (preset) {
                    "hourly" -> {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                L10n.tr("触发时间"),
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.muted,
                            )
                            BotScheduleTimeStepper(
                                label = L10n.tr("分钟"),
                                value = minute,
                                range = 0..59,
                                enabled = controlsEnabled,
                                onValueChange = { minute = it },
                                tagPrefix = "bot_schedule_minute",
                            )
                        }
                    }
                    "daily", "weekdays", "weekly" -> {
                        if (preset == "weekly") {
                            // Single-Row 7-Circle Porcelain Weekday Bar (Zero 5+2 wrap!)
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                listOf(
                                    0 to L10n.tr("日"),
                                    1 to L10n.tr("一"),
                                    2 to L10n.tr("二"),
                                    3 to L10n.tr("三"),
                                    4 to L10n.tr("四"),
                                    5 to L10n.tr("五"),
                                    6 to L10n.tr("六"),
                                ).forEach { (dow, label) ->
                                    val selected = dayOfWeek == dow
                                    NeumorphSurface(
                                        modifier = Modifier
                                            .weight(1f)
                                            .heightIn(min = RemoteUi.TouchTarget)
                                            .testTag("bot_schedule_dow_$dow")
                                            .semantics {
                                                this.selected = selected
                                                this.role = Role.RadioButton
                                            },
                                        shape = CircleShape,
                                        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                        shadowScale = 0.35f,
                                        enabled = controlsEnabled,
                                        contentPadding = 0.dp,
                                        onClick = { dayOfWeek = dow },
                                    ) {
                                        Box(
                                            modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Text(
                                                text = label,
                                                style = MaterialTheme.typography.labelLarge,
                                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                                color = if (selected) palette.accent else palette.ink,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                L10n.tr("触发时间"),
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.muted,
                            )
                            // Unified Side-by-Side Porcelain Digital Clock Well (09 : 00)
                            NeumorphSurface(
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(18.dp),
                                style = NeumorphStyle.Pressed,
                                shadowScale = 0.34f,
                                contentPadding = 10.dp,
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceEvenly,
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        NeumorphSurface(
                                            modifier = Modifier.size(RemoteUi.TouchTarget).testTag("bot_schedule_hour_dec"),
                                            shape = CircleShape,
                                            shadowScale = 0.34f,
                                            enabled = controlsEnabled,
                                            contentPadding = 0.dp,
                                            onClick = { hour = (hour + 23) % 24 },
                                        ) {
                                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                                Text("−", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = palette.ink)
                                            }
                                        }
                                        Text(
                                            text = String.format(java.util.Locale.US, "%02d", hour.coerceIn(0, 23)),
                                            style = MaterialTheme.typography.headlineSmall,
                                            fontWeight = FontWeight.SemiBold,
                                            color = palette.ink,
                                            modifier = Modifier.width(38.dp).testTag("bot_schedule_hour_input"),
                                            textAlign = TextAlign.Center,
                                        )
                                        NeumorphSurface(
                                            modifier = Modifier.size(RemoteUi.TouchTarget).testTag("bot_schedule_hour_inc"),
                                            shape = CircleShape,
                                            shadowScale = 0.34f,
                                            enabled = controlsEnabled,
                                            contentPadding = 0.dp,
                                            onClick = { hour = (hour + 1) % 24 },
                                        ) {
                                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                                Text("+", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = palette.ink)
                                            }
                                        }
                                    }
                                    Text(
                                        ":",
                                        style = MaterialTheme.typography.headlineSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = palette.accent,
                                    )
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        NeumorphSurface(
                                            modifier = Modifier.size(RemoteUi.TouchTarget).testTag("bot_schedule_minute_dec"),
                                            shape = CircleShape,
                                            shadowScale = 0.34f,
                                            enabled = controlsEnabled,
                                            contentPadding = 0.dp,
                                            onClick = { minute = (minute + 59) % 60 },
                                        ) {
                                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                                Text("−", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = palette.ink)
                                            }
                                        }
                                        Text(
                                            text = String.format(java.util.Locale.US, "%02d", minute.coerceIn(0, 59)),
                                            style = MaterialTheme.typography.headlineSmall,
                                            fontWeight = FontWeight.SemiBold,
                                            color = palette.ink,
                                            modifier = Modifier.width(38.dp).testTag("bot_schedule_minute_input"),
                                            textAlign = TextAlign.Center,
                                        )
                                        NeumorphSurface(
                                            modifier = Modifier.size(RemoteUi.TouchTarget).testTag("bot_schedule_minute_inc"),
                                            shape = CircleShape,
                                            shadowScale = 0.34f,
                                            enabled = controlsEnabled,
                                            contentPadding = 0.dp,
                                            onClick = { minute = (minute + 1) % 60 },
                                        ) {
                                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                                Text("+", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = palette.ink)
                                            }
                                        }
                                    }
                                }
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                listOf(9 to 0, 12 to 0, 18 to 0, 22 to 0).forEach { (h, m) ->
                                    val active = hour == h && minute == m
                                    BotScheduleChoiceChip(
                                        label = String.format(java.util.Locale.US, "%02d:%02d", h, m),
                                        selected = active,
                                        enabled = controlsEnabled,
                                        onClick = { hour = h; minute = m },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                    }
                    "once" -> {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                L10n.tr("触发时间"),
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.muted,
                            )
                            FlowRow(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                listOf(
                                    "+1h" to 3_600_000L,
                                    "+4h" to 4 * 3_600_000L,
                                    "+24h" to 24 * 3_600_000L,
                                    "+7d" to 7 * 24 * 3_600_000L,
                                ).forEach { (chipLabel, deltaMs) ->
                                    BotScheduleChoiceChip(
                                        label = chipLabel,
                                        selected = false,
                                        enabled = controlsEnabled,
                                        onClick = {
                                            val targetMs = ((System.currentTimeMillis() + deltaMs) / 60_000L) * 60_000L
                                            onceDateTimeText = formatOnceDateTimeInput(targetMs, timezone)
                                        },
                                    )
                                }
                            }
                            NeumorphTextField(
                                value = onceDateTimeText,
                                onValueChange = { onceDateTimeText = it },
                                placeholder = { Text("YYYY-MM-DD HH:mm") },
                                singleLine = true,
                                isError = onceDateTimeText.isNotBlank() && parsedOnceMs == null,
                                enabled = controlsEnabled,
                                modifier = Modifier.fillMaxWidth().testTag("bot_schedule_once_input"),
                            )
                        }
                    }
                    "custom" -> {
                        NeumorphTextField(
                            value = cronExpression,
                            onValueChange = { cronExpression = it },
                            label = { Text(L10n.tr("Cron 表达式")) },
                            placeholder = { Text("0 9 * * 1-5") },
                            singleLine = true,
                            enabled = controlsEnabled,
                            modifier = Modifier.fillMaxWidth().testTag("bot_schedule_cron_input"),
                        )
                        NeumorphTextField(
                            value = timezone,
                            onValueChange = { timezone = it },
                            label = { Text(L10n.tr("时区")) },
                            placeholder = { Text(defaultTz) },
                            singleLine = true,
                            enabled = controlsEnabled,
                            modifier = Modifier.fillMaxWidth().testTag("bot_schedule_timezone_input"),
                        )
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        L10n.tr("执行方式"),
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.muted,
                    )
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf(
                            "foreman" to L10n.tr("唤醒总管"),
                            "worker" to L10n.tr("直派工人"),
                            "command" to L10n.tr("脚本命令"),
                        ).forEach { (kind, label) ->
                            BotScheduleChoiceChip(
                                label = label,
                                selected = actionKind == kind,
                                enabled = controlsEnabled,
                                onClick = { actionKind = kind },
                                modifier = Modifier.testTag("bot_schedule_action_$kind"),
                            )
                        }
                    }
                }

                if (actionKind == "foreman" || actionKind == "worker") {
                    NeumorphTextField(
                        value = promptText,
                        onValueChange = { promptText = it },
                        label = { Text(L10n.tr("任务指令")) },
                        minLines = 3,
                        maxLines = 6,
                        enabled = controlsEnabled,
                        modifier = Modifier.fillMaxWidth().testTag("bot_schedule_prompt_input"),
                    )
                }

                if (actionKind == "worker") {
                    if (workerAgents.isNotEmpty()) {
                        FlowRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            BotScheduleChoiceChip(
                                label = L10n.tr("自动"),
                                selected = selectedAgentKind.isBlank(),
                                enabled = controlsEnabled,
                                onClick = { selectedAgentKind = "" },
                                modifier = Modifier.testTag("bot_schedule_agent_auto"),
                            )
                            workerAgents.forEach { agent ->
                                BotScheduleChoiceChip(
                                    label = agentTitle(agent),
                                    selected = selectedAgentKind == agent,
                                    enabled = controlsEnabled,
                                    onClick = { selectedAgentKind = agent },
                                    modifier = Modifier.testTag("bot_schedule_agent_$agent"),
                                )
                            }
                        }
                    }
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        BotScheduleChoiceChip(
                            label = L10n.tr("隔离工作树"),
                            selected = worktreeMode == "isolated",
                            enabled = controlsEnabled,
                            onClick = { worktreeMode = "isolated" },
                            modifier = Modifier.testTag("bot_schedule_worktree_isolated"),
                        )
                        BotScheduleChoiceChip(
                            label = L10n.tr("复用当前目录"),
                            selected = worktreeMode == "existing",
                            enabled = controlsEnabled,
                            onClick = { worktreeMode = "existing" },
                            modifier = Modifier.testTag("bot_schedule_worktree_existing"),
                        )
                    }
                }

                if (actionKind == "command") {
                    NeumorphTextField(
                        value = commandText,
                        onValueChange = { commandText = it },
                        label = { Text(L10n.tr("执行命令")) },
                        minLines = 2,
                        maxLines = 5,
                        enabled = controlsEnabled,
                        modifier = Modifier.fillMaxWidth().testTag("bot_schedule_command_input"),
                    )
                }

                if (actionKind == "worker" || actionKind == "command") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            L10n.tr("工作目录"),
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.muted,
                        )
                        if (directoryCandidates.isNotEmpty()) {
                            FlowRow(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                BotScheduleChoiceChip(
                                    label = L10n.tr("自动"),
                                    selected = cwdText.isBlank(),
                                    enabled = controlsEnabled,
                                    onClick = { cwdText = "" },
                                )
                                directoryCandidates.forEach { dir ->
                                    BotScheduleChoiceChip(
                                        label = botPathBasename(dir),
                                        selected = cwdText.trim() == dir,
                                        enabled = controlsEnabled,
                                        onClick = { cwdText = dir },
                                    )
                                }
                            }
                        }
                        NeumorphTextField(
                            value = cwdText,
                            onValueChange = { cwdText = it },
                            placeholder = { Text(directoryCandidates.firstOrNull() ?: snap?.homeDir.orEmpty()) },
                            singleLine = true,
                            enabled = controlsEnabled,
                            modifier = Modifier.fillMaxWidth().testTag("bot_schedule_cwd_input"),
                        )
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = RemoteUi.TouchTarget)
                            .clip(RemoteUi.ControlShape)
                            .clickable(role = Role.Button) { precheckExpanded = !precheckExpanded }
                            .padding(vertical = 8.dp)
                            .testTag("bot_schedule_precheck_toggle"),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = (if (precheckExpanded) "▾ " else "▸ ") + L10n.tr("前置检查（可选）"),
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.muted,
                        )
                    }
                    AnimatedVisibility(visible = precheckExpanded) {
                        NeumorphTextField(
                            value = precheckCommandText,
                            onValueChange = { precheckCommandText = it },
                            label = { Text(L10n.tr("前置检查命令")) },
                            minLines = 1,
                            maxLines = 3,
                            enabled = controlsEnabled,
                            modifier = Modifier.fillMaxWidth().testTag("bot_schedule_precheck_input"),
                        )
                    }
                }

                if (!state.botError.isNullOrBlank()) {
                    Text(
                        text = state.botError,
                        style = MaterialTheme.typography.labelMedium,
                        color = palette.danger,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                    )
                }
            }

            HorizontalDivider(thickness = 1.dp, color = palette.hairline.copy(alpha = 0.55f))
            Row(
                modifier = Modifier.fillMaxWidth().navigationBarsPadding(),
                horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End),
            ) {
                NeumorphTextButton(
                    text = L10n.tr("取消"),
                    onClick = onDismiss,
                    dismissOnClick = false,
                    modifier = Modifier.testTag("bot_schedule_cancel"),
                )
                NeumorphTextButton(
                    text = L10n.tr("保存"),
                    onClick = {
                        val isEditing = initial != null
                        val isOnce = preset == "once"
                        val resolvedTz = timezone.trim().ifEmpty { defaultTz }
                        val resolvedExpr = when {
                            isOnce -> if (isEditing) "" else null
                            preset == "custom" -> cronExpression.trim()
                            else -> botSchedulePresetCronExpression(preset, hour, minute, dayOfWeek)
                        }
                        val draft = BotScheduleUpsertDraft(
                            id = initial?.id,
                            name = name.trim(),
                            enabled = initial?.enabled ?: true,
                            triggerKind = if (isOnce) "once" else "recurring",
                            expression = resolvedExpr,
                            onceAt = if (isOnce) parsedOnceMs else null,
                            timezone = resolvedTz,
                            preset = preset,
                            hour = if (!isOnce && preset != "custom" && preset != "hourly") hour else null,
                            minute = if (!isOnce && preset != "custom") minute else null,
                            dayOfWeek = if (preset == "weekly") dayOfWeek else null,
                            deleteAfterRun = if (isOnce) initial?.deleteAfterRun else null,
                            actionKind = actionKind,
                            prompt = if (actionKind == "command") (if (isEditing) "" else null) else promptText.trim(),
                            command = if (actionKind == "command") commandText.trim() else (if (isEditing) "" else null),
                            cwd = if (actionKind == "foreman") (if (isEditing) "" else null) else cwdText.trim().ifEmpty { if (isEditing) "" else null },
                            agentKind = if (actionKind == "worker") selectedAgentKind.trim().ifEmpty { if (isEditing) "" else null } else (if (isEditing) "" else null),
                            model = if (actionKind == "worker") initial?.model else null,
                            thinking = if (actionKind == "worker") initial?.thinking else null,
                            worktreeMode = if (actionKind == "worker") worktreeMode else null,
                            readOnly = if (actionKind == "worker") initial?.readOnly else null,
                            timeoutSeconds = initial?.timeoutSeconds,
                            notifyOnFailure = initial?.notifyOnFailure,
                            precheckCommand = precheckCommandText.trim().ifEmpty { if (isEditing) "" else null },
                            precheckCwd = if (precheckCommandText.trim().isNotEmpty()) initial?.precheckCwd else null,
                            precheckTimeoutSeconds = initial?.precheckTimeoutSeconds,
                            missedRunGraceMinutes = initial?.missedRunGraceMinutes,
                        )
                        pendingSaveSeq = state.botResultSequence
                        onSave(draft)
                    },
                    enabled = canSave,
                    filled = true,
                    dismissOnClick = false,
                    modifier = Modifier.testTag("bot_schedule_save"),
                )
            }
        }
    }
}
