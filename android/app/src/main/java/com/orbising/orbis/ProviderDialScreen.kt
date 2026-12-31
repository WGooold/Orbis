package com.orbising.orbis

import android.animation.ValueAnimator
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.animation.core.*
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.state.ToggleableState
import kotlinx.coroutines.delay
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.ui.input.key.*
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import kotlinx.coroutines.CoroutineStart
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlin.math.*

/** Browsing is local. Only the settled primary action may request a provider change. */
@Composable
internal fun ProviderDialScreen(state: RemoteState, hosts: List<HostSnapshot>, onSelectHost: (String) -> Unit,
    onLoad: (String) -> Unit, onEnable: (AgentProvider, String?) -> Unit,
    onQuerySubscription: (AgentProvider, String?) -> Unit, showBack: Boolean = true,
    onAgentEnabled: (String?, String, Boolean, AgentDialReview?, Long?) -> Unit = { _, _, _, _, _ -> },
    onAgentRefresh: (String?) -> Unit = {}, onDismissAgentReview: (String?, AgentDialReview) -> Unit = { _, _ -> },
    onOpenExtensions: (() -> Unit)? = null) {
    val active = LocalPageActive.current
    var chosenKind by rememberSaveable(state.hostId) { mutableStateOf("") }
    var previewId by rememberSaveable(state.hostId, chosenKind) { mutableStateOf("") }
    var moving by remember(state.hostId) { mutableStateOf(false) }
    var hostMenu by remember { mutableStateOf(false) }
    var pending by remember { mutableStateOf<Pair<String, AgentProvider>?>(null) }
    val hostId = state.hostId
    val connected = hostId != null && state.e2eReady && state.connection == RelayConnection.ONLINE
    // Offline management facts never feed launch/catalog policy; they are cached for this dial only.
    val rows = if (connected && state.agentEnablementRevision != null) state.agentEnablementRows else state.agentDial.cached?.rows.orEmpty()
    val managed = state.agentEnablementAvailable || state.agentDial.cached != null
    val kinds = if (managed) {
        orderedAgentDialKinds(rows)
    } else {
        legacyAgentDialKinds(state.supportedAgents, state.launchableAgents) ?: DIAL_PROVIDER_GROUPS
    }
    val kind = chosenKind.takeIf { it in kinds } ?: kinds.firstOrNull().orEmpty()
    LaunchedEffect(hostId, kinds) {
        if (kinds.isNotEmpty() && chosenKind !in kinds) {
            chosenKind = kinds.first()
        }
    }
    val row = rows.firstOrNull { it.kind == kind }
    val group = agentDialProviderGroup(kind)
    val label = row?.label ?: desktopAgentTitle(kind) ?: knownAgentBrand(kind)?.title ?: kind
    val on = !managed || row?.enabled == true
    val sourceStatus = state.dialSourceStatus(kind, row, connected)
    val write = state.agentDial.pending(kind)
    val queued = write != null && state.agentDial.inFlight?.choice != write
    val visualOn = state.agentDial.visualEnabled(kind, on)
    var lastProfiles by remember(hostId, kind) { mutableStateOf(emptyList<AgentProvider>()) }
    val providers = if (on && group != null) state.providersForKind(group) else emptyList()
    val preview = providers.firstOrNull { it.id == previewId } ?: group?.let(state::currentProviderForKind)?.takeIf { it in providers } ?: providers.firstOrNull()
    val currentIndex = providers.indexOf(preview).coerceAtLeast(0)
    SideEffect { if (on && providers != lastProfiles) lastProfiles = providers }
    val dialProfiles = if (visualOn && !on) lastProfiles else providers
    val operation = state.agentProviders.takeIf { it.hostId == hostId && it.kind == group }
    val canEdit = active && state.agentDialCanEdit() && state.agentDial.review == null
    val canUse = group != null && active && connected && on && write == null && state.canUseProviders(group) && !moving
    val haptic = rememberActionHaptic()
    val notice = state.agentDial.notice
    var visibleNotice by remember(hostId) { mutableStateOf<AgentDialNotice?>(null) }
    LaunchedEffect(hostId, notice) { visibleNotice = notice; if (notice?.status != "readFailed") { delay(4_000); visibleNotice = null } }
    LaunchedEffect(active, hostId, kind, group, on, connected) {
        pending = null
        if (active && connected && on && group != null) onLoad(group)
    }
    LaunchedEffect(hostId, kind, providers.map { it.id }) {
        if (providers.none { it.id == previewId }) previewId = group?.let(state::currentProviderForKind)?.id ?: providers.firstOrNull()?.id.orEmpty()
    }
    fun toggle(target: Boolean) { if (canEdit && row != null && (write == null || queued)) onAgentEnabled(hostId, kind, target, null, null) }
    val syncLabel = remember(state.agentDial.lastSync) { state.agentDial.lastSync?.let {
        android.text.format.DateFormat.format(android.text.format.DateFormat.getBestDateTimePattern(java.util.Locale.getDefault(), "jm"), it).toString()
    } }
    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).statusBarsPadding()
        .then(if (showBack) Modifier.navigationBarsPadding() else Modifier)) {
        RemoteTopAppBar(title = { Text("Agent") }, navigationIcon = {
            if (showBack) {
                val dispatcher = LocalOnBackPressedDispatcherOwner.current
                NeumorphIconButton({ dispatcher?.onBackPressedDispatcher?.onBackPressed() }, OrbisSymbols.ArrowBack, L10n.tr("返回"))
            }
        }, actions = {
            if (connected && state.agentExtensions.available && onOpenExtensions != null)
                NeumorphIconButton(onOpenExtensions, OrbisSymbols.Build, L10n.tr("Skill 与 MCP"), modifier = Modifier.testTag("provider-open-extensions"))
            if (connected && managed && !state.agentDial.synchronized)
                NeumorphIconButton({ onAgentRefresh(hostId) }, OrbisSymbols.Refresh, L10n.tr("刷新"))
        })
        Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(Modifier.widthIn(max = 140.dp)) {
                Row(Modifier.heightIn(min = 48.dp).orbisKeyboardFocus().clickable(
                    enabled = active && hosts.size > 1,
                    interactionSource = remember { MutableInteractionSource() }, indication = null,
                ) { hostMenu = true },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(OrbisSymbols.Computer, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    Text(state.hostName ?: hosts.firstOrNull { it.hostId == hostId }?.name ?: L10n.tr("电脑"),
                        style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (hosts.size > 1) Icon(OrbisSymbols.KeyboardArrowDown, null, Modifier.size(16.dp))
                }
                NeumorphMenu(hostMenu, { hostMenu = false }) {
                    hosts.forEach { host -> NeumorphMenuItem(text = { Text(host.name) },
                        onClick = { hostMenu = false; onSelectHost(host.hostId) }) }
                }
            }
            Text(if (managed && rows.isNotEmpty()) L10n.tr("{0} / {1} 已启用", rows.count { it.enabled }, rows.size)
                else if (managed) L10n.tr("正在读取 Agent") else L10n.tr("{0} 个配置", providers.size),
                modifier = Modifier.weight(1f).testTag("provider-summary"), style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        @Composable fun Dial(modifier: Modifier) {
            val statuses = remember(kinds, rows, connected, state.supportedAgents, state.launchableAgents, state.codexDesktop, state.agyDesktop, state.geminiWebNegotiated, state.geminiWeb, state.openCodeAvailability, state.agentDial) {
                kinds.associateWith { k -> state.dialSourceStatus(k, rows.firstOrNull { it.kind == k }, connected) }
            }
            val activeSessionCount = if (connected && on) state.runtimes.values.count { it.agentKind == kind } else 0
            val externalSubtitle = visibleNotice?.takeIf { it.kind == kind && (it.status == "externalOn" || it.status == "externalOff") }
                ?.let { L10n.tr(if (it.status == "externalOn") "其他设备已启用" else "其他设备已停用") }
            val unauthenticatedReason = if (on && connected && group != null && state.providerAuthenticated[group] == false) {
                val activeProfile = state.currentProviderForKind(group)
                L10n.tr(if (activeProfile == null || activeProfile.official) "未登录，请在电脑上登录" else "缺少凭据，请在电脑端配置")
            } else null
            val errorReason = when {
                kind == "codexDesktop" && on && connected && sourceStatus.tone == "error" -> state.codexDesktop?.reason?.let(L10n::hostText)
                kind == AGY_DESKTOP_KIND && on && connected && (sourceStatus.tone == "error" || state.agyDesktop?.reason?.contains("首次启用插件") == true) -> state.agyDesktop?.reason?.let(L10n::hostText)
                kind == GEMINI_WEB_KIND && on && connected && (state.geminiWeb?.state in setOf("waitingExtension", "blocked", "error") || state.geminiWeb?.extensionOutdated == true) -> state.geminiWeb?.reason?.let(L10n::hostText)
                unauthenticatedReason != null -> unauthenticatedReason
                else -> null
            }
            val pinRests = remember(kinds, rows, state.agentDial) {
                kinds.associateWith { k -> AgentDialPin.rest(state.agentDial.pending(k), rows.firstOrNull { it.kind == k }?.enabled == true) }
            }
            val enabledAgentCount = if (managed) rows.count { it.enabled } else kinds.size
            DualProviderDial(kinds, rows.associateBy { it.kind }, statuses, pinRests, kind, label, dialProfiles, currentIndex, hostId, active,
                managed, visualOn, canEdit && row != null && (write == null || queued), write, queued, sourceStatus, !connected,
                enabledAgentCount = enabledAgentCount,
                activeSessionCount = activeSessionCount, externalSubtitle = externalSubtitle, errorReason = errorReason,
                autoNudge = canEdit && rows.isNotEmpty() && rows.none { it.enabled },
                conflictId = visibleNotice?.takeIf { it.kind == kind && it.status == "conflict" }?.id,
                // AGENT-DIAL-06: the dial names the Agent it edits, and this lambda reads this composition's rows;
                // a function reference compares equal across recompositions and would keep the first Agent forever.
                onToggle = { agent, target ->
                    val agentRow = rows.firstOrNull { it.kind == agent }
                    val agentWrite = state.agentDial.pending(agent)
                    val agentQueued = agentWrite != null && state.agentDial.inFlight?.choice != agentWrite
                    if (canEdit && agentRow != null && (agentWrite == null || agentQueued)) onAgentEnabled(hostId, agent, target, null, null)
                },
                onKind = { next -> if (kind != next) { chosenKind = next; previewId = "" } },
                onBrowse = { previewId = providers.getOrNull(it)?.id.orEmpty() }, onMoving = { moving = it },
                modifier = modifier)
        }
        @Composable fun Controls(modifier: Modifier) {
            val brand = knownAgentBrand(kind)
            val content: @Composable () -> Unit = {
                Column(modifier.padding(horizontal = 20.dp).padding(bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    val activeSessions = if (connected && on) state.runtimes.values.filter { it.agentKind == kind } else emptyList()
                    val quotaReady = preview?.let { it.enabled && it.official && it.subscriptionSupported } == true
                    // AGENT-DIAL-05: the facts slot, the action and the position line hold the same place for every
                    // Agent; the slot shows one fact at a time and prompts only follow, so switching never moves the action.
                    Box(Modifier.fillMaxWidth().heightIn(min = 112.dp).testTag("provider-facts"), contentAlignment = Alignment.CenterStart) {
                        if (activeSessions.isNotEmpty() && !quotaReady) {
                            NeumorphSurface(Modifier.fillMaxWidth().testTag("provider-running-sessions"), RoundedCornerShape(12.dp), NeumorphStyle.Pressed, shadowScale = 0.35f) {
                                Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    activeSessions.take(2).forEach { runtime ->
                                        val sessionTitle = runtime.sessionName?.takeIf { it.isNotBlank() } ?: runtime.name.ifBlank { runtime.runtimeId }
                                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            Box(Modifier.size(8.dp).background(LocalOrbisPalette.current.success, CircleShape))
                                            Text(sessionTitle, Modifier.weight(1f), style = MaterialTheme.typography.labelMedium,
                                                color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        }
                                    }
                                    val remaining = activeSessions.size - 2
                                    Text(if (remaining > 0) L10n.tr("另外 {0} 个", remaining) else L10n.tr("{0} 个会话", activeSessions.size),
                                        style = MaterialTheme.typography.labelSmall, color = LocalOrbisPalette.current.success)
                                }
                            }
                        } else if (on && group != null && (preview != null || !managed))
                            ProviderQuotaPair(state, group, preview, canQuery = canUse, onQuery = { onQuerySubscription(it, hostId) })
                    }
                    val agyLocked = preview?.kind == "agy" && providers.size <= 1 && !preview.enabled
                    val unauthenticatedEmpty = preview == null && operation?.loading != true && group != null && state.providerAuthenticated[group] == false
                    val title = when {
                        write != null -> L10n.tr(if (write.target) "正在启用" else "正在停用")
                        managed && row == null -> L10n.tr("正在读取 Agent")
                        managed && !on -> L10n.tr("启用 {0}", label)
                        managed && group == null -> L10n.tr("已启用")
                        operation?.requestId != null -> L10n.tr("正在切换配置")
                        unauthenticatedEmpty -> L10n.tr("请在电脑上登录")
                        preview == null -> if (operation?.loading == true) L10n.tr("正在读取供应商") else L10n.tr("当前没有可用供应商")
                        agyLocked -> L10n.tr("请在电脑上登录")
                        preview.additive && preview.enabled -> L10n.tr("移出 {0}", preview.name)
                        preview.additive -> L10n.tr("启用 {0}", preview.name)
                        preview.enabled -> L10n.tr("正在使用 {0}", preview.name)
                        else -> L10n.tr("切换到 {0}", preview.name)
                    }
                    NeumorphActionButton(text = title, modifier = Modifier.fillMaxWidth().testTag("provider-apply"),
                        enabled = if (managed && !on) canEdit && write == null && row != null && !moving else canUse && preview != null && !agyLocked && (!preview.enabled || preview.additive),
                        icon = if (managed && !on) Icons.Rounded.PowerSettingsNew else if (agyLocked || unauthenticatedEmpty) Icons.Rounded.Lock else if (preview?.enabled == true || managed && group == null) OrbisSymbols.Check else OrbisSymbols.SwapHoriz,
                        onClick = {
                            if (managed && !on) { toggle(true); return@NeumorphActionButton }
                            val selected = preview ?: return@NeumorphActionButton
                            if (canUse && hostId != null && selected in state.providersForKind(selected.kind)) {
                                if (selected.additive) { haptic(); onEnable(selected, hostId) }
                                else pending = hostId to selected
                            }
                        })
                    // Prompts share the line under the action with the position, so the first one stays in view
                    // and any more only grow downward; nothing above the action ever moves for them.
                    Row(Modifier.fillMaxWidth().heightIn(min = 20.dp).testTag("provider-prompts"), verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            if (on && group != null) {
                                operation?.error?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.error) }
                                state.providerCatalogProblems[group]?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("provider-catalog-problem")) }
                                ProviderQuotaError(state, group, preview)
                            }
                            if (!connected) Text(syncLabel?.let { L10n.tr("等待电脑连接 · 上次同步 {0}", it) } ?: L10n.tr("等待电脑连接"),
                                style = MaterialTheme.typography.labelMedium, color = LocalOrbisPalette.current.warning)
                            visibleNotice?.let { feedback ->
                                val name = rows.firstOrNull { it.kind == feedback.kind }?.label ?: label
                                val text = when (feedback.status) {
                                    "disabled" -> L10n.tr("已停用 {0}", name)
                                    "externalOn" -> L10n.tr("{0} 已在其他设备启用", name)
                                    "externalOff" -> L10n.tr("{0} 已在其他设备停用", name)
                                    "conflict" -> L10n.tr("Agent 设置已在其他设备更新，请确认后重试")
                                    "interrupted" -> L10n.tr(if (state.agentDial.synchronized) "已按电脑同步" else "未确认，等待电脑同步")
                                    else -> L10n.tr("无法读取或保存 Agent 设置")
                                }
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Text(text, Modifier.weight(1f), style = MaterialTheme.typography.labelMedium)
                                    if (feedback.status == "disabled" && canEdit && feedback.revision == state.agentEnablementRevision)
                                        TextButton(onClick = { feedback.kind?.let { onAgentEnabled(hostId, it, true, null, feedback.revision) }; visibleNotice = null }) { Text(L10n.tr("撤销")) }
                                    if (feedback.status == "readFailed" && connected)
                                        TextButton(onClick = { onAgentRefresh(hostId) }) { Text(L10n.tr("刷新")) }
                                }
                            }
                        }
                        if (providers.isNotEmpty() || !managed)
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (providers.size > 1) {
                                    val dotAccent = agentBrand(kind).accent()
                                    val palette = LocalOrbisPalette.current
                                    Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
                                        providers.take(5).forEachIndexed { idx, item ->
                                            val dotColor = when {
                                                idx == currentIndex -> dotAccent
                                                item.enabled -> palette.success.copy(alpha = 0.7f)
                                                else -> palette.faint.copy(alpha = 0.65f)
                                            }
                                            Box(Modifier.size(if (idx == currentIndex) 6.dp else 4.dp).background(dotColor, CircleShape))
                                        }
                                    }
                                }
                                Text(if (providers.isEmpty()) "0 / 0" else "${currentIndex + 1} / ${providers.size}",
                                    style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                    }
                }
            }
            if (brand != null) AgentTheme(brand, content) else content()
        }
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
            val width = maxWidth; val height = maxHeight
            if (width >= 560.dp && height < 500.dp) Row(Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically) {
                Dial(Modifier.weight(1f).fillMaxHeight()); Controls(Modifier.width(minOf(340.dp, width * 0.44f)).verticalScroll(rememberScrollState()))
            } else Column(Modifier.fillMaxSize()) {
                // AGENT-DIAL-04: the facts below scroll inside their own share; they never resize the dial.
                Dial(Modifier.fillMaxWidth().height(DualDialGeometry.stackedHeight(width.value, height.value).dp))
                Controls(Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()))
            }
        }
    }
    val review = state.agentDial.review
    if (active && review != null && connected) {
        val name = rows.firstOrNull { it.kind == review.kind }?.label ?: review.kind
        val dismiss = { onDismissAgentReview(hostId, review) }
        NeumorphDialog(onDismissRequest = dismiss,
            title = { Text(L10n.tr("停用 {0}？", name)) },
            text = { Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(L10n.tr("Orbis 将断开此 Agent 的接入，不会退出原生应用。"))
                review.sessions.forEach { Text(it) }
                val remaining = (review.total ?: 0) - review.sessions.size
                if (remaining > 0) Text(L10n.tr("另外 {0} 个", remaining))
            } },
            confirmButton = { NeumorphTextButton(L10n.tr("停用"), { onAgentEnabled(hostId, review.kind, false, review, review.revision) }, enabled = active && state.agentDialCanEdit()) },
            dismissButton = { NeumorphTextButton(L10n.tr("取消"), dismiss) })
    }
    pending?.let { (expectedHost, selected) ->
        val fresh = state.hostId == expectedHost && connected && active && !moving && state.canUseProviders(selected.kind) &&
            state.providersForKind(selected.kind).any { it == selected }
        NeumorphDialog(onDismissRequest = { pending = null },
            title = { Text(L10n.tr("切换 {0} 到 {1}？", agentTitle(selected.kind), selected.name)) },
            text = { Text(L10n.tr("已有会话需要重新打开。")) },
            confirmButton = { NeumorphTextButton(L10n.tr("切换并重载 Agent"), {
                if (fresh) { pending = null; haptic(); onEnable(selected, expectedHost) }
            }, enabled = fresh) }, dismissButton = { NeumorphTextButton(L10n.tr("取消"), { pending = null }) })
    }
}

