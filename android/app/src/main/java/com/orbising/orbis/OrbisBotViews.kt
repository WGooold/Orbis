package com.orbising.orbis

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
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
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.orbising.orbis.NeumorphDialog as AlertDialog
import com.orbising.orbis.OrbisActionIcon as Icon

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
    val snap = state.botSnapshot
    val agentKind = snap?.agentKind ?: runtime?.agentKind
    val brand = agentBrand(agentKind)
    TopAppBar(
        title = {
            Column(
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
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OrbisBotStatusDot(status = snap?.status ?: runtime?.status ?: "idle", palette = palette)
                    Text(
                        snap?.name ?: "Bot",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (!agentKind.isNullOrBlank()) {
                        Row(
                            modifier = Modifier
                                .background(palette.material.lift, RoundedCornerShape(8.dp))
                                .clickable(role = Role.Button, onClick = onOpenBotSettings)
                                .padding(horizontal = 8.dp, vertical = 2.dp)
                                .testTag("orbis-bot-agent-pill"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            AgentIcon(brand, Modifier.size(14.dp))
                            Text(
                                brand.title,
                                style = MaterialTheme.typography.labelSmall,
                                color = brand.accent(),
                                maxLines = 1,
                            )
                        }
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
        },
        actions = {
            if (state.supportsSharedWorkspace && onToggleSharedWorkspace != null) {
                Box {
                    NeumorphIconButton(
                        onClick = onToggleSharedWorkspace,
                        icon = if (sharedWorkspaceOpen) OrbisSymbols.FolderFill else OrbisSymbols.Folder,
                        contentDescription = L10n.tr("共享工作区"),
                        tint = if (sharedWorkspaceOpen) MaterialTheme.colorScheme.primary else null,
                        size = 40.dp,
                    )
                    if (sharedWorkspaceUnreadBadge && !sharedWorkspaceOpen) {
                        Box(
                            Modifier
                                .align(Alignment.TopEnd)
                                .padding(top = 8.dp, end = 8.dp)
                                .size(8.dp)
                                .background(MaterialTheme.colorScheme.primary, CircleShape),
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
                size = 40.dp,
                modifier = Modifier.testTag("orbis-bot-settings"),
            )
        },
    )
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

    NeumorphSurface(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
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
        AgentTheme(agentBrand(activeBotRuntime.agentKind ?: snap?.agentKind)) {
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

    fun sendColdMessage() {
        val trimmed = coldInput.trim()
        if (trimmed.isEmpty() || !state.e2eReady || state.botBusy) return
        coldInput = ""
        model.openHostBot(trimmed)
    }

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
            Surface(Modifier.imePadding()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .navigationBarsPadding()
                        .padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 12.dp),
                    verticalAlignment = Alignment.Bottom,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    NeumorphTextField(
                        value = coldInput,
                        onValueChange = { coldInput = it },
                        modifier = Modifier.weight(1f).testTag("orbis-bot-cold-input"),
                        placeholder = { Text(L10n.tr("给 Bot 发消息…")) },
                        minLines = 1,
                        maxLines = 5,
                        enabled = state.e2eReady && !state.botBusy,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(onSend = { sendColdMessage() }),
                    )
                    NeumorphIconButton(
                        onClick = ::sendColdMessage,
                        icon = OrbisSymbols.ArrowUpward,
                        contentDescription = L10n.tr("发送"),
                        enabled = canSendCold,
                        tint = if (canSendCold) palette.accent else palette.faint,
                        modifier = Modifier.padding(bottom = 4.dp).testTag("orbis-bot-cold-send"),
                    )
                }
            }
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(horizontal = 32.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (waking) {
                    CircularProgressIndicator(modifier = Modifier.size(28.dp), strokeWidth = 2.5.dp)
                    Text(
                        L10n.tr("正在唤醒 Bot…"),
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.ink,
                        textAlign = TextAlign.Center,
                    )
                } else if (!state.botError.isNullOrBlank()) {
                    Icon(
                        OrbisSymbols.Bot,
                        contentDescription = null,
                        tint = palette.danger,
                        modifier = Modifier.size(40.dp),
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
                    Icon(
                        OrbisSymbols.Bot,
                        contentDescription = null,
                        tint = palette.muted,
                        modifier = Modifier.size(40.dp),
                    )
                    Text(
                        L10n.tr("发送消息即可唤醒 Bot"),
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.ink,
                        textAlign = TextAlign.Center,
                    )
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
                                        Text(kind, style = MaterialTheme.typography.labelLarge, fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal, color = if (chosen) palette.accent else palette.muted)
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
                                            Text(L10n.tr(label), style = MaterialTheme.typography.labelMedium, fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal, color = if (chosen) palette.accent else palette.muted)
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
