package com.orbising.orbis

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.*
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal fun isBotInternalWorkspacePath(rawPath: String?): Boolean {
    val trimmed = rawPath?.trim().orEmpty()
    if (trimmed.isEmpty()) return false
    return Regex("""[\\/]\.orbis(?:-[^\\/]+)?[\\/]bots?(?:[\\/]|$)""", RegexOption.IGNORE_CASE)
        .containsMatchIn(trimmed)
}

internal fun isEligibleUserDraftRuntime(runtime: RuntimeSummary): Boolean =
    runtime.cwd.isNotBlank() &&
        runtime.botRole == null &&
        runtime.runtimeId != "orbis-bot" &&
        !runtime.runtimeId.startsWith("orbis-bot:") &&
        runtime.sessionId != "orbis-bot" &&
        runtime.sessionId?.startsWith("orbis-bot:") != true &&
        !isBotInternalWorkspacePath(runtime.cwd)

internal class LocalSessionDraft(agent: String = "codex", cwd: String = "", text: String = "") {
    val agent = mutableStateOf(agent)
    val cwd = mutableStateOf(cwd)
    val text = mutableStateOf(text)
    val editing = mutableStateOf(TextFieldValue(text, selection = TextRange(text.length)))
}

/** Lives above the inline card, so closing it and switching computers keep separate drafts. */
internal class SessionDraftStore {
    private val rows = mutableMapOf<String, LocalSessionDraft>()
    fun draft(host: String?) = rows.getOrPut(host.orEmpty()) { LocalSessionDraft() }
    companion object {
        val Saver = listSaver<SessionDraftStore, String>(
            save = { store -> store.rows.flatMap { (host, row) -> listOf(host, row.agent.value, row.cwd.value, row.text.value) } },
            restore = { values -> SessionDraftStore().apply { values.chunked(4).forEach { row ->
                rows[row[0]] = LocalSessionDraft(row[1], row[2], row[3])
            } } },
        )
    }
}

