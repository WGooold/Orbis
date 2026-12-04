package com.orbising.orbis

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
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
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.lerp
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
import com.orbising.orbis.NeumorphDialog as AlertDialog
import com.orbising.orbis.OrbisActionIcon as Icon

/** Distinct concierge accent for Orbis Bot, separate from per-CLI coding agent accents. */
internal fun orbisBotAccent(darkTheme: Boolean): Color =
    if (darkTheme) Color(0xFFA3A7FF) else Color(0xFF4A43A8)

@Composable
internal fun rememberOrbisBotAccent(): Color = orbisBotAccent(LocalOrbisDarkTheme.current)

@Composable
internal fun OrbisBotTheme(brand: AgentBrand, content: @Composable () -> Unit) {
    val dark = LocalOrbisDarkTheme.current
    val botAccent = orbisBotAccent(dark)
    AgentTheme(brand) {
        val colors = MaterialTheme.colorScheme
        MaterialTheme(
            colorScheme = colors.copy(
                primary = botAccent,
                onPrimary = if (dark) Color(0xFF17192B) else Color.White,
                primaryContainer = lerp(colors.surface, botAccent, 0.14f),
                onPrimaryContainer = botAccent,
            ),
            content = content,
        )
    }
}

internal fun botStatusSummary(snap: HostBotSnapshotUi?): String {
    if (snap == null) return L10n.tr("空闲")
    if (snap.needsYouCount > 0) return L10n.tr("{0} 个等待审批", snap.needsYouCount)
    if (snap.runningCount > 0) return L10n.tr("在途任务 {0} 项", snap.runningCount)
    if (snap.status == "running") return L10n.tr("运行中")
    return snap.agentKind ?: L10n.tr("空闲")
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

@Composable
internal fun OrbisBotAvatarBadge(
    status: String,
    palette: OrbisPalette,
    size: Dp = 38.dp,
    modifier: Modifier = Modifier,
) {
    val botAccent = rememberOrbisBotAccent()
    val dotColor = when (status) {
        "needs_you" -> palette.warning
        "running", "completed" -> palette.success
        "failed" -> palette.danger
        else -> botAccent.copy(alpha = 0.65f)
    }
    val shape = RoundedCornerShape(size * 0.32f)
    Box(modifier.size(size), contentAlignment = Alignment.Center) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .clip(shape)
                .background(
                    Brush.linearGradient(
                        listOf(
                            botAccent.copy(alpha = 0.20f),
                            botAccent.copy(alpha = 0.09f),
                        ),
                    ),
                )
                .border(1.dp, botAccent.copy(alpha = 0.30f), shape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                OrbisSymbols.Bot,
                contentDescription = null,
                tint = botAccent,
                modifier = Modifier.size(size * 0.56f),
            )
        }
        Box(
            modifier = Modifier
                .align(Alignment.BottomEnd)
                .offset(x = 2.dp, y = 2.dp)
                .size(12.dp)
                .clip(CircleShape)
                .background(MaterialTheme.colorScheme.surface)
                .padding(2.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
    }
}

@Composable
private fun BotConsoleChip(
    label: String,
    tint: Color,
    containerColor: Color,
    borderColor: Color,
    onClick: (() -> Unit)? = null,
    leading: (@Composable () -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(999.dp)
    Row(
        modifier = modifier
            .height(26.dp)
            .clip(shape)
            .background(containerColor)
            .border(1.dp, borderColor, shape)
            .then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier)
            .padding(horizontal = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        leading?.invoke()
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Medium,
            color = tint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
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
    sharedWorkspaceOpen: Boolean = false,
    sharedWorkspaceUnreadBadge: Boolean = false,
    onToggleSharedWorkspace: (() -> Unit)? = null,
    onOpenHistory: (() -> Unit)? = null,
    onOpenDownloads: () -> Unit = {},
    activeDownloadCount: Int = 0,
    downloadModifier: Modifier = Modifier,
    onOpenModelConfig: (() -> Unit)? = null,
    onOpenBotSettings: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val botAccent = rememberOrbisBotAccent()
    val snap = state.botSnapshot
    val agentKind = snap?.agentKind ?: runtime?.agentKind
    val brand = agentBrand(agentKind)
    val effectiveStatus = snap?.status ?: runtime?.status ?: "idle"

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(
                Brush.verticalGradient(
                    listOf(
                        botAccent.copy(alpha = 0.09f),
                        botAccent.copy(alpha = 0.025f),
                    ),
                ),
            ),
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
                    OrbisBotAvatarBadge(status = effectiveStatus, palette = palette, size = 38.dp)
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                snap?.name ?: "Bot",
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                L10n.tr("总管"),
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = botAccent,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(botAccent.copy(alpha = 0.13f))
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                                maxLines = 1,
                            )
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
                if (state.supportsSharedWorkspace && onToggleSharedWorkspace != null) {
                    Box {
                        NeumorphIconButton(
                            onClick = onToggleSharedWorkspace,
                            icon = if (sharedWorkspaceOpen) OrbisSymbols.FolderFill else OrbisSymbols.Folder,
                            contentDescription = L10n.tr("共享工作区"),
                            tint = if (sharedWorkspaceOpen) botAccent else null,
                            size = 40.dp,
                        )
                        if (sharedWorkspaceUnreadBadge && !sharedWorkspaceOpen) {
                            Box(
                                Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(top = 8.dp, end = 8.dp)
                                    .size(8.dp)
                                    .background(botAccent, CircleShape),
                            )
                        }
                    }
                }
                if (onOpenHistory != null) {
                    NeumorphIconButton(
                        onClick = onOpenHistory,
                        icon = OrbisSymbols.History,
                        contentDescription = L10n.tr("历史与分支"),
                        size = 40.dp,
                    )
                }
                DownloadStatusButton(
                    activeCount = activeDownloadCount,
                    enabled = state.hostId != null,
                    onClick = onOpenDownloads,
                    modifier = downloadModifier.testTag("orbis-bot-downloads"),
                )
                NeumorphIconButton(
                    onClick = onOpenBotSettings,
                    icon = OrbisSymbols.Tune,
                    contentDescription = L10n.tr("Bot 设置"),
                    enabled = state.e2eReady,
                    tint = botAccent,
                    size = 40.dp,
                    modifier = Modifier.testTag("orbis-bot-settings"),
                )
            },
        )

        // Persistent Bot capability & console status rail so the Bot console is unmistakably distinct even when idle.
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(start = 16.dp, end = 16.dp, bottom = 10.dp)
                .testTag("orbis-bot-console-rail"),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (!agentKind.isNullOrBlank()) {
                BotConsoleChip(
                    label = brand.title,
                    tint = brand.accent(),
                    containerColor = palette.material.lift,
                    borderColor = botAccent.copy(alpha = 0.16f),
                    onClick = onOpenBotSettings,
                    leading = { AgentIcon(brand, Modifier.size(13.dp)) },
                    modifier = Modifier.testTag("orbis-bot-agent-pill"),
                )
            }
            if (snap != null) {
                BotConsoleChip(
                    label = if (snap.allowApprovalDelegation) L10n.tr("代批已开") else L10n.tr("手动审批"),
                    tint = if (snap.allowApprovalDelegation) botAccent else palette.muted,
                    containerColor = if (snap.allowApprovalDelegation) botAccent.copy(alpha = 0.11f) else palette.material.lift,
                    borderColor = if (snap.allowApprovalDelegation) botAccent.copy(alpha = 0.24f) else palette.faint.copy(alpha = 0.35f),
                    onClick = onOpenBotSettings,
                )
                if (snap.lookAroundEnabled) {
                    val hours = (snap.lookAroundIntervalMinutes / 60).coerceAtLeast(1)
                    BotConsoleChip(
                        label = L10n.tr("每 {0}h 巡检", hours),
                        tint = botAccent,
                        containerColor = botAccent.copy(alpha = 0.11f),
                        borderColor = botAccent.copy(alpha = 0.24f),
                        onClick = onOpenBotSettings,
                    )
                } else if (snap.autoTidyUp) {
                    BotConsoleChip(
                        label = L10n.tr("自动整理记忆"),
                        tint = palette.muted,
                        containerColor = palette.material.lift,
                        borderColor = palette.faint.copy(alpha = 0.35f),
                        onClick = onOpenBotSettings,
                    )
                }
                if (snap.items.isEmpty()) {
                    BotConsoleChip(
                        label = L10n.tr("在途任务 0 项"),
                        tint = palette.muted,
                        containerColor = palette.material.lift,
                        borderColor = palette.faint.copy(alpha = 0.35f),
                    )
                }
            }
        }
        HorizontalDivider(thickness = 1.dp, color = botAccent.copy(alpha = 0.14f))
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
    val botAccent = rememberOrbisBotAccent()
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

    NeumorphSurface(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .border(1.dp, botAccent.copy(alpha = 0.22f), RoundedCornerShape(14.dp))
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
                        color = botAccent,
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
                            else -> item.agentKind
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
                                        item.agentKind,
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
    onOpenDownloads: () -> Unit,
    onOpenWorkerItem: (BotDispatchItemUi) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val botAccent = rememberOrbisBotAccent()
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

    val activeDownloadCount = remember(state.downloads) {
        state.downloads.values.count { it.status == "queued" || it.status == "downloading" }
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

    val dockShape = RoundedCornerShape(topStart = 22.dp, topEnd = 22.dp)
    val dockColor = lerp(MaterialTheme.colorScheme.surface, botAccent, 0.055f)

    OrbisBotTheme(agentBrand(snap?.agentKind)) {
        Scaffold(
            modifier = Modifier.fillMaxSize().testTag("orbis-bot-workspace"),
            topBar = {
                Column {
                    OrbisBotTopBar(
                        state = state,
                        runtime = null,
                        onOpenDownloads = onOpenDownloads,
                        activeDownloadCount = activeDownloadCount,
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
                    shape = dockShape,
                    color = dockColor,
                    border = BorderStroke(1.dp, botAccent.copy(alpha = 0.16f)),
                ) {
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
                            tint = if (canSendCold) botAccent else palette.faint,
                            modifier = Modifier.padding(bottom = 4.dp).testTag("orbis-bot-cold-send"),
                        )
                    }
                }
            },
        ) { innerPadding ->
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        Brush.verticalGradient(
                            listOf(
                                botAccent.copy(alpha = 0.055f),
                                Color.Transparent,
                            ),
                        ),
                    )
                    .padding(innerPadding)
                    .padding(horizontal = 24.dp),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    if (waking) {
                        OrbisBotAvatarBadge(status = "running", palette = palette, size = 60.dp)
                        CircularProgressIndicator(
                            modifier = Modifier.size(22.dp),
                            strokeWidth = 2.5.dp,
                            color = botAccent,
                        )
                        Text(
                            L10n.tr("正在唤醒 {0}…", snap?.name ?: "Bot"),
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.ink,
                            textAlign = TextAlign.Center,
                        )
                    } else if (!state.botError.isNullOrBlank()) {
                        OrbisBotAvatarBadge(status = "failed", palette = palette, size = 60.dp)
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
                        OrbisBotAvatarBadge(status = "idle", palette = palette, size = 64.dp)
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
                                            .border(1.dp, botAccent.copy(alpha = 0.16f), RoundedCornerShape(14.dp)),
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
    val botAccent = rememberOrbisBotAccent()
    val snap = state.botSnapshot
    var selectedAgent by rememberSaveable { mutableStateOf("") }
    var allowApprovalDelegation by rememberSaveable { mutableStateOf(false) }
    var autoTidyUp by rememberSaveable { mutableStateOf(true) }
    var lookAroundEnabled by rememberSaveable { mutableStateOf(false) }
    var lookAroundIntervalMinutes by rememberSaveable { mutableIntStateOf(120) }
    var soulText by rememberSaveable { mutableStateOf("") }
    var memoryText by rememberSaveable { mutableStateOf("") }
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
                allowApprovalDelegation = snap.allowApprovalDelegation
                autoTidyUp = snap.autoTidyUp
                lookAroundEnabled = snap.lookAroundEnabled
                lookAroundIntervalMinutes = snap.lookAroundIntervalMinutes
                soulText = snap.soul; memoryText = snap.memory; loadedRevision = snap.revision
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
    OrbisBottomSheet(onDismissRequest = onDismiss, maxHeightFraction = 0.92f) {
        Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 24.dp).testTag("orbis-bot-settings-sheet"), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(L10n.tr("Bot 设置"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold, color = palette.ink, modifier = Modifier.weight(1f))
                NeumorphIconButton(onClick = onDismiss, icon = OrbisSymbols.Close, contentDescription = L10n.tr("关闭"), compact = true)
            }
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                val agents = snap?.availableAgents.orEmpty()
                if (agents.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(L10n.tr("承载 Agent"), style = MaterialTheme.typography.labelLarge, color = palette.muted)
                        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            agents.forEach { kind ->
                                val chosen = selectedAgent == kind
                                NeumorphSurface(
                                    Modifier.heightIn(min = RemoteUi.TouchTarget).testTag("orbis-bot-agent-$kind").semantics { selected = chosen },
                                    shape = RemoteUi.ControlShape, style = if (chosen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                    shadowScale = 0.45f, onClick = { selectedAgent = kind },
                                ) {
                                    Box(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), contentAlignment = Alignment.Center) {
                                        Text(kind, style = MaterialTheme.typography.labelLarge, fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal, color = if (chosen) botAccent else palette.muted)
                                    }
                                }
                            }
                        }
                    }
                }
                NeumorphSurface(modifier = Modifier.fillMaxWidth(), shape = RemoteUi.ControlShape, contentPadding = 14.dp) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(L10n.tr("允许 Bot 代批权限"), style = MaterialTheme.typography.labelLarge, color = palette.ink, modifier = Modifier.weight(1f))
                        androidx.compose.material3.Switch(
                            checked = allowApprovalDelegation,
                            onCheckedChange = { allowApprovalDelegation = it },
                            modifier = Modifier.testTag("orbis-bot-approval-delegation"),
                        )
                    }
                }
                NeumorphSurface(modifier = Modifier.fillMaxWidth(), shape = RemoteUi.ControlShape, contentPadding = 14.dp) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(L10n.tr("自动整理记忆"), style = MaterialTheme.typography.labelLarge, color = palette.ink, modifier = Modifier.weight(1f))
                        androidx.compose.material3.Switch(
                            checked = autoTidyUp,
                            onCheckedChange = { autoTidyUp = it },
                            modifier = Modifier.testTag("orbis-bot-auto-tidy"),
                        )
                    }
                }
                NeumorphSurface(modifier = Modifier.fillMaxWidth(), shape = RemoteUi.ControlShape, contentPadding = 14.dp) {
                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Text(L10n.tr("定时巡检"), style = MaterialTheme.typography.labelLarge, color = palette.ink, modifier = Modifier.weight(1f))
                            androidx.compose.material3.Switch(
                                checked = lookAroundEnabled,
                                onCheckedChange = { lookAroundEnabled = it },
                                modifier = Modifier.testTag("orbis-bot-look-around"),
                            )
                        }
                        if (lookAroundEnabled) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                listOf(60 to "1 小时", 120 to "2 小时", 240 to "4 小时").forEach { (mins, label) ->
                                    val chosen = lookAroundIntervalMinutes == mins
                                    NeumorphSurface(
                                        Modifier.testTag("orbis-bot-look-interval-$mins").semantics { selected = chosen },
                                        shape = RemoteUi.ControlShape,
                                        style = if (chosen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                        shadowScale = 0.45f,
                                        onClick = { lookAroundIntervalMinutes = mins },
                                    ) {
                                        Box(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), contentAlignment = Alignment.Center) {
                                            Text(L10n.tr(label), style = MaterialTheme.typography.labelMedium, fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal, color = if (chosen) botAccent else palette.muted)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                NeumorphTextField(soulText, { soulText = it }, modifier = Modifier.testTag("orbis-bot-soul-input"), label = { Text(L10n.tr("行事准则")) }, minLines = 4, maxLines = 8, enabled = state.e2eReady && !state.botBusy)
                NeumorphTextField(memoryText, { memoryText = it }, modifier = Modifier.testTag("orbis-bot-memory-input"), label = { Text(L10n.tr("长期记忆")) }, minLines = 4, maxLines = 8, enabled = state.e2eReady && !state.botBusy)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End)) {
                    NeumorphTextButton(
                        L10n.tr("开启新对话"),
                        { confirmResetOpen = true },
                        modifier = Modifier.testTag("orbis-bot-reset"),
                        enabled = state.e2eReady && !state.botBusy && snap != null,
                        dismissOnClick = false,
                    )
                    NeumorphTextButton(
                        L10n.tr("保存 Bot 设置"),
                        {
                            snap?.let {
                                pendingSaveFromRevision = it.revision
                                model.configureHostBot(it.revision, selectedAgent.ifBlank { null }, soulText, memoryText, allowApprovalDelegation, autoTidyUp, lookAroundEnabled, lookAroundIntervalMinutes)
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