/** Feedback is for crossing an actual detent, not for mounting the dial. */
@Composable
private fun rememberDialPop(owner: Any?, detent: Any, motion: Boolean, peak: Float, spec: AnimationSpec<Float>): State<Float> {
    val scale = remember(owner) { Animatable(1f) }
    var previous by remember(owner) { mutableStateOf(detent) }
    LaunchedEffect(scale, detent, motion) {
        val changed = previous != detent
        previous = detent
        if (motion && changed) {
            scale.snapTo(peak)
            scale.animateTo(1f, spec)
        } else scale.snapTo(1f)
    }
    return scale.asState()
}

/** The neutral moat and hollow never claim a gesture; the starting ring owns it until release. */
@Composable
private fun DualProviderDial(kinds: List<String>, rows: Map<String, AgentEnablementRow>, statuses: Map<String, AgentDialStatus>,
    pinRests: Map<String, Float>, kind: String, label: String,
    providers: List<AgentProvider>, selectedIndex: Int, hostId: String?, active: Boolean, managed: Boolean, on: Boolean,
    canEdit: Boolean, pending: AgentDialChoice?, queued: Boolean, status: AgentDialStatus, offline: Boolean,
    enabledAgentCount: Int,
    activeSessionCount: Int, externalSubtitle: String?, errorReason: String?,
    autoNudge: Boolean, conflictId: String?,
    onToggle: (String, Boolean) -> Unit, onKind: (String) -> Unit, onBrowse: (Int) -> Unit, onMoving: (Boolean) -> Unit, modifier: Modifier = Modifier) {
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    var agentPosition by remember(hostId) { mutableFloatStateOf(kinds.indexOf(kind).coerceAtLeast(0).toFloat()) }
    // The pointer coroutine survives Agent changes; it must follow the replacement state
    // used by drawing and settling rather than keep the first Agent's position.
    val itemPosition by rememberUpdatedState(
        remember(hostId, kind) { mutableFloatStateOf(selectedIndex.toFloat()) }
    )
    var grabbed by remember(hostId) { mutableStateOf<ProviderDialRing?>(null) }
    var settleJob by remember(hostId) { mutableStateOf<Job?>(null) }
    var settleTarget by remember(hostId) { mutableStateOf<Pair<ProviderDialRing, Int>?>(null) }
    val currentKind by rememberUpdatedState(kind)
    val currentKinds by rememberUpdatedState(kinds)
    val currentOn by rememberUpdatedState(on)
    val currentEdit by rememberUpdatedState(canEdit)
    val currentPending by rememberUpdatedState(pending)
    val currentActiveSessions by rememberUpdatedState(activeSessionCount)
    // The physical ring belongs to the host, not an Agent's replaceable pin or highlights.
    // Keep its settle job alive across an Agent change until completion or the next touch.
    val currentOnMoving by rememberUpdatedState(onMoving)
    DisposableEffect(hostId, active) { onDispose { settleJob?.cancel(); currentOnMoving(false) } }
    LaunchedEffect(hostId, kinds) {
        if (settleTarget?.first == ProviderDialRing.Agent) {
            settleJob?.cancel()
            settleTarget = null
            currentOnMoving(false)
        }
        if (grabbed != ProviderDialRing.Agent) {
            agentPosition = kinds.indexOf(currentKind).coerceAtLeast(0).toFloat()
        }
    }
    LaunchedEffect(hostId, kinds, kind, selectedIndex) {
        if (grabbed == null && settleJob?.isActive != true) {
            agentPosition = kinds.indexOf(kind).coerceAtLeast(0).toFloat()
            itemPosition.floatValue = selectedIndex.toFloat()
        }
    }
    val toggle by rememberUpdatedState(onToggle)
    // AGENT-DIAL-10: state the gesture writes is not keyed by Agent. The pointer handler outlives Agent changes,
    // and a per-Agent state object would leave it writing the previous Agent's drag while the pin reads the new one.
    var pinDrag by remember(hostId) { mutableStateOf<Float?>(null) }
    var pinArmed by remember(hostId) { mutableStateOf(false) }
    var showStatusInfo by remember(hostId, kind, status.label) { mutableStateOf(false) }
    var hint by remember(hostId) { mutableStateOf<String?>(null) }
    var hintEvent by remember(hostId) { mutableIntStateOf(0) }
    LaunchedEffect(hostId, kind) { pinDrag = null; pinArmed = false; hint = null }
    val nudge = remember(hostId, kind) { Animatable(0f) }
    val recoil = remember(hostId, kind) { Animatable(0f) }
    var nudged by rememberSaveable(hostId) { mutableStateOf(false) }
    fun nudgePin() { if (canEdit && pending == null) { hint = if (on) "向内拉停用" else "向外推启用"; hintEvent++ } }
    // A lambda, not a function reference: references compare equal, so the update would never replace the first one.
    val currentNudge by rememberUpdatedState<() -> Unit>({ nudgePin() })
    LaunchedEffect(active, autoNudge) {
        if (active && autoNudge && !nudged) {
            delay(900); nudged = true
            currentNudge(); delay(540); currentNudge()
        }
    }
    LaunchedEffect(hostId, kind, conflictId) {
        recoil.snapTo(0f)
        if (conflictId != null && ValueAnimator.areAnimatorsEnabled()) {
            recoil.animateTo(-4f, tween(55)); recoil.animateTo(3f, tween(55)); recoil.animateTo(0f, tween(75))
        }
    }
    val haptic = rememberActionHaptic()
    LaunchedEffect(hintEvent) {
        if (hintEvent > 0) {
            if (ValueAnimator.areAnimatorsEnabled()) { nudge.animateTo(if (on) -0.16f else 0.16f, tween(160)); nudge.animateTo(0f, tween(220)) }
            delay(1050); hint = null
        }
    }
    val pinRest = AgentDialPin.rest(pending, on)
    // Keyed by Agent: a newly docked Agent starts from its own rest, never mid-way from the previous Agent's pin.
    val pin = remember(hostId, kind) { Animatable(pinRest) }
    LaunchedEffect(pin, pinRest) { pin.animateTo(pinRest, tween(InteractionMotion.duration(CloudFeedback.pinMs), easing = InteractionMotion.Easing)) }
    val currentPin by rememberUpdatedState(pin)
    val currentPinRest by rememberUpdatedState(pinRest)
    val motion = cloudMotionEnabled() && active
    val pendingSpin = rememberInfiniteTransition(label = "agent-pin-pending")
    val spin by if (managed && pending != null && !queued && motion) pendingSpin.animateFloat(0f, 360f,
        infiniteRepeatable(tween(1100, easing = LinearEasing)), label = "agent-pin-spin") else rememberUpdatedState(0f)
    var ringLit by remember(hostId, kind) { mutableStateOf(on) }
    // YUN-06. `on` is frozen at the previous value while a write is pending. A new
    // host or Agent establishes a rest position, never a successful write.
    val seat = rememberCloudBeat(if (motion && managed && !offline && conflictId == null) on else null,
        CloudFeedback.seatMs, bothEdges = true, owner = pin)
    val clearSeat = pending == null && pinDrag == null && grabbed == null && settleTarget == null
    // AGENT-DIAL-07: keyed by Agent, so turning the ring to another Agent shows its power at once; only the same
    // Agent's enablement change animates, slowly enough to read.
    val powerLevel = remember(hostId, kind) { Animatable(if (ringLit) 1f else 0f) }
    LaunchedEffect(powerLevel, ringLit) { powerLevel.animateTo(if (ringLit) 1f else 0f, tween(InteractionMotion.duration(600), easing = InteractionMotion.Easing)) }
    val power = powerLevel.value
    LaunchedEffect(hostId, kind, on, offline, managed) {
        if (managed && on && !ringLit && !offline) {
            delay(InteractionMotion.duration(CloudFeedback.pinMs).toLong())
            ringLit = true
            haptic()
        } else ringLit = on
    }
    // PW01. The pin is still travelling when the catalogue first arrives. The
    // scale and the nameplate must agree on which side owns the label slot.
    val showProfiles = (!managed || ringLit) && providers.isNotEmpty()
    val plate = rememberCloudBeat(if (motion && managed && !offline && conflictId == null) ringLit else null,
        CloudFeedback.plateMs, owner = pin)
    val flowing = managed && on && !offline && (status.label.startsWith("准备") || status.label.startsWith("正在") || status.label.startsWith("安装"))
    val flowTransition = rememberInfiniteTransition(label = "agent-ring-flow")
    val flowAngle by if (flowing && motion) flowTransition.animateFloat(0f, 360f,
        infiniteRepeatable(tween(1400, easing = LinearEasing)), label = "agent-ring-flow-angle") else rememberUpdatedState(0f)
    val currentProviders by rememberUpdatedState(if (ringLit) providers else emptyList())
    val currentOnKind by rememberUpdatedState(onKind)
    val currentOnBrowse by rememberUpdatedState(onBrowse)
    val tick = rememberActionHaptic()
    val pointerPop = rememberDialPop(pin, itemPosition.floatValue.roundToInt(), motion, 1.22f,
        tween(InteractionMotion.duration(InteractionMotion.State)))
    val agentPop = rememberDialPop(hostId, kind, motion, 1.045f,
        tween(InteractionMotion.duration(InteractionMotion.Selection), easing = InteractionMotion.GlyphEase))
    val palette = LocalOrbisPalette.current
    val material = rememberNeumorphColors()
    val accent = knownAgentBrand(kind)?.accent() ?: MaterialTheme.colorScheme.primary
    fun settle(ring: ProviderDialRing, target: Int) {
        settleJob?.cancel()
        val maxIndex = if (ring == ProviderDialRing.Agent) currentKinds.lastIndex.coerceAtLeast(0) else currentProviders.lastIndex.coerceAtLeast(0)
        val end = target.coerceIn(0, maxIndex)
        val from = if (ring == ProviderDialRing.Agent) agentPosition else itemPosition.floatValue
        // A docked Agent leaves gently so its pin visibly retracts before the ring turns; a released drag is already moving.
        val departing = ring == ProviderDialRing.Agent && abs(from - from.roundToInt()) < 0.01f && end.toFloat() != from
        currentOnMoving(true)
        // AGENT-DIAL-06: the destination Agent is selected as the ring starts turning, so the Agent a pin edit
        // reaches is always the one heading for the gate, never the Agent the ring is leaving.
        if (ring == ProviderDialRing.Agent) currentKinds.getOrNull(end)?.let(currentOnKind)
        settleTarget = ring to end
        settleJob = scope.launch {
            animate(from, end.toFloat(), animationSpec = tween(InteractionMotion.duration(
                InteractionMotion.Panel + min(240, (abs(end - from) * 90).roundToInt())),
                easing = if (departing) Easing { if (it < 0.5f) 4 * it * it * it else 1 - (2 - 2 * it).pow(3) / 2 } else Easing { 1 - (1-it).pow(3) })) { value, _ ->
                if (ring == ProviderDialRing.Agent) agentPosition = value else itemPosition.floatValue = value
            }
            if (ring == ProviderDialRing.Profile) currentOnBrowse(end)
            settleTarget = null
            currentOnMoving(false)
        }
    }
    /** A touch during a settle lands it at once instead of stranding the ring between two detents. */
    fun finishSettle() {
        val target = settleTarget
        settleJob?.cancel(); settleTarget = null
        if (target != null) {
            if (target.first == ProviderDialRing.Agent) agentPosition = target.second.toFloat()
            else { itemPosition.floatValue = target.second.toFloat(); currentOnBrowse(target.second) }
        }
        currentOnMoving(false)
    }
    val currentRecoil by rememberUpdatedState(recoil)
    fun shakePin() {
        if (!ValueAnimator.areAnimatorsEnabled()) return
        scope.launch { currentRecoil.animateTo(-4f, tween(55)); currentRecoil.animateTo(3f, tween(55)); currentRecoil.animateTo(0f, tween(75)) }
    }
    BoxWithConstraints(modifier.clipToBounds().testTag("provider-dual-dial")) {
        val height = maxHeight.value
        val width = maxWidth.value
        val g = DualDialGeometry.measure(width, height)
        val latestGeometry = rememberUpdatedState(g)
        val px = density.density
        Box(Modifier.fillMaxSize().pointerInput(hostId, active, kinds, managed) {
            if (!active) return@pointerInput
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                val gestureGeometry = latestGeometry.value
                val x = down.position.x / px; val y = down.position.y / px
                val inChannel = managed && gestureGeometry.inPinChannel(x, y)
                val ring = gestureGeometry.ringAt(x, y) ?: ProviderDialRing.Agent.takeIf { inChannel } ?: return@awaitEachGesture
                finishSettle()
                val start = if (ring == ProviderDialRing.Agent) agentPosition.roundToInt().toFloat() else itemPosition.floatValue
                val startKind = currentKind
                val startEnabled = currentOn
                val startPending = currentPending
                val velocity = VelocityTracker()
                velocity.addPosition(down.uptimeMillis, down.position)
                var locked = false; var radial = false; var armed = false; var released = false
                var vertical = false; var lastDy = 0f
                // Only the Agent resting in the gate owns the pin; the ring must not be between detents.
                val docked = abs(agentPosition - currentKinds.indexOf(startKind)) < 0.01f
                // AGENT-DIAL-09: a touch on the pin itself grabs it at once — no direction lock and no dead zone — so the
                // pin moves with the finger from the first pixel. Turning the ring starts anywhere else on the hub.
                val knobX = gestureGeometry.pinStart + gestureGeometry.pinTravel * currentPinRest
                val onKnob = inChannel && docked && hypot(x - knobX, y - gestureGeometry.cy) <= AgentDialPin.GRAB
                if (onKnob) { locked = true; radial = currentEdit }
                var shookLocked = false
                fun releasePin() {
                    // The released pin travels on from where the finger left it, back to rest or on to the Host hold.
                    pinDrag?.let { from -> scope.launch(start = CoroutineStart.UNDISPATCHED) {
                        currentPin.snapTo(from)
                        currentPin.animateTo(currentPinRest, tween(InteractionMotion.duration(InteractionMotion.Panel), easing = InteractionMotion.Easing))
                    } }
                    pinDrag = null; pinArmed = false; hint = null
                }
                try {
                    while (true) {
                        val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                        velocity.addPosition(change.uptimeMillis, change.position)
                        if (!change.pressed) { released = !change.isConsumed || radial || vertical; break }
                        val dx = (change.position.x - down.position.x) / px
                        val dy = (change.position.y - down.position.y) / px
                        if (!locked && if (managed) hypot(dx, dy) >= AgentDialPin.LOCK else abs(dy) > (if (ring == ProviderDialRing.Agent) 10f else 4f)) {
                            locked = true
                            val horizontal = managed && AgentDialPin.horizontal(dx, dy)
                            radial = horizontal && inChannel && currentEdit && docked
                            if (horizontal && inChannel && !radial) shakePin()
                            vertical = !horizontal && (ring == ProviderDialRing.Agent && currentKinds.isNotEmpty() || ring == ProviderDialRing.Profile && currentProviders.isNotEmpty())
                            if (vertical) { grabbed = ring; currentOnMoving(true) }
                            if (horizontal && inChannel) change.consume()
                        }
                        if (onKnob && !radial && !shookLocked && hypot(dx, dy) >= AgentDialPin.LOCK) { shookLocked = true; shakePin() }
                        if (locked && inChannel && !vertical && !radial) { change.consume() }
                        if (radial) {
                            if (!currentEdit || currentKind != startKind || currentOn != startEnabled || currentPending != startPending) { radial = false; armed = false; pinArmed = false; pinDrag = null; hint = null; break }
                            lastDy = dy
                            val effective = startPending?.target ?: startEnabled
                            val value = AgentDialPin.drag(effective, dx, gestureGeometry.pinTravel)
                            pinDrag = value
                            val next = AgentDialPin.armed(effective, value)
                            if (next != armed) { if (next) tick(); armed = next }
                            pinArmed = next
                            hint = if (armed) agentDialPinReleaseHint(effective, currentActiveSessions) else null
                            change.consume()
                        } else if (vertical) {
                            if (ring == ProviderDialRing.Agent) {
                                val raw = DualDialGeometry.soften(start - dy / 84f, currentKinds.size)
                                val next = raw.roundToInt().coerceIn(0, currentKinds.lastIndex)
                                if (currentKinds[next] != currentKind) { tick(); currentOnKind(currentKinds[next]) }
                                agentPosition = DualDialGeometry.sticky(raw)
                            } else if (currentProviders.isNotEmpty()) {
                                val next = DualDialGeometry.soften(start - dy / gestureGeometry.profilePitch, currentProviders.size)
                                if (next.roundToInt() != itemPosition.floatValue.roundToInt()) tick()
                                itemPosition.floatValue = next
                                currentOnBrowse(next.roundToInt().coerceIn(0, currentProviders.lastIndex))
                            }
                            change.consume()
                        }
                    }
                } finally {
                    if (vertical) { grabbed = null; currentOnMoving(false) }
                    if (radial) releasePin()
                }
                // Releasing far from the groove is a deliberate "never mind": the pin returns and nothing is sent.
                if (radial && released && armed && abs(lastDy) <= AgentDialPin.ESCAPE && currentEdit && currentKind == startKind && currentOn == startEnabled && currentPending == startPending)
                    toggle(startKind, !(startPending?.target ?: startEnabled))
                // An interrupted drag still lands on a detent; only a real release carries fling velocity.
                if (vertical) {
                    if (ring == ProviderDialRing.Agent || !released) settle(ring, (if (ring == ProviderDialRing.Agent) agentPosition else itemPosition.floatValue).roundToInt())
                    else settle(ring, (itemPosition.floatValue - velocity.calculateVelocity().y / px / gestureGeometry.profilePitch * 0.14f).roundToInt())
                }
            }
        }) {
            fun Modifier.disc(radius: Float) = wrapContentSize(Alignment.TopStart, unbounded = true)
                .offset(x = (g.cx - radius).dp, y = (g.cy - radius).dp).requiredSize((radius * 2).dp)
            Spacer(Modifier.matchParentSize().cloudRhythm(CloudPlacement.Dial))
            // These are the independent physical rings of the component, each with one frame.
            CompositionLocalProvider(LocalOrbisSurface provides null) {
                NeumorphSurface(Modifier.disc(g.radius), CircleShape, style = if (managed && !ringLit) NeumorphStyle.Pressed else NeumorphStyle.Raised, shadowScale = if (ringLit) 1f else 0.4f) {}
                NeumorphSurface(Modifier.disc(g.seamRadius), CircleShape, NeumorphStyle.Pressed, shadowScale = 0.65f) {}
                NeumorphSurface(Modifier.disc(g.hubRadius).graphicsLayer { alpha = if (grabbed == ProviderDialRing.Profile) 0.4f else 1f; compositingStrategy = CompositingStrategy.ModulateAlpha },
                    CircleShape, shadowScale = if (grabbed == ProviderDialRing.Agent) 1f else 0.65f) {}
                NeumorphSurface(Modifier.disc(g.holeRadius), CircleShape, NeumorphStyle.Pressed, shadowScale = 1f) {}
                Spacer(Modifier.matchParentSize().dialBrocade(g, profilePosition = { itemPosition.floatValue }, agentPosition = { agentPosition }))
                if (!managed) NeumorphSurface(Modifier.offset(x = (g.cx + g.agentRadius - 20).dp, y = (g.cy - 20).dp).size(40.dp)
                    .graphicsLayer { scaleX = agentPop.value; scaleY = agentPop.value },
                    CircleShape, NeumorphStyle.Pressed, shadowScale = 0.4f) {}
            }
            Canvas(Modifier.fillMaxSize()) {
                val centre = Offset(g.cx * px, g.cy * px)
                fun point(r: Float, angle: Float) = centre + Offset(cos(angle) * r * px, sin(angle) * r * px)
                val itemStep = Math.toRadians(g.profileStep.toDouble()).toFloat()
                val rotation = itemPosition.floatValue * g.profileStep
                val nearest = (rotation / 3).roundToInt()
                val progress = if (clearSeat) seat?.value ?: 1f else 1f
                val base = palette.faint.copy(alpha = if (offline) 0.32f else 0.28f + power * 0.72f)
                for (i in 0 until 120) {
                    val a = Math.toRadians((i * 3 - rotation).toDouble()).toFloat()
                    val length = if (i % 8 == 0) 18 else if (i % 4 == 0) 12 else 8
                    val start = point(g.radius - length, a)
                    val end = point(g.radius - 6, a)
                    drawLine(base, start, end, strokeWidth = px)
                    if (progress >= 1f) continue
                    // Follow the cuts themselves, including across the 119 -> 0 seam.
                    val distance = abs((i - nearest + 60).mod(120) - 60)
                    if (distance > 3) continue
                    val step = if (on) distance else 3 - distance
                    val elapsed = progress * CloudFeedback.seatMs - CloudFeedback.cutDelayMs - step * CloudFeedback.cutStepMs
                    val peak = CloudFeedback.cutPeakMs
                    val strength = cloudEase(elapsed / peak) * (1f - cloudEase((elapsed - peak) / (CloudFeedback.cutEndMs - peak))) * (1f - distance * 0.17f)
                    val edge = Offset(sin(a), -cos(a)) * (0.98f * px)
                    drawLine(if (on) accent else palette.faint, start, end, 1.55f * px, alpha = strength)
                    drawLine(material.lightShadow, start + edge, end + edge, 0.68f * px, alpha = strength)
                }
                (if (ringLit) providers else emptyList()).forEachIndexed { index, provider ->
                    val a = (index - itemPosition.floatValue) * itemStep
                    drawCircle(if (provider.enabled) palette.success else palette.faint, 3.dp.toPx(), point(g.radius - 32, a))
                }
                repeat(100) { index ->
                    val a = index * (2 * PI / 100).toFloat()
                    drawCircle(palette.faint.copy(alpha = 0.45f), 0.8.dp.toPx(), point(g.hubRadius - 6, a))
                }
                if (managed && enabledAgentCount in 1 until kinds.size) {
                    val sepDistance = (enabledAgentCount - 0.5f) - agentPosition
                    if (abs(sepDistance) < 3.1f) {
                        val clearance = ((abs(sepDistance) - 0.28f) / 0.20f).coerceIn(0f, 1f)
                        if (clearance > 0.01f) {
                            val sepAngle = Math.toRadians((sepDistance * g.agentStep).toDouble()).toFloat()
                            val inner = point(g.holeRadius + 10f, sepAngle)
                            val outer = point(g.hubRadius - 14f, sepAngle)
                            if (outer.x >= 20f * px) {
                                drawLine(
                                    color = palette.faint.copy(alpha = (if (offline) 0.30f else 0.55f) * clearance),
                                    start = inner,
                                    end = outer,
                                    strokeWidth = 1.25.dp.toPx(),
                                    cap = androidx.compose.ui.graphics.StrokeCap.Round,
                                )
                            }
                        }
                    }
                }
                val pinColor = when (status.tone) { "success" -> palette.success; "warning" -> palette.warning; "error" -> palette.danger; else -> accent }
                val pointer = Offset((g.cx + g.radius + 8) * px, g.cy * px)
                val hollow = managed && (offline || !ringLit || status.tone == "neutral")
                if (hollow) drawCircle(if (offline || !on) palette.faint else pinColor, 3.5.dp.toPx(), pointer, style = Stroke(1.dp.toPx()))
                else drawCircle(pinColor, 3.dp.toPx() * pointerPop.value, pointer)
            }
            // AGENT-DIAL-04: the groove is fixed hardware at the gate and never leaves; each Agent is
            // drawn once, and its pin retracts or extends along the groove as the ring docks it.
            if (managed && kind.isNotEmpty()) {
                var socketLit = 0f
                var gateKind = kind
                var nearest = Float.MAX_VALUE
                kinds.forEachIndexed { index, agent ->
                    val distance = abs(index - agentPosition)
                    if (distance < nearest) { nearest = distance; gateKind = agent }
                    val agentEnabled = if (agent == kind) on else rows[agent]?.enabled == true
                    if (agentEnabled && !offline) socketLit += AgentDialPin.seated(distance)
                }
                val gateAccent = knownAgentBrand(gateKind)?.accent() ?: MaterialTheme.colorScheme.primary
                NeumorphSurface(Modifier.offset((g.pinStart - 22).dp, (g.cy - 22).dp).size((g.pinTravel + 44).dp, 44.dp),
                    RoundedCornerShape(22.dp), NeumorphStyle.Pressed, shadowScale = 1f) {}
                Canvas(Modifier.fillMaxSize()) {
                    val lit = socketLit.coerceIn(0f, 1f)
                    val socketColor = if (conflictId != null) palette.danger.copy(alpha = 0.75f)
                        else lerp(palette.faint.copy(alpha = 0.50f), gateAccent.copy(alpha = 0.85f), lit)
                    val socketStroke = if (conflictId != null) 1.5.dp.toPx() else (1f + 0.5f * lit).dp.toPx()
                    drawCircle(socketColor, 18.dp.toPx(), Offset((g.pinStart + g.pinTravel) * px, g.cy * px), style = Stroke(socketStroke))
                    if (pinArmed) {
                        drawRoundRect(
                            color = accent.copy(alpha = 0.8f),
                            topLeft = Offset((g.pinStart - 22) * px, (g.cy - 22) * px),
                            size = androidx.compose.ui.geometry.Size((g.pinTravel + 44) * px, 44 * px),
                            cornerRadius = androidx.compose.ui.geometry.CornerRadius(22 * px, 22 * px),
                            style = Stroke(2.dp.toPx())
                        )
                    }
                }
            }
            kinds.forEachIndexed { index, agent -> key(agent) {
                val distance = index - agentPosition
                val selected = agent == kind
                val (ringX, ringY) = AgentDialPin.centre(g, distance, 0f)
                val gate = AgentDialPin.gate(distance)
                val agentEnabled = if (selected) on else rows[agent]?.enabled == true
                val agentStatus = statuses[agent] ?: status
                if (abs(distance) < 3.1f && ringX >= 12 && ringY in 20f..(height - 20)) Box(Modifier
                    // AGENT-DIAL-08: pin travel is read at layout time, so a dragged pin moves with the finger every
                    // frame without recomposing the dial.
                    .offset {
                        val travel = if (!managed) 0f else if (selected) (pinDrag ?: (pin.value + nudge.value)).coerceIn(0f, 1f) else pinRests[agent] ?: 0f
                        val (x, y) = AgentDialPin.centre(g, distance, travel)
                        IntOffset((x - 24 + if (selected) recoil.value else 0f).dp.roundToPx(), (y - 24).dp.roundToPx())
                    }.size(48.dp)
                    .testTag("provider-agent-$agent")
                    // ModulateAlpha: an offscreen layer would clip the cap's soft shadow to this square.
                    .graphicsLayer { alpha = 0.4f + 0.6f * if (grabbed == ProviderDialRing.Profile) AgentDialPin.docked(distance) else gate; compositingStrategy = CompositingStrategy.ModulateAlpha }
                    .orbisKeyboardFocus().clickable(enabled = active,
                        interactionSource = remember { MutableInteractionSource() }, indication = null) { tick(); settle(ProviderDialRing.Agent, index) }, contentAlignment = Alignment.Center) {
                    // Keep the porcelain cap on the mark; only the rim rises at the gate.
                    if (managed || gate < 1f) {
                        NeumorphSurface(Modifier.size(36.dp).graphicsLayer {
                            alpha = if (managed) 1f else 1f - gate
                            compositingStrategy = CompositingStrategy.ModulateAlpha
                        }, CircleShape, shadowScale = if (agentEnabled) 1f else 0.65f) {}
                        if (managed && gate > 0.01f) Canvas(Modifier.size(39.dp)) {
                            drawCircle(palette.accent.copy(alpha = 0.25f * gate), style = Stroke(1.dp.toPx()))
                            val progress = if (selected && clearSeat) seat?.value ?: 1f else 1f
                            if (progress < 1f) {
                                val ms = progress * CloudFeedback.seatMs
                                val light = 0.88f * gate * cloudEase((ms - 118) / 62) * (1f - cloudEase((ms - 180) / 155))
                                val stroke = Stroke(1.4f * px, cap = androidx.compose.ui.graphics.StrokeCap.Round)
                                drawArc(material.darkShadow, -21f, 42f, false, alpha = light, style = stroke)
                                val inset = Offset(2 * px, 2 * px)
                                val diameter = 35 * px
                                drawArc(material.lightShadow, 159f, 42f, false, inset, androidx.compose.ui.geometry.Size(diameter, diameter), alpha = light, style = stroke)
                            }
                        }
                    }
                    if (managed && selected && pending != null) {
                        val color = if (conflictId != null) palette.danger else accent
                        Canvas(Modifier.size(29.dp)) {
                            if (queued) drawCircle(color, style = Stroke(1.5.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx()))))
                            else drawArc(color, spin, 260f, useCenter = false, style = Stroke(1.5.dp.toPx()))
                        }
                    } else {
                        DialAgentMark(agent, offline || !agentEnabled)
                        if (managed) DialAgentBadges(agent, agentEnabled && !offline, agentStatus)
                    }
                }
            } }
            val infoHint = agentDialInfoHint(status.label)
            val subtitleText = externalSubtitle ?: errorReason ?: if (on && !offline && activeSessionCount > 0) L10n.tr("{0} 个运行中", activeSessionCount) else null
            val subtitleColor = when {
                externalSubtitle != null -> accent
                errorReason != null -> palette.danger
                else -> palette.success
            }
            if (showProfiles) providers.forEachIndexed { index, provider ->
                val angle = Math.toRadians(((index - itemPosition.floatValue) * g.profileStep).toDouble())
                val x = g.cx + (g.radius + 28) * cos(angle).toFloat()
                val y = g.cy + (g.radius + 28) * sin(angle).toFloat()
                if (y in -40f..(height + 40)) {
                    val selected = index == itemPosition.floatValue.roundToInt().coerceIn(0, providers.lastIndex)
                    Column(Modifier.offset(x = x.dp, y = (y - if (selected) 44 else 16).dp).width((width - x - 16).coerceIn(64f,136f).dp).heightIn(min = 48.dp)
                        .orbisKeyboardFocus().clickable(enabled = active,
                            interactionSource = remember { MutableInteractionSource() }, indication = null) { settle(ProviderDialRing.Profile, index) }
                        .graphicsLayer {
                            val reveal = cloudEase(plate?.value ?: 1f)
                            alpha = reveal * (if (grabbed == ProviderDialRing.Agent) 0.4f else if (selected) 1f else 0.6f)
                            translationX = (reveal - 1f) * CloudFeedback.plateShift.dp.toPx()
                        },
                        verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (selected) Text(label, style = MaterialTheme.typography.labelSmall, color = accent)
                        Text(provider.name, style = if (selected) MaterialTheme.typography.titleLarge else MaterialTheme.typography.labelMedium,
                            maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurface)
                        if (selected) {
                            Text(if (provider.official) L10n.tr("官方配置") else L10n.tr("已保存的配置"),
                                style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            if (managed && (status.tone != "success" || pending != null || hint != null)) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text(L10n.tr(hint ?: status.label), style = MaterialTheme.typography.labelSmall,
                                        color = when (status.tone) { "warning" -> palette.warning; "error" -> palette.danger; else -> accent })
                                    if (infoHint != null && hint == null) {
                                        Icon(OrbisSymbols.Info, L10n.tr("查看说明"), Modifier.size(15.dp).clickable { showStatusInfo = !showStatusInfo },
                                            tint = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                }
                                if (showStatusInfo && infoHint != null && hint == null) {
                                    Text(L10n.tr(infoHint), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                            if (subtitleText != null) {
                                Text(subtitleText, style = MaterialTheme.typography.labelSmall, color = subtitleColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            }
                            if (provider.enabled) Text(if (provider.additive) L10n.tr("已启用") else L10n.tr("使用中"),
                                style = MaterialTheme.typography.labelSmall, color = palette.success)
                        }
                    }
                }
            }
            if (managed && !showProfiles && kind.isNotEmpty()) {
                val x = g.cx + g.radius + 28
                Column(Modifier.offset(x = x.dp, y = (g.cy - 31).dp).testTag("provider-nameplate")
                    .graphicsLayer {
                        alpha = if (on && !ringLit && motion && providers.isNotEmpty())
                            1f - cloudEase(pin.value.coerceIn(0f, 1f)) else 1f
                    }.width((width - x - 12).coerceIn(64f, 150f).dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Text(label, style = MaterialTheme.typography.labelSmall, color = if (on && !offline) accent else palette.faint)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(L10n.tr(hint ?: status.label), style = MaterialTheme.typography.titleLarge,
                            color = when (status.tone) { "success" -> palette.success; "warning" -> palette.warning; "error" -> palette.danger; "accent" -> accent; else -> MaterialTheme.colorScheme.onSurfaceVariant })
                        if (infoHint != null && hint == null) {
                            Icon(OrbisSymbols.Info, L10n.tr("查看说明"), Modifier.size(18.dp).testTag("provider-status-info")
                                .clickable { showStatusInfo = !showStatusInfo }, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    if (showStatusInfo && infoHint != null && hint == null) {
                        Text(L10n.tr(infoHint), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (subtitleText != null) {
                        Text(subtitleText, style = MaterialTheme.typography.labelSmall, color = subtitleColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            // Two distinct keyboard/accessible sliders mirror the physical rings without remote writes.
            @Composable
            fun Modifier.keyboardRing(ring: ProviderDialRing, position: Float, lastIndex: Int): Modifier =
                orbisKeyboardFocus().onPreviewKeyEvent { event ->
                    if (!active || event.type != KeyEventType.KeyDown) false else {
                        val target = if (managed && ring == ProviderDialRing.Agent && canEdit) when (event.key) {
                            Key.DirectionLeft -> false; Key.DirectionRight -> true; Key.Spacebar -> !(pending?.target ?: on); else -> null
                        } else null
                        if (target != null) { onToggle(kind, target); return@onPreviewKeyEvent true }
                        val next = when (event.key) {
                            Key.DirectionUp -> position.roundToInt() - 1
                            Key.DirectionDown -> position.roundToInt() + 1
                            Key.MoveHome -> 0
                            Key.MoveEnd -> lastIndex
                            else -> return@onPreviewKeyEvent false
                        }
                        settle(ring,next.coerceIn(0,lastIndex.coerceAtLeast(0)));true
                    }
                }.focusable(enabled=active)
            if (kinds.isNotEmpty()) Box(Modifier.offset(x = 20.dp).width((g.cx + g.hubRadius - 20).coerceAtLeast(48f).dp).fillMaxHeight()
                .testTag("provider-agent-reel").keyboardRing(ProviderDialRing.Agent,agentPosition,kinds.lastIndex).semantics {
                    contentDescription = "Agent"; stateDescription = label
                    progressBarRangeInfo = ProgressBarRangeInfo(agentPosition.coerceIn(0f, kinds.lastIndex.toFloat()), 0f..kinds.lastIndex.toFloat(), (kinds.size - 2).coerceAtLeast(0))
                    setProgress { target -> if (!active) false else { settle(ProviderDialRing.Agent, target.roundToInt()); true } }
                })
            if (!managed || providers.isNotEmpty()) Box(Modifier.offset(x = (g.cx + g.seamRadius).dp).fillMaxSize().testTag("provider-arc").keyboardRing(ProviderDialRing.Profile,itemPosition.floatValue,providers.lastIndex).semantics {
                contentDescription = L10n.tr("{0} 的配置", label)
                stateDescription = providers.getOrNull(selectedIndex)?.name ?: L10n.tr("当前没有可用供应商")
                progressBarRangeInfo = ProgressBarRangeInfo(itemPosition.floatValue.coerceIn(0f, providers.lastIndex.coerceAtLeast(0).toFloat()),
                    0f..providers.lastIndex.coerceAtLeast(0).toFloat(), (providers.size - 2).coerceAtLeast(0))
                setProgress { target -> if (!active || providers.isEmpty()) false else { settle(ProviderDialRing.Profile, target.roundToInt()); true } }
            })
            if (managed && label.isNotEmpty()) {
                val x = g.pinStart
                Box(Modifier.offset((x - 24).dp, (g.cy - 24).dp).size((g.pinTravel + 48).dp, 48.dp)
                    .testTag("agent-enablement-$kind").orbisKeyboardFocus().onPreviewKeyEvent { event ->
                        if (event.type != KeyEventType.KeyDown || !canEdit) false else {
                            val targetEnabled = when (event.key) { Key.DirectionRight -> true; Key.DirectionLeft -> false; Key.Spacebar, Key.Enter -> !(pending?.target ?: on); else -> null }
                            targetEnabled?.let { onToggle(kind, it) }; targetEnabled != null
                        }
                    }.focusable(enabled = active && canEdit).pointerInput(hostId, kind, active) {
                        if (active) detectTapGestures(onTap = { currentNudge() })
                    }.semantics {
                        role = Role.Switch; contentDescription = label; stateDescription = L10n.tr(hint ?: status.label)
                        toggleableState = if (on) ToggleableState.On else ToggleableState.Off
                        if (!canEdit) disabled()
                        else {
                            val targetEnabled = !(pending?.target ?: on)
                            val action = L10n.tr(if (targetEnabled) "启用" else "停用")
                            customActions = listOf(CustomAccessibilityAction(action) { onToggle(kind, targetEnabled); true })
                            onClick(action) { onToggle(kind, targetEnabled); true }
                        }
                    })
            }
        }
    }
}

@Composable
private fun DialAgentMark(kind: String, muted: Boolean) {
    val brand = knownAgentBrand(kind)
    if (brand == null) Icon(OrbisSymbols.Computer, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
    else Box(Modifier.graphicsLayer { alpha = if (muted) 0.50f else 1f }, contentAlignment = Alignment.Center) {
        AgentIcon(brand, Modifier.size(20.dp), tintOverride = if (muted) LocalOrbisPalette.current.faint else null)
    }
}

@Composable
private fun BoxScope.DialAgentBadges(kind: String, showStatusDot: Boolean, status: AgentDialStatus) {
    val palette = LocalOrbisPalette.current
    val secondary = MaterialTheme.colorScheme.onSurfaceVariant
    if (showStatusDot) {
        Canvas(Modifier.align(Alignment.TopEnd).padding(5.dp).size(7.dp)) {
            val dotColor = when {
                status.tone == "success" -> palette.success
                status.label == "可启动" -> secondary
                status.tone == "warning" -> palette.warning
                status.tone == "error" -> palette.danger
                else -> palette.faint
            }
            drawCircle(palette.material.base, 5.5.dp.toPx())
            if (status.label == "可启动") drawCircle(dotColor, style = Stroke(1.5.dp.toPx()))
            else drawCircle(dotColor)
        }
    }
    val variant = agentDialVariant(kind)
    if (variant != null) {
        NeumorphSurface(Modifier.align(Alignment.BottomEnd).padding(2.dp).size(14.dp), CircleShape, shadowScale = 0.25f) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Icon(
                    when (variant) {
                        "terminal" -> OrbisSymbols.Terminal
                        "web" -> Icons.Rounded.Language
                        else -> OrbisSymbols.Computer
                    },
                    null, Modifier.size(9.dp), tint = secondary,
                )
            }
        }
    }
}

@Composable
private fun ProviderQuotaPair(state: RemoteState, kind: String, provider: AgentProvider?, canQuery: Boolean,
    onQuery: (AgentProvider) -> Unit) {
    val snapshot = provider?.let { state.subscriptionQuotas[kind]?.takeIf { q -> q.providerId == it.id } }
    val operation = state.agentProviders
    val loading = operation.quotaRequestId != null && operation.quotaProviderId == provider?.id && operation.quotaKind == kind
    val available = provider?.let { it.enabled && it.official && it.subscriptionSupported } == true
    val quotaGeneration = operation.quotaGenerations[kind] ?: 0L
    var queried by remember(state.hostId, kind, provider?.id, quotaGeneration) { mutableStateOf(false) }
    LaunchedEffect(canQuery, provider?.id, available, quotaGeneration) {
        if (canQuery && available && !queried && snapshot == null && !loading) {
            queried = true
            provider?.let(onQuery)
        }
    }
    Box(Modifier.fillMaxWidth().heightIn(min = 112.dp).testTag("provider-quota-pair"), contentAlignment = Alignment.CenterStart) {
        if (!available) StatusWithInfo(L10n.tr("配额不可用"),
            if (provider?.subscriptionSupported == true) L10n.tr("启用后可查询配额") else L10n.tr("这个配置不提供配额查询"))
        else Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(20.dp)) {
            listOf("five_hour", "seven_day").forEach { name ->
                val window = snapshot?.quota?.windows?.firstOrNull { it.name == name }
                val resetCountdown = subscriptionQuotaResetCountdownLabel(window?.resetsAt)
                val percent = window?.remainingPercent
                val low = percent != null && percent <= 20
                val color = if (low) LocalOrbisPalette.current.danger else MaterialTheme.colorScheme.primary
                val progress by animateFloatAsState(((percent ?: 0.0) / 100).toFloat(),
                    tween(InteractionMotion.duration(CloudFeedback.inkMs), easing = InteractionMotion.GlyphEase), label = "quota-progress")
                Column(Modifier.weight(1f).testTag("provider-quota-$name"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(if (name == "five_hour") L10n.tr("5 小时") else L10n.tr("7 天"),
                            style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        if (low) { Icon(OrbisSymbols.Warning, null, Modifier.size(12.dp), tint = color)
                            Text(L10n.tr("即将用完"), style = MaterialTheme.typography.labelSmall, color = color) }
                    }
                    MotionText(percent?.let { String.format(L10n.locale, "%.0f%%", it) } ?: "—",
                        style = MaterialTheme.typography.displaySmall, color = if (low) color else MaterialTheme.colorScheme.onSurface)
                    NeumorphSurface(Modifier.fillMaxWidth().height(6.dp), CircleShape, NeumorphStyle.Pressed, shadowScale = 0.4f) {
                        Box(Modifier.fillMaxWidth().height(6.dp)) {
                            Box(Modifier.fillMaxWidth(progress.coerceIn(0f, 1f)).height(6.dp).background(color, CircleShape))
                        }
                    }
                    // A manual refresh keeps the last reading visible, so the caption carries the in-flight state.
                    Text(if (loading) L10n.tr("查询中") else resetCountdown
                        ?: L10n.tr("暂不可用"), style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.fillMaxWidth())
                }
            }
            // Always present: every tap after the automatic first query is a fresh subscription read.
            NeumorphIconButton({ provider?.let(onQuery) }, OrbisSymbols.Refresh,
                L10n.tr("刷新配额"), enabled = canQuery && !loading, modifier = Modifier.testTag("provider-query"))
            }
            snapshot?.quota?.pools?.take(8)?.forEach { pool ->
                val fiveHour = pool.windows.firstOrNull { it.name == "five_hour" }?.remainingPercent?.let { "${it.toInt()}%" } ?: "—"
                val weekly = pool.windows.firstOrNull { it.name == "seven_day" }?.remainingPercent?.let { "${it.toInt()}%" } ?: "—"
                Text(L10n.tr("{0} · 5 小时 {1} · 周 {2}", pool.label, fiveHour, weekly),
                    color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

/** AGENT-DIAL-05: a failed quota read is a prompt below the action, never extra height inside the facts slot. */
@Composable
private fun ProviderQuotaError(state: RemoteState, kind: String, provider: AgentProvider?) {
    val snapshot = provider?.let { state.subscriptionQuotas[kind]?.takeIf { q -> q.providerId == it.id } }
    val operation = state.agentProviders
    val loading = operation.quotaRequestId != null && operation.quotaProviderId == provider?.id && operation.quotaKind == kind
    val available = provider?.let { it.enabled && it.official && it.subscriptionSupported } == true
    if (available && !loading) snapshot?.error?.let { error ->
        InlineFeedbackError(error, Modifier.testTag("provider-quota-error"))
    }
}