/** Local draft only: starting explicitly creates a session, with an optional first message. */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)
@Composable
internal fun SessionDraftCard(state: RemoteState, open: Boolean, presetCwd: String?,
    onBrowse: (String?) -> Unit, onBrowseInto: (String) -> Unit, onBrowseUp: () -> Unit,
    onCancel: () -> Unit = {}, drafts: SessionDraftStore? = null,
    onLoadConfiguration: (String, String) -> Unit = { _, _ -> },
    onSaveConfiguration: (SessionConfigurationValues) -> Unit = {},
    onReviewPreviousLaunch: (() -> Unit)? = null,
    importMode: Boolean = false,
    onSubmit: (String, String, String, Rect, Rect) -> Boolean) {
    val localStore = rememberSaveable(saver = SessionDraftStore.Saver) { SessionDraftStore() }
    val draft = remember(state.hostId, drafts) { (drafts ?: localStore).draft(state.hostId) }
    var kind by draft.agent
    var text by draft.text
    var cwd by draft.cwd
    var fieldValue by draft.editing
    LaunchedEffect(text) { if (fieldValue.text != text) fieldValue = TextFieldValue(text, selection = TextRange(text.length)) }
    var directoryOpen by rememberSaveable { mutableStateOf(false) }
    var agentMenu by remember { mutableStateOf<String?>(null) }
    var pressed by remember { mutableStateOf(true) }
    val appearance = remember { Animatable(0f) }
    var bounds by remember { mutableStateOf(Rect.Zero) }
    var fieldBounds by remember { mutableStateOf(Rect.Zero) }
    val focus = remember { FocusRequester() }
    var configurationPanel by remember { mutableStateOf<String?>(null) }
    var permissionCategory by remember { mutableStateOf<String?>(null) }
    var proposedPermissions by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    val enabledAgentKinds = state.enabledAgentKinds()
    val supported: Set<String>? = (state.launchableAgents ?: state.supportedAgents)?.filterTo(mutableSetOf()) { enabledAgentKinds?.contains(it) != false }
        ?: enabledAgentKinds?.let { emptySet() }
    val openCode = state.openCodeAvailability.takeIf { state.e2eReady && enabledAgentKinds?.contains("opencode") != false }
    val showOpenCode = openCode != null || (state.e2eReady && supported?.contains("opencode") == true)
    val canChooseOpenCode = state.e2eReady && openCode?.canStart != false && supported?.contains("opencode") == true
    val canLaunchOpenClaw = state.canLaunchOpenClaw()
    val openClawDiagnostic = state.openClawDraftDiagnostic()
    fun variantLaunchable(variant: String): Boolean = when (variant) {
        "opencode" -> canChooseOpenCode
        "openclaw" -> canLaunchOpenClaw
        AGY_KIND -> state.canLaunchAgy() && supported?.contains(AGY_KIND) != false
        AGY_DESKTOP_KIND -> state.canLaunchAgyDesktop() && supported?.contains(AGY_DESKTOP_KIND) != false
        GEMINI_WEB_KIND -> state.canLaunchGeminiWeb() && supported?.contains(GEMINI_WEB_KIND) != false
        else -> if (AgentCatalog.isExtKind(variant)) state.extAgentsNegotiated && supported?.contains(variant) == true
        else supported?.contains(variant) == true && state.supportsKimiCode(variant)
    }
    val canUseSelectedAgent = when (kind) {
        "opencode" -> canChooseOpenCode
        "openclaw" -> canLaunchOpenClaw
        AGY_KIND, AGY_DESKTOP_KIND, GEMINI_WEB_KIND -> variantLaunchable(kind)
        else -> if (AgentCatalog.isExtKind(kind)) state.extAgentsNegotiated && supported?.contains(kind) == true else supported?.contains(kind) != false
    }
    val config = state.sessionConfiguration.takeIf { it.agentKind == kind && it.cwd == cwd }
    val requiresConfirmedConfiguration = state.supportsSessionConfiguration(kind)
    LaunchedEffect(open, state.hostId, state.deviceId, kind, cwd, state.e2eReady, requiresConfirmedConfiguration, canUseSelectedAgent) {
        if (open && state.e2eReady && requiresConfirmedConfiguration && cwd.isNotBlank() && canUseSelectedAgent) onLoadConfiguration(kind, cwd)
    }
    val builtinKinds = AgentCatalog.draftFamilyOrder.filter {
        (enabledAgentKinds == null || agentVariants(it).any(enabledAgentKinds::contains)) && when (it) {
            "opencode" -> showOpenCode
            AGY_KIND -> state.canLaunchAgy() || state.canLaunchAgyDesktop()
            "hermes" -> supported?.contains("hermes") == true
            "openclaw" -> canLaunchOpenClaw || openClawDiagnostic != null
            KIMI_CODE_KIND -> agentVariants(it).any { variant -> state.supportsKimiCode(variant) && (supported == null || variant in supported) }
            else -> true
        }
    }
    val extKinds = if (state.extAgentsNegotiated) {
        (state.customAgents.map { it.kind } + supported.orEmpty().filter(AgentCatalog::isExtKind))
            .distinct()
            .filter { supported?.contains(it) == true && (enabledAgentKinds == null || it in enabledAgentKinds) }
    } else emptyList()
    val kinds = builtinKinds + extKinds
    val allDisabled = enabledAgentKinds?.isEmpty() == true
    fun launchLabel(kind: String): String = if (state.unifiedCodexHistory && agentFamily(kind) == "codex") {
        codexModeTitle(if (kind == "codexDesktop") "desktop" else "terminal")
    } else agentVariantTitle(kind)
    val canStart = canUseSelectedAgent && cwd.isNotBlank() && state.canCreateSessionOn(state.hostId) &&
        (!requiresConfirmedConfiguration || config?.snapshot != null && config.requestId == null && config.error == null) &&
        (kind != "openclaw" || config?.snapshot != null && config.error == null) &&
        (agentFamily(kind) != KIMI_CODE_KIND || state.supportsKimiCode(kind) && config?.snapshot != null) &&
        (!importMode || config?.snapshot != null && config.requestId == null && config.error == null)
    val workDirectory = state.sessionBrowse?.takeUnless { it.forDownload }
    fun submit() {
        if (canStart && onSubmit(kind, cwd, text.trim(), bounds, fieldBounds)) text = ""
    }
    val family = agentFamily(kind)
    /** Both native entries of a family can start here, so its version is a real choice (Codex terminal / desktop, DeepSeek Web / Desktop, Antigravity CLI / Desktop). */
    fun versionsAvailable(of: String) = agentVariants(of).size > 1 && agentVariants(of).count(::variantLaunchable) > 1
    LaunchedEffect(open) {
        if (open) {
            pressed = true; appearance.snapTo(0f)
            delay(InteractionMotion.duration(CloudFeedback.riseMs).toLong())
            pressed = false
            launch { appearance.animateTo(1f, tween(InteractionMotion.duration(InteractionMotion.State))) }
            delay(InteractionMotion.duration(CloudFeedback.focusMs).toLong())
            if (!importMode) focus.requestFocus()
        } else {
            appearance.animateTo(0f, tween(InteractionMotion.duration(InteractionMotion.State)))
            pressed = true
        }
    }
    LaunchedEffect(open, presetCwd, state.hostId) {
        if (open && !importMode) {
            if (presetCwd != null) {
                cwd = presetCwd
            } else if (isBotInternalWorkspacePath(cwd)) {
                cwd = ""
            }
            if (cwd.isBlank()) {
                cwd = state.runtimes.values.firstOrNull(::isEligibleUserDraftRuntime)?.cwd
                    ?: state.sessions.values.firstOrNull {
                        it.cwd.isNotBlank() && !isBotInternalWorkspacePath(it.cwd)
                    }?.cwd.orEmpty()
            }
            if (cwd.isBlank() && workDirectory == null) onBrowse(null)
        }
    }
    LaunchedEffect(workDirectory?.path) {
        val browsedPath = workDirectory?.path.orEmpty()
        if (!importMode && cwd.isBlank() && !isBotInternalWorkspacePath(browsedPath)) {
            cwd = browsedPath
        }
    }
    var allowUnavailableOpenCode by remember(state.hostId) { mutableStateOf(false) }
    var opened by remember(state.hostId) { mutableStateOf(false) }
    val configInProgress = state.supportsSessionConfiguration(kind) && (config?.requestId != null || config?.error != null)
    val retainOpenClawDraft = kind == "openclaw" && !canLaunchOpenClaw && (configInProgress || openClawDiagnostic != null)
    LaunchedEffect(open, supported, kinds, canChooseOpenCode, retainOpenClawDraft) {
        if (!open) {
            opened = false
            allowUnavailableOpenCode = false
            return@LaunchedEffect
        }
        val initialOpen = !opened
        opened = true
        // Preserve the draft while inspecting a current diagnostic or waiting on its own configuration.
        // Neither condition adds OpenClaw to the set of launchable agents.
        if (retainOpenClawDraft) return@LaunchedEffect
        val next = reconcileDraftAgent(
            current = kind,
            supported = supported,
            kinds = kinds,
            canChooseOpenCode = canChooseOpenCode,
            allowUnavailableOpenCode = allowUnavailableOpenCode,
            preferLaunchable = initialOpen,
        )
        allowUnavailableOpenCode = next.allowUnavailableOpenCode
        if (next.kind != kind) kind = next.kind
    }
    AgentTheme(kind) {
        NeumorphSurface(Modifier.fillMaxWidth().testTag("session-draft").onGloballyPositioned { bounds = it.boundsInWindow() },
            style = if (pressed) NeumorphStyle.Pressed else NeumorphStyle.Raised, contentPadding = 16.dp) {
            Column(Modifier.fillMaxWidth().graphicsLayer { alpha = appearance.value; translationY = 4.dp.toPx() * (1 - appearance.value) },
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                val agentLabel: @Composable (Modifier) -> Unit = { modifier ->
                    val hasVariants = agentVariants(family).size > 1
                    val versionChoice = versionsAvailable(family)
                    Row(modifier.heightIn(min = 48.dp)
                        .testTag(if (family == "codex") "draft-codex-version" else if (hasVariants) "draft-$family-version" else "draft-agent-label")
                        .then(if (versionChoice) Modifier.orbisKeyboardFocus().clickable(
                            interactionSource = remember { MutableInteractionSource() }, indication = null,
                            role = Role.Button,
                        ) { agentMenu = family } else Modifier)
                        .semantics {
                            if (hasVariants) stateDescription = launchLabel(kind)
                        }, verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End)) {
                        Text(if (family == "codex") "Codex" else agentTitle(kind),
                            modifier = Modifier.weight(1f).testTag("draft-agent-name"), style = MaterialTheme.typography.titleSmall,
                            color = MaterialTheme.colorScheme.primary, textAlign = TextAlign.End,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (hasVariants) Icon(when (AgentCatalog.variantBadge(kind)) { "desktop" -> OrbisSymbols.Computer; "web" -> Icons.Rounded.Language; else -> Icons.Rounded.Terminal },
                            null, Modifier.size(18.dp).testTag(if (family == "codex") "draft-codex-mode-icon" else "draft-$family-mode-icon"), tint = MaterialTheme.colorScheme.primary)
                    }
                }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    kinds.forEach { agent ->
                        val brand = agentBrand(agent)
                        val variants = agentVariants(agent)
                        val selected = family == agent
                        val available = when (agent) {
                            "opencode" -> canChooseOpenCode
                            "openclaw" -> canLaunchOpenClaw
                            AGY_KIND -> variants.any(::variantLaunchable)
                            else -> supported == null || variants.any { it in supported }
                        }
                        val enabled = when (agent) {
                            "opencode" -> showOpenCode
                            "openclaw" -> available || openClawDiagnostic != null
                            else -> available
                        }
                        val chooseCodexVersion = versionsAvailable(agent)
                        Box(Modifier.size(48.dp).testTag("draft-agent-$agent").combinedClickable(
                            interactionSource = remember { MutableInteractionSource() }, indication = null,
                            enabled = enabled,
                            role = if (chooseCodexVersion) Role.Button else Role.RadioButton,
                            onClick = {
                                allowUnavailableOpenCode = agent == "opencode" && !canChooseOpenCode
                                if (chooseCodexVersion) agentMenu = agent
                                else kind = variants.firstOrNull { variantLaunchable(it) || (supported == null && state.supportsKimiCode(it) && it != AGY_KIND && it != AGY_DESKTOP_KIND && it != GEMINI_WEB_KIND) } ?: agent
                            },
                            onLongClick = if (chooseCodexVersion) ({ agentMenu = agent }) else null,
                        ).semantics {
                            this.selected = selected
                            if (chooseCodexVersion) stateDescription = if (agent == "codex" && state.unifiedCodexHistory) L10n.tr("启动方式")
                                else variants.joinToString(" / ") { launchLabel(it) }
                        }) {
                            Box(Modifier.align(Alignment.Center).size(36.dp), contentAlignment = Alignment.Center) {
                                if (selected) AgentIconRecess(Modifier.fillMaxSize(), CircleShape)
                                AgentKindIcon(agent, Modifier.size(20.dp).graphicsLayer {
                                    alpha = if (selected) (if (available) 1f else 0.6f) else (if (available) 0.4f else 0.25f)
                                }, agentTitle(agent),
                                    tintOverride = if (selected && available) null else LocalOrbisPalette.current.faint)
                            }
                            if (variants.size > 1) NeumorphMenu(agentMenu == agent, { agentMenu = null }) {
                                variants.filter { enabledAgentKinds?.contains(it) != false }.forEach { value ->
                                    NeumorphMenuItem(text = { Text(launchLabel(value)) },
                                        onClick = { allowUnavailableOpenCode = false; kind = value; agentMenu = null },
                                        enabled = variantLaunchable(value) || (supported == null && state.supportsKimiCode(value) && value != AGY_KIND && value != AGY_DESKTOP_KIND && value != GEMINI_WEB_KIND))
                                }
                            }
                        }
                    }
                    if (kinds.size <= 5 && enabledAgentKinds?.contains(kind) != false) agentLabel(Modifier.weight(1f))
                }
                if (kinds.size > 5 && enabledAgentKinds?.contains(kind) != false) agentLabel(Modifier.fillMaxWidth())
                if (allDisabled) Text(L10n.tr("没有已启用的 Agent"), Modifier.testTag("draft-no-enabled-agents"),
                    style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                openCode.draftNotice(kind)?.let { message ->
                    Text(message, Modifier.testTag("draft-opencode-unavailable"), style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("draft-directory")
                    .orbisKeyboardFocus().clickable(role = Role.Button) { directoryOpen = true; onBrowse(cwd.takeIf(String::isNotBlank)) },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(OrbisSymbols.Folder, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (cwd.isBlank()) {
                        Text(L10n.tr("选择工作目录"), Modifier.weight(1f), style = MaterialTheme.typography.labelMedium,
                            fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                    } else {
                        MiddleEllipsizedText(cwd,
                            style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.weight(1f))
                    }
                    Icon(OrbisSymbols.KeyboardArrowDown, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (kind == "openclaw") {
                    // A reply to this draft takes precedence over the general backend diagnosis.
                    val error = config?.error
                    when {
                        configInProgress && error != null -> {
                            Text(L10n.hostText(error), Modifier.fillMaxWidth().testTag("draft-openclaw-config-error")
                                .semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.error)
                            NeumorphTextButton(L10n.tr("重试"), modifier = Modifier.testTag("draft-openclaw-config-retry"),
                                enabled = canLaunchOpenClaw && state.canCreateSessionOn(state.hostId), onClick = { onLoadConfiguration(kind, cwd) })
                        }
                        configInProgress -> Text(L10n.tr("正在确认配置…"), style = MaterialTheme.typography.labelMedium)
                        openClawDiagnostic != null -> Text(openClawDiagnostic, Modifier.fillMaxWidth().testTag("draft-openclaw-unavailable")
                            .semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                } else if (!canUseSelectedAgent) {
                    // Keep the draft, but do not show stale settings for a retired source.
                } else if (state.supportsSessionConfiguration(kind)) {
                    if (agentFamily(kind) != KIMI_CODE_KIND) {
                        val draftPermissionSettings = config?.snapshot?.catalog?.permissions
                            ?.filter { it.id != "agent-preset" }.orEmpty()
                        val permissionSummary = draftPermissionSettings.mapNotNull { setting ->
                            setting.options.firstOrNull { it.value == config?.values?.permissions?.get(setting.id) }?.label
                        }.takeIf { it.isNotEmpty() }?.joinToString(" · ") { L10n.hostText(it) } ?: L10n.tr("电脑端默认")
                        val agentPresetSetting = config?.snapshot?.catalog?.permissions?.firstOrNull {
                            it.id == "agent-preset" && it.disabledReason == null
                        }
                        val agentPresetValue = config?.values?.permissions?.get("agent-preset") ?: agentPresetSetting?.currentValue
                        val agentPresetLabel = agentPresetSetting?.options?.firstOrNull { it.value == agentPresetValue }?.label
                            ?.let(L10n::hostText) ?: agentPresetValue ?: L10n.tr("电脑端默认")
                        val geminiWebTaskModeLocksThinking = kind == GEMINI_WEB_KIND &&
                            (config?.values?.permissions?.get("geminiWeb.mode") ?: "task") != "chat"
                        val thinking = if (geminiWebTaskModeLocksThinking) L10n.tr("任务模式不支持")
                            else config?.model?.thinking?.firstOrNull { it.value == config.values.thinking }?.label
                                ?.let(L10n::hostText) ?: config?.values?.thinking ?: L10n.tr("默认深度")
                        // S55 / SC79: permissions never claim width from the model or thinking value.
                        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            DraftConfigurationButton(L10n.tr("模型"), config?.model?.label ?: L10n.tr(if (config?.snapshot == null) "模型" else "电脑端默认"),
                                panel = "model", enabled = config?.snapshot?.catalog?.models?.isNotEmpty() == true && config.requestId == null,
                                modifier = Modifier.fillMaxWidth(), onClick = { configurationPanel = "model" })
                            if (agentPresetSetting != null) {
                                DraftConfigurationButton(L10n.tr("会话模式"), agentPresetLabel,
                                    panel = "mode", enabled = agentPresetSetting.options.isNotEmpty() && config.requestId == null,
                                    modifier = Modifier.fillMaxWidth(), onClick = { configurationPanel = "mode" })
                            }
                            DraftConfigurationOptions(showPermissions = kind != "opencode") { slot ->
                                DraftConfigurationButton(L10n.tr("思考深度"), thinking, panel = "thinking",
                                    enabled = !geminiWebTaskModeLocksThinking && config?.model?.thinking?.isNotEmpty() == true && config.requestId == null,
                                    modifier = slot, onClick = { configurationPanel = "thinking" })
                                if (kind != "opencode") {
                                    DraftConfigurationButton(L10n.tr("权限"), null, panel = "permissions", accessibilityValue = permissionSummary,
                                        enabled = config?.snapshot != null && draftPermissionSettings.isNotEmpty() && config.requestId == null, modifier = slot,
                                        onClick = { proposedPermissions = config?.values?.permissions.orEmpty(); configurationPanel = "permissions" })
                                }
                            }
                        }
                    }
                    config?.error?.let { StatusWithInfo(L10n.tr("设置未确认"), L10n.hostText(it), error = true) }
                    val waitingForConfiguration = config?.requestId != null ||
                        (config == null && state.e2eReady && cwd.isNotBlank() && canUseSelectedAgent)
                    if (waitingForConfiguration) Text(L10n.tr("正在确认配置…"), style = MaterialTheme.typography.labelMedium)
                    if (config?.error != null) NeumorphTextButton(L10n.tr("刷新"), onClick = { onLoadConfiguration(kind, cwd) })
                } else StatusWithInfo(L10n.tr("电脑端默认"), L10n.tr("升级电脑端后可在此选择模型、思考深度和权限"))
                config?.launchError?.let { error ->
                    val title = config.launchErrorTitle
                    if (title != null) StatusWithInfo(title, L10n.hostText(error), error = true)
                    else Text(L10n.hostText(error), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.error)
                }
                if (onReviewPreviousLaunch != null && state.trackedLaunches.any { it.configured && !it.following && (it.failure == null || it.unconfirmed) }) {
                    NeumorphTextButton(L10n.tr("核对原启动"), onClick = onReviewPreviousLaunch)
                }
                Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    NeumorphTextField(fieldValue, { fieldValue = it; text = it.text }, Modifier.weight(1f).testTag("draft-message").focusRequester(focus).onGloballyPositioned { fieldBounds = it.boundsInWindow() }.onPreviewKeyEvent { event ->
                            if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) { onCancel(); true }
                            else if (event.type == KeyEventType.KeyDown && event.key == Key.Enter && fieldValue.composition == null && !event.isShiftPressed &&
                                !event.nativeKeyEvent.isAltPressed) { submit(); true }
                            else false
                        },
                        placeholder = { Text(if (canUseSelectedAgent) L10n.tr("让 {0} 做什么？", agentTitle(kind)) else L10n.tr("输入消息")) }, maxLines = 6,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(onSend = { if (fieldValue.composition == null) submit() }))
                    NeumorphIconButton(onClick = ::submit,
                        icon = if (text.isBlank() && !importMode) Icons.Rounded.PlayArrow else OrbisSymbols.ArrowUpward,
                        contentDescription = L10n.tr(if (text.isBlank() && !importMode) "启动" else "发出第一句话并创建会话"),
                        enabled = canStart,
                        tint = MaterialTheme.colorScheme.primary, modifier = Modifier.testTag("draft-send"))
                }

            }
        }
        val panel = configurationPanel
        if (panel != null && panel != "permissions" && config?.snapshot != null) OrbisChoiceSheet(
            L10n.tr(when (panel) {
                "model" -> "模型"
                "thinking" -> "思考深度"
                "mode" -> "会话模式"
                else -> "权限"
            }),
            { configurationPanel = null },
        ) {
            Column(Modifier.fillMaxWidth().heightIn(max = 440.dp).verticalScroll(androidx.compose.foundation.rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (panel == "model") config.snapshot.catalog.models.forEach { model ->
                    NeumorphTextButton(model.label, filled = config.values.model == model.value, onClick = {
                        val thinking = config.values.thinking?.takeIf { value -> model.thinking.any { it.value == value } } ?: model.defaultThinking
                        onSaveConfiguration(config.values.copy(model = model.value, thinking = thinking)); configurationPanel = null
                    }, modifier = Modifier.fillMaxWidth())
                }
                if (panel == "thinking") config.model?.thinking?.forEach { option ->
                    NeumorphTextButton(L10n.hostText(option.label), filled = config.values.thinking == option.value, onClick = {
                        onSaveConfiguration(config.values.copy(thinking = option.value)); configurationPanel = null
                    }, modifier = Modifier.fillMaxWidth())
                }
                if (panel == "mode") {
                    val modeSetting = config.snapshot.catalog.permissions.firstOrNull { it.id == "agent-preset" }
                    val currentMode = config.values.permissions["agent-preset"] ?: modeSetting?.currentValue
                    modeSetting?.options.orEmpty().forEach { option ->
                        val chosen = currentMode == option.value
                        val subtitle = option.description?.takeIf { it.isNotBlank() }?.let(L10n::hostText)
                        NeumorphSurface(
                            Modifier.fillMaxWidth().testTag("draft-mode-option-${option.value}").semantics { selected = chosen },
                            shape = RemoteUi.ControlShape,
                            style = if (chosen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            onClick = {
                                onSaveConfiguration(config.values.copy(permissions = config.values.permissions + ("agent-preset" to option.value)))
                                configurationPanel = null
                            },
                            contentInset = 12.dp,
                        ) {
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text(
                                        L10n.hostText(option.label),
                                        style = MaterialTheme.typography.titleMedium,
                                        color = if (chosen) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                    )
                                    if (subtitle != null) {
                                        Text(
                                            subtitle,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                                if (chosen) {
                                    Icon(Icons.Rounded.Check, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.primary)
                                }
                            }
                        }
                    }
                }
            }
        }
        if (panel == "permissions" && config?.snapshot != null) SessionControlDialog(L10n.tr("新会话权限"), { configurationPanel = null }) {
            val draftPermissionSettings = config.snapshot.catalog.permissions.filter { it.id != "agent-preset" }
            val closeAndApply = sheetCloseAction {
                onSaveConfiguration(config.values.copy(permissions = proposedPermissions)); configurationPanel = null
            }
            PermissionSettingChoices(draftPermissionSettings, permissionCategory, proposedPermissions, config.values.permissions,
                enabled = state.e2eReady && config.requestId == null, modifier = Modifier.weight(1f), onCategory = { permissionCategory = it },
                onSelect = { id, value ->
                    proposedPermissions = proposedPermissions + (id to value)
                    if (id == "sandbox" && value == "dangerFullAccess") proposedPermissions = proposedPermissions + ("network" to "enabled")
                })
            config.snapshot.catalog.notice?.let { InlineInfoButton(L10n.hostText(it), L10n.tr("新会话权限")) }
            if (draftPermissionSettings.isNotEmpty()) NeumorphTextButton(L10n.tr("应用到新会话"), filled = true,
                dismissOnClick = false, onClick = closeAndApply,
                enabled = state.e2eReady && config.requestId == null && proposedPermissions != config.values.permissions,
                modifier = Modifier.fillMaxWidth().padding(16.dp).testTag("draft-permissions-apply"))
        }
        if (directoryOpen) OrbisChoiceSheet(L10n.tr("工作目录"), { directoryOpen = false }) {
            RemoteDirectoryBrowser(workDirectory, state.e2eReady, onBrowse, onBrowseInto, onBrowseUp,
                modifier = Modifier.fillMaxWidth().heightIn(max = 440.dp))
            val browse = workDirectory
            NeumorphActionButton(text = L10n.tr("使用此目录"), onClick = {
                browse?.path?.takeIf(String::isNotBlank)?.let { cwd = it; directoryOpen = false }
            }, enabled = browse != null && !browse.isLoading && browse.error == null && !browse.path.isNullOrBlank(),
                modifier = Modifier.fillMaxWidth())
        }
    }
}

// Two equal slots when both labels fit, otherwise two full-width touch targets.
// The selected permission summary is for accessibility only and never affects width.
@Composable
private fun DraftConfigurationOptions(showPermissions: Boolean, content: @Composable (Modifier) -> Unit) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val measurer = rememberTextMeasurer()
        val thinking = measurer.measure(L10n.tr("思考深度"), MaterialTheme.typography.labelSmall).size.width
        val permissions = measurer.measure(L10n.tr("权限"), MaterialTheme.typography.titleSmall).size.width
        // Horizontal padding, chevron and gap; the permission slot also has a shield and gap.
        val density = androidx.compose.ui.platform.LocalDensity.current
        val common = with(density) { 12.dp.roundToPx() * 2 + 14.dp.roundToPx() + 8.dp.roundToPx() }
        val needed = with(density) { common + maxOf(thinking, permissions + 16.dp.roundToPx() + 8.dp.roundToPx()) }
        if (!showPermissions || (constraints.maxWidth - with(density) { 8.dp.roundToPx() }) / 2 < needed) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                content(Modifier.fillMaxWidth())
            }
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                content(Modifier.weight(1f))
            }
        }
    }
}

/** Fixed slots use the shared surface and type scale; full values remain available to accessibility. */
@Composable
private fun DraftConfigurationButton(label: String, value: String?, panel: String, enabled: Boolean,
    modifier: Modifier = Modifier, accessibilityValue: String? = value, onClick: () -> Unit) {
    NeumorphSurface(modifier.testTag("draft-config-$panel").semantics {
        contentDescription = label
        accessibilityValue?.let { stateDescription = it }
    }, shape = RemoteUi.ControlShape, shadowScale = 0.5f, enabled = enabled, onClick = onClick) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val tint = if (enabled) MaterialTheme.colorScheme.onSurfaceVariant else LocalOrbisPalette.current.faint
            if (value != null) Column(Modifier.weight(1f)) {
                Text(label, style = MaterialTheme.typography.labelSmall, color = tint, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(value, Modifier.testTag("draft-config-$panel-value"),
                    style = if (panel == "model") MaterialTheme.typography.titleMedium else MaterialTheme.typography.titleSmall,
                    color = if (enabled) MaterialTheme.colorScheme.onSurface else tint, maxLines = 1, overflow = TextOverflow.Ellipsis)
            } else {
                Icon(OrbisSymbols.Shield, null, Modifier.size(16.dp), tint = tint)
                Text(label, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall, color = tint,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            Icon(OrbisSymbols.KeyboardArrowDown, null, Modifier.size(14.dp), tint = tint)
        }
    }
}

/** Agents with a second native entry keep one emblem; the entry is a version beside it (ADR-0022, ADR-0076, ADR-0106). */
internal fun agentFamily(kind: String): String = AgentCatalog.family(kind)
internal fun agentVariants(family: String): List<String> = AgentCatalog.variants(family)
internal fun agentVariantTitle(kind: String): String = when (kind) {
    KIMI_CODE_KIND -> L10n.tr("Kimi Code Web")
    else -> AgentCatalog.variantTitle(kind) ?: agentTitle(kind)
}
